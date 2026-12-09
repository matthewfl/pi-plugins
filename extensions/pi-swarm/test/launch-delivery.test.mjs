import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fixture, child, launch } from "./helpers.mjs";
import { locatePi, localRuntime } from "../pi-runtime.ts";
import { atomic, json, record } from "../storage.ts";
import { feedback, notices } from "../messaging.ts";
import { fs as io } from "../filesystem.ts";
import { serviceLaunches } from "../runtime.ts";

async function fakeSdk(path) {
  await fs.mkdir(join(path, "dist"), { recursive: true });
  await fs.writeFile(
    join(path, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      main: "dist/index.js",
    }),
  );
  await fs.writeFile(
    join(path, "dist/index.js"),
    "export const createAgentSession=()=>{}; export const SessionManager={};",
  );
  return path;
}
test("managed releases resolve without PATH, shell helpers or symlink workaround; active SDK wins", async (t) => {
  const { base } = await fixture(t);
  const agentDir = join(base, "custom agent dir"),
    install = join(agentDir, "install");
  const sdk = await fakeSdk(
    join(
      install,
      "releases",
      "1.2.3",
      "node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  await fakeSdk(
    join(
      install,
      "releases",
      "9.9.9",
      "node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  await fs.writeFile(join(install, "current-version"), "1.2.3\n");
  const options = {
    env: { PATH: "", PI_CODING_AGENT_DIR: agentDir },
    argv: [process.execPath],
    peer: false,
  };
  assert.equal((await locatePi(options)).package_dir, sdk);
  assert.equal((await localRuntime(options)).node, process.execPath);
  assert.equal(
    (
      await locatePi({
        ...options,
        env: { PATH: "", PI_MANAGED_INSTALL_ROOT: install },
      })
    ).package_dir,
    sdk,
  );
  assert.equal(
    (await locatePi({ ...options, env: { PATH: "" }, agentDir })).package_dir,
    sdk,
  );
  const active = await fakeSdk(join(base, "active sdk"));
  assert.equal(
    (await locatePi({ ...options, packageDir: active })).package_dir,
    active,
  );
  await assert.rejects(
    locatePi({ ...options, env: { PI_SWARM_SDK_DIR: join(base, "missing") } }),
    /PI_SWARM_SDK_DIR/,
  );
  await assert.rejects(
    locatePi({
      env: { PATH: "", PI_CODING_AGENT_DIR: join(base, "missing") },
      argv: [],
      peer: false,
    }),
    /Cannot locate Pi SDK/,
  );
});
test("local preflight fails before fork allocation; deferred launch failure notifies parent", async (t) => {
  const { root, base } = await fixture(t);
  const previous = process.env.PI_SWARM_SDK_DIR;
  process.env.PI_SWARM_SDK_DIR = join(base, "missing-sdk");
  try {
    root.piPackageDir = "active-runtime";
    await assert.rejects(
      root.fork({ instructions_for_new_agent: "never allocated" }),
      /preflight failed before creating an agent/,
    );
    assert.equal(Object.keys((await root.state()).agents).length, 1);
    delete root.piPackageDir;
    const b = await child(root);
    await serviceLaunches(root);
    await serviceLaunches(root);
    const events = await notices(root);
    assert.equal(events.length, 1);
    assert.match(events[0].content, /could not start.*PI_SWARM_SDK_DIR/);
    assert.equal(events[0].details.agent_id, b.actor);
    assert.equal((await root.state()).agents[b.actor].launch_id, null);
  } finally {
    if (previous === undefined) delete process.env.PI_SWARM_SDK_DIR;
    else process.env.PI_SWARM_SDK_DIR = previous;
  }
});
test("named channel ID cursor discovers late synchronized older posts independently of cache and global order", async (t) => {
  const { root } = await fixture(t);
  const first = await root.send(
    { channel: "research", content: "older" },
    "older",
  );
  const path = root.path(
    "channels",
    "research",
    "messages",
    `${first.message_id}.json`,
  );
  const held = await fs.readFile(path);
  await fs.rm(path);
  await root.send({ channel: "research", content: "newer" }, "newer");
  const page = await root.readChannel({ name: "research" });
  assert.deepEqual(
    page.messages.map((m) => m.content),
    ["newer"],
  );
  await fs.writeFile(path, held);
  await fs.rm(root.path("messages"), { recursive: true });
  const late = await root.readChannel({
    name: "research",
    cursor: page.next_cursor,
  });
  assert.deepEqual(
    late.messages.map((m) => m.content),
    ["older"],
  );
  assert.equal(
    (await root.readChannel({ name: "research", cursor: late.next_cursor }))
      .messages.length,
    0,
  );
  assert.equal(
    (await root.searchChannels({ search_messages: "older" })).message_matches
      .length,
    1,
  );
  await assert.rejects(fs.access(root.path("send-order")), { code: "ENOENT" });
});
test("early posts remain discoverable on subscribe and stopped/failed delivery warns sender", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const early = await root.send({
    channel: "new-work",
    content: "early instructions",
  });
  assert.equal(early.recipient_count, 0);
  assert.match(early.warnings.join(" "), /history/);
  const joined = await b.subscribe({ name: "new-work", subscribe: true });
  assert.equal(joined.recent_messages[0].content, "early instructions");
  await root.stop();
  const dm = await root.send({
    dm_recipient: b.actor,
    content: "retained while stopped",
  });
  assert.equal(dm.accepted, true);
  assert(dm.warnings.length);
  assert.equal(dm.delivery[0].state, "stopped");
  await assert.rejects(
    root.send({
      dm_recipient: "00000000-0000-4000-8000-000000000000",
      content: "missing",
    }),
    /agent .*validate destination.*Unknown/,
  );
  await feedback(root);
  await feedback(root);
  const events = await notices(root);
  assert.equal(
    events.filter((e) => e.details.message_id === dm.message_id).length,
    1,
  );
});
test("failed startup produces durable deduplicated parent notice without polling agent listing", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  await atomic(
    root.path("launches", l, "outcome.json"),
    record("outcome", {
      launch_id: l,
      state: "failed",
      error: "SDK unavailable before admission",
    }),
  );
  await feedback(root);
  await feedback(root);
  const events = await notices(root);
  assert.equal(events.length, 1);
  assert.match(events[0].content, /SDK unavailable before admission/);
  assert.match(events[0].content, /worker.log/);
  await atomic(
    root.path(
      "agents",
      root.actor,
      "event-receipts",
      `${events[0].event_id}.json`,
    ),
    record("receipt", {}),
  );
  assert.equal((await notices(root)).length, 0);
});
test("publication failure identifies destination and message; accepted repair failure remains accepted", async (t) => {
  const { root } = await fixture(t);
  const original = io.link;
  io.link = async (from, to, ...rest) => {
    if (to.includes("/channels/fail/messages/"))
      throw Object.assign(Error("permission denied"), { code: "EACCES" });
    return original(from, to, ...rest);
  };
  try {
    await assert.rejects(
      root.send({ channel: "fail", content: "not committed" }),
      (e) =>
        /channel fail.*publish acceptance.*message /.test(e.message) &&
        e.code === "EACCES",
    );
  } finally {
    io.link = original;
  }
  assert.equal((await root.readChannel({ name: "fail" })).messages.length, 0);
  const repair = root.repair;
  root.repair = async () => {
    throw Error("fanout I/O failure");
  };
  const accepted = await root.send(
    { channel: "fail", content: "committed" },
    "retry",
  );
  assert.equal(accepted.accepted, true);
  assert.match(accepted.warnings.join(" "), /accepted.*repair/);
  root.repair = repair;
  assert.equal(
    (await root.send({ channel: "fail", content: "committed" }, "retry"))
      .message_id,
    accepted.message_id,
  );
  assert.equal((await root.readChannel({ name: "fail" })).messages.length, 1);
});
