import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { Swarm } from "../core.ts";
import { atomic, json, claim, uuid, inside, VERSION } from "../storage.ts";
import { fixture, child, launch } from "./helpers.mjs";

test("init binding, root checkpoint and conflict are explicit", async (t) => {
  const { root, actor } = await fixture(t);
  const n = await root.pin();
  assert.equal(n.implementation_version, VERSION);
  const a = (await root.state()).agents[actor];
  const again = await Swarm.init({
    dir: root.dir,
    actor,
    sessionId: n.root_session_id,
    sessionPath: a.root_session_path,
    cwd: a.cwd,
    config: await root.config(),
  });
  assert.equal(again.actor, actor);
  await assert.rejects(
    Swarm.init({
      dir: root.dir,
      actor: uuid(),
      sessionId: uuid(),
      sessionPath: "x",
      cwd: ".",
      config: {},
    }),
    /another root/,
  );
});
test("concurrent serialized sends, idempotent retries, snapshots, repair and ordering", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(root);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      root.send({ channel: "general", content: `message ${i}` }, `call-${i}`),
    ),
  );
  assert.equal(new Set(results.map((x) => x.message_id)).size, 20);
  assert.equal((await b.pending()).length, 20);
  const retry = await root.send(
    { channel: "general", content: "message 0" },
    "call-0",
  );
  assert.equal(retry.message_id, results[0].message_id);
  await assert.rejects(
    root.send({ channel: "general", content: "different" }, "call-0"),
    /reused/,
  );
  await b.subscribe({ name: "side", subscribe: true });
  const msg = await root.send({ channel: "side", content: "selected" });
  await b.subscribe({ name: "side", subscribe: false });
  await c.subscribe({ name: "side", subscribe: true });
  await fs.rm(root.path("agents", b.actor, "inbox", `${msg.message_id}.json`));
  await root.repair();
  await fs.access(
    root.path("agents", b.actor, "inbox", `${msg.message_id}.json`),
  );
  assert(!(await c.pending()).some((m) => m.message_id === msg.message_id));
  assert.equal((await root.pending()).length, 0);
  const pending = await b.pending();
  for (const m of pending) await b.receipt(m.message_id);
  assert.deepEqual(await b.pending(), []);
});
test("channels/status/discovery validation and attribution", async (t) => {
  const { root } = await fixture(t),
    b = await child(root, { initial_status: "review parser" });
  assert.equal(
    (await root.agents({ keywords_in_status: "parser" })).agents[0].agent_id,
    b.actor,
  );
  await b.status("done");
  assert.equal((await root.agents({ search_term: "done" })).agents.length, 1);
  await assert.rejects(
    b.subscribe({ name: "general", subscribe: false }),
    /mandatory/,
  );
  await assert.rejects(
    b.subscribe({ name: "../escape", subscribe: true }),
    /Channel names/,
  );
  await assert.rejects(
    root.send({ content: "x", dm_recipient: b.actor, channel: "general" }),
    /Exactly/,
  );
  const early = await root.send({ content: "x", channel: "new-room" });
  assert.equal(early.accepted, true);
  assert.equal(early.recipient_count, 0);
  assert(early.warnings.length > 0);
  assert.equal(
    (await root.readChannel({ name: "new-room" })).messages[0].content,
    "x",
  );
  await b.subscribe({ name: "review", subscribe: true });
  await b.channelStatus({
    name: "review",
    description: "Fresh reviews",
    status: "active",
  });
  await root.send({ channel: "review", content: "hello" });
  const r = await root.readChannel({ name: "review" });
  assert.equal(r.messages[0].sender_agent_id, root.actor);
  assert.equal(
    (
      await root.searchChannels({
        search_term: "fresh",
        search_messages: "hello",
      })
    ).message_matches.length,
    1,
  );
});
test("retirement reparents, unread DMs defer, revival only general, no deletion", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(b);
  await b.subscribe({ name: "private", subscribe: true });
  await root.send({ dm_recipient: b.actor, content: "pending" });
  await assert.rejects(root.retire(b.actor), /Unread DMs/);
  for (const m of await b.pending()) await b.receipt(m.message_id);
  const oldChannel = await root.send({
    channel: "general",
    content: "stale channel task",
  });
  await root.retire(b.actor);
  let s = await root.state();
  assert.equal(s.agents[c.actor].parent_agent_id, root.actor);
  assert.equal(s.agents[c.actor].forked_from_agent_id, b.actor);
  assert(!s.channels.general.members.includes(b.actor));
  assert(
    s.agents[b.actor].cleanup_after - s.agents[b.actor].retired_at >= 86400000,
  );
  await root.send({ dm_recipient: b.actor, content: "return" });
  s = await root.state();
  assert.equal(s.agents[b.actor].participation, "participating");
  assert(s.channels.general.members.includes(b.actor));
  assert(!s.channels.private.members.includes(b.actor));
  assert.equal(s.agents[c.actor].parent_agent_id, root.actor);
  assert(
    !(await b.pending()).some((m) => m.message_id === oldChannel.message_id),
    "retirement suppresses old channel work even after DM revival",
  );
  await assert.rejects(c.retire(b.actor), /Only parent/);
});
test("emergency barrier does not wait for metadata lock; restart fences old jobs and subsets", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(root);
  const bl = await launch(root, b);
  const release = await claim(root.path("metadata", "lock"), {});
  await root.stop({ mode: "graceful", timeout_seconds: 180 }, "stop");
  await release();
  const first = (await b.controls())[0];
  await root.stop({ mode: "graceful", timeout_seconds: 999 }, "stop");
  assert.equal((await b.controls())[0].deadline, first.deadline);
  assert.equal((await root.restart()).state, "reconciling");
  assert((await root.restart()).blocked_agents.includes(b.actor));
  await atomic(root.path("launches", bl, "outcome.json"), {
    version: 1,
    kind: "outcome",
    launch_id: bl,
    state: "exited",
  });
  const old = (await root.state()).epoch;
  const r = await root.restart([b.actor]);
  assert.equal(r.outcomes[0].state, "needs_launch");
  assert.notEqual((await root.state()).epoch, old);
  assert.equal(await b.blocked(await b.state()), false);
  assert.equal(await c.blocked(await c.state()), true);
  await root.send({ dm_recipient: c.actor, content: "stay stopped" });
  assert.equal(await c.blocked(await c.state()), true);
});
test("empty swarm barrier prevents first fork; child bulk authority rejected", async (t) => {
  const { root } = await fixture(t);
  await root.stop();
  await assert.rejects(
    root.fork({ instructions_for_new_agent: "x" }),
    /barrier/,
  );
  await root.restart();
  const b = await child(root);
  await assert.rejects(b.stop(), /Root/);
  await assert.rejects(b.restart(), /Root/);
});
test("malformed chat preserved without receipt; valid kill remains independently readable", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const m = await root.send({ dm_recipient: b.actor, content: "hi" });
  const path = root.path("agents", b.actor, "mailbox", `${m.message_id}.json`);
  const payload = await json(path);
  payload.kind = "alien";
  await atomic(path, payload);
  await assert.rejects(b.pending(), /Unsupported/);
  await assert.rejects(
    fs.access(root.path("agents", b.actor, "receipts", `${m.message_id}.json`)),
  );
  assert.equal((await json(path)).kind, "alien");
  await root.stop();
  assert.equal((await b.controls()).length, 1);
});
test("version and maintenance changes fail before authoritative writes; stale locks never stolen", async (t) => {
  const { root } = await fixture(t);
  const n = await root.pin();
  await atomic(root.path("namespace.json"), {
    ...n,
    protocol_version: 2,
  });
  await assert.rejects(root.status("bad"), /mismatch/);
  await atomic(root.path("namespace.json"), {
    ...n,
    upgrade_state: "upgrading",
  });
  await assert.rejects(
    root.fork({ instructions_for_new_agent: "bad" }),
    /maintenance/,
  );
  await atomic(root.path("namespace.json"), n);
  const release = await claim(root.path("metadata", "lock"), {});
  await assert.rejects(
    claim(root.path("metadata", "lock"), {}, 30),
    /never auto-stolen/,
  );
  await release();
  assert.throws(() => inside(root.dir, "../bad"), /traversal/);
});
