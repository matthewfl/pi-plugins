import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fixture, child, launch, until } from "./helpers.mjs";
import {
  atomic,
  json,
  record,
  claim,
  host,
  uuid,
  processScope,
  recoverDeadClaim,
} from "../storage.ts";
import {
  serviceJobs,
  serviceStops,
  serviceLaunches,
  workerArgs,
} from "../runtime.ts";
import { supervise } from "../worker.mjs";
import { fs as io } from "../filesystem.ts";

async function deadPid() {
  const p = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await once(p, "exit");
  return p.pid;
}

test("independent senders, status, receipts and stops progress while lifecycle lock is held", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(root);
  const release = await claim(root.path("metadata", "lock"), {});
  try {
    const modulePath = new URL("../core.ts", import.meta.url).href;
    await Promise.all(
      [b, c].map(
        (agent) =>
          new Promise((resolve, reject) => {
            const p = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `import {Swarm} from ${JSON.stringify(modulePath)}; const s=new Swarm(${JSON.stringify(root.dir)},${JSON.stringify(agent.actor)}); await Promise.all(Array.from({length:6},(_,i)=>s.send({channel:'general',content:s.actor+':'+i},'op-'+i))); await s.status('concurrent-ready');`,
              ],
              { stdio: ["ignore", "pipe", "pipe"] },
            );
            let err = "";
            p.stderr.on("data", (x) => (err += x));
            p.on("error", reject);
            p.on("exit", (code) =>
              code === 0 ? resolve() : reject(Error(err)),
            );
          }),
      ),
    );
    const pending = await root.pending();
    assert.equal(pending.length, 12);
    assert.equal(
      new Set((await root.state()).sends.map((x) => x.sequence)).size,
      12,
    );
    for (const m of pending) await root.receipt(m.message_id);
    assert.deepEqual(await root.pending(), []);
    assert.equal(
      (await root.agents({ keywords_in_status: "concurrent-ready" })).agents
        .length,
      2,
    );
    await root.stop();
    assert.equal((await b.controls()).length, 1);
    assert.equal((await c.controls()).length, 1);
  } finally {
    await release();
  }
});

test("concurrent same-operation retries coalesce; abandoning prepared content cannot block other senders", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const attempts = await Promise.all(
    Array.from({ length: 8 }, () =>
      root.send({ channel: "general", content: "once" }, "same-call"),
    ),
  );
  assert.equal(new Set(attempts.map((x) => x.message_id)).size, 1);
  assert.equal((await b.pending()).length, 1);
  assert.equal(
    (await root.readChannel({ name: "general" })).messages.length,
    1,
  );
  await assert.rejects(
    root.send({ channel: "general", content: "different" }, "same-call"),
    /reused/,
  );
  await atomic(
    root.path("messages", `${uuid()}.json`),
    record("chat", { prepared: true }),
  );
  await b.send({ dm_recipient: root.actor, content: "still working" });
  assert.equal((await root.pending()).length, 1);
});

test("admission failure records terminal outcome and releases owner without metadata lock; restart is not wedged", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  await fs.rm(root.path("agents", b.actor, "session.jsonl"));
  const release = await claim(root.path("metadata", "lock"), {});
  try {
    await assert.rejects(supervise(workerArgs(root.dir, b.actor, l)), /ENOENT/);
    assert.equal(
      (await json(root.path("launches", l, "outcome.json"))).state,
      "failed",
    );
    await assert.rejects(
      fs.access(root.path("agents", b.actor, "runtime", "owner")),
      { code: "ENOENT" },
    );
    await root.stop();
  } finally {
    await release();
  }
  // Restore the retained file; no replacement session is fabricated by restart.
  await fs.writeFile(
    root.path("agents", b.actor, "session.jsonl"),
    "retained fixture",
  );
  const result = await root.restart();
  assert.equal(result.outcomes[0].state, "needs_launch");
});

test("dead local supervisor before admission is reconciled; admitted or unknown jobs remain fenced", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b),
    pid = await deadPid();
  const path = root.path("launches", l, "request.json");
  await atomic(path, {
    ...(await json(path)),
    supervision_protocol: 1,
    process_scope: processScope,
  });
  await atomic(
    root.path("launches", l, "submission.json"),
    record("outcome", { launch_id: l, state: "queued", handle: String(pid) }),
  );
  await atomic(
    root.path("agents", b.actor, "runtime", "owner", "owner.json"),
    record("owner", {
      host,
      pid,
      process_scope: processScope,
      token: uuid(),
      launch_id: l,
    }),
  );
  await root.stop();
  await serviceJobs(root);
  assert.equal(
    (await json(root.path("launches", l, "outcome.json"))).state,
    "failed",
  );
  assert.equal((await root.restart()).outcomes[0].state, "needs_launch");
  const second = await launch(root, b);
  await atomic(root.path("launches", second, "request.json"), {
    ...(await json(root.path("launches", second, "request.json"))),
    supervision_protocol: 1,
    process_scope: processScope,
  });
  await atomic(
    root.path("launches", second, "submission.json"),
    record("outcome", {
      launch_id: second,
      state: "queued",
      handle: String(pid),
    }),
  );
  await atomic(
    root.path("launches", second, "admission.json"),
    record("admission", { launch_id: second, pid }),
  );
  await root.stop();
  await serviceJobs(root);
  assert((await root.restart()).blocked_agents.includes(b.actor));
  await assert.rejects(
    fs.access(root.path("launches", second, "outcome.json")),
    { code: "ENOENT" },
  );
});

test("confirmed dead local metadata claim is reclaimable; live/remote/unattributed claims are not stolen", async (t) => {
  const { root } = await fixture(t),
    pid = await deadPid();
  const path = root.path("metadata", "lock");
  await atomic(
    join(path, "owner.json"),
    record("owner", { host, pid, process_scope: processScope, token: uuid() }),
  );
  await Promise.all(
    Array.from({ length: 4 }, () =>
      root.transaction((s) => {
        s.agents[root.actor].assignment += ".";
        return null;
      }),
    ),
  );
  assert.equal((await root.state()).agents[root.actor].assignment, "....");
  for (const owner of [
    { host, process_scope: processScope, pid: process.pid, token: uuid() },
    { host: "other-host", process_scope: processScope, pid, token: uuid() },
    { host, process_scope: "foreign-pid-namespace", pid, token: uuid() },
    { host, pid, token: uuid() },
    {},
  ]) {
    await atomic(join(path, "owner.json"), record("owner", owner));
    assert.equal(await recoverDeadClaim(path), false);
    await assert.rejects(
      claim(path, {}, 25, { recoverDeadLocal: true }),
      /never auto-stolen/,
    );
    await fs.rm(path, { recursive: true });
  }
});

test("cancellation I/O failure is isolated by job, terminal jobs skipped, retry can recover", async (t) => {
  const { root, agentDir, base } = await fixture(t);
  const adapter = join(base, "adapter.mjs"),
    calls = join(base, "cancels.txt"),
    fail = join(base, "fail");
  await fs.writeFile(
    adapter,
    `import fs from 'node:fs';const op=process.argv[2];const args=process.argv.slice(3);const r=JSON.parse(fs.readFileSync(args[args.indexOf('--request')+1],'utf8'));if(op==='cancel'){fs.appendFileSync(${JSON.stringify(calls)},r.agent_id+'\\n');if(fs.existsSync(${JSON.stringify(fail)})&&r.agent_id===fs.readFileSync(${JSON.stringify(fail)},'utf8')){console.error('EIO: i/o error');process.exit(1)}console.log(JSON.stringify({launch_id:r.launch_id,accepted:true}));}else console.log(JSON.stringify({launch_id:r.launch_id,state:'queued',handle:'job'}));`,
  );
  await atomic(join(agentDir, "settings.json"), {
    swarm: {
      launchLocations: {
        cluster: {
          type: "script",
          submit: [process.execPath, adapter, "submit"],
          cancel: [process.execPath, adapter, "cancel"],
        },
      },
    },
  });
  await root.reloadConfig(agentDir);
  const b = await child(root, { launch_location: "cluster" }),
    c = await child(root, { launch_location: "cluster" });
  await serviceLaunches(root);
  await fs.writeFile(fail, b.actor);
  await root.stop();
  const errors = [];
  await serviceStops(root, (e, agent) => errors.push({ e, agent }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].agent, b.actor);
  assert.match(errors[0].e.message, /EIO/);
  const s = await root.state(),
    bl = s.agents[b.actor].launch_id,
    cl = s.agents[c.actor].launch_id;
  assert.equal(
    (await json(root.path("launches", cl, "cancel.json"))).state,
    "unconfirmed",
  );
  await fs.rm(fail);
  await serviceStops(root);
  assert.equal(
    (await json(root.path("launches", bl, "cancel.json"))).state,
    "unconfirmed",
  );
  await atomic(
    root.path("launches", bl, "outcome.json"),
    record("outcome", { launch_id: bl, state: "exited" }),
  );
  const before = await fs.readFile(calls, "utf8");
  await serviceStops(root);
  assert.equal(await fs.readFile(calls, "utf8"), before);
});

test("failure persisting running outcome fences live child before publishing termination or releasing owner", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  const original = io.rename;
  let injected = false;
  io.rename = async (source, destination, ...args) => {
    if (!injected && destination === root.path("launches", l, "outcome.json")) {
      injected = true;
      throw Object.assign(
        Error("injected I/O loss before running publication"),
        { code: "EIO" },
      );
    }
    return original(source, destination, ...args);
  };
  try {
    await assert.rejects(
      supervise(workerArgs(root.dir, b.actor, l), {
        childCommand: [process.execPath, "-e", "setInterval(()=>{},1000)"],
      }),
      /injected I\/O/,
    );
    const outcome = await json(root.path("launches", l, "outcome.json"));
    assert.equal(outcome.state, "failed");
    assert.throws(() => process.kill(outcome.pid, 0), { code: "ESRCH" });
    await assert.rejects(
      fs.access(root.path("agents", b.actor, "runtime", "owner")),
      { code: "ENOENT" },
    );
  } finally {
    io.rename = original;
  }
});

test("mailbox transport activation preserves retained state, gates running older nodes and is root-only", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const retained = await root.send({
    dm_recipient: b.actor,
    content: "retained history",
  });
  const canonical = root.path(
    "agents",
    b.actor,
    "mailbox",
    `${retained.message_id}.json`,
  );
  const saved = await json(canonical);
  await fs.rm(canonical);
  await atomic(
    root.path("send-order", "1.json"),
    record("send_commit", {
      manifest: record("send", {
        message_id: retained.message_id,
        operation_id: saved.chat.operation_id,
        recipients: saved.recipients,
        sequence: 1,
      }),
      fingerprint: saved.fingerprint,
      retirements: saved.retirements,
      dm_recipient: b.actor,
      created_at: saved.chat.created_at,
    }),
  );
  const n = await root.pin();
  const { chat_transport, ...legacy } = n;
  await atomic(root.path("namespace.json"), legacy);
  const release = await claim(
    root.path("agents", b.actor, "runtime", "owner"),
    {},
  );
  await assert.rejects(root.upgradeTransport(), /Stop and reconcile/);
  assert.equal((await root.pin()).chat_transport, undefined);
  await assert.rejects(b.upgradeTransport(), /Root/);
  await release();
  await root.upgradeTransport();
  assert.equal((await root.pin()).root_session_id, n.root_session_id);
  assert.equal((await b.pending())[0].content, "retained history");
  assert.equal((await root.pin()).chat_transport, "mailbox-v2");
  assert.equal((await json(canonical)).chat.content, "retained history");
});

test("late send publication preserves retirement boundaries and order across lifecycle commits", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(root);
  async function delayedSend(input, between) {
    const original = io.link;
    let release, entered;
    const started = new Promise((r) => (entered = r)),
      gate = new Promise((r) => (release = r));
    let held = false;
    io.link = async (source, destination, ...args) => {
      if (
        !held &&
        (destination.includes("/channels/general/messages/") ||
          destination.includes("/mailbox/"))
      ) {
        held = true;
        entered();
        await gate;
      }
      return original(source, destination, ...args);
    };
    const task = root.send(input);
    task.catch(() => {});
    try {
      await started;
      await between();
      release();
      return await task;
    } finally {
      release();
      io.link = original;
      await task.catch(() => {});
    }
  }
  let fast;
  const late = await delayedSend(
    { channel: "general", content: "late old membership" },
    async () => {
      await root.retire(b.actor);
      // Independent publication progresses while an older message is delayed.
      await root.transaction(() => null);
      fast = await root.send({
        channel: "general",
        content: "fast new membership",
      });
    },
  );
  assert.deepEqual(await b.pending(), []);
  const history = (await root.readChannel({ name: "general" })).messages;
  assert.deepEqual(
    history.map((m) => m.message_id),
    [late.message_id, fast.message_id],
  );
  assert.equal((await c.pending()).length, 2);
  const d = await child(root);
  await delayedSend({ dm_recipient: d.actor, content: "late DM revives" }, () =>
    root.retire(d.actor),
  );
  assert.equal(
    (await root.state()).agents[d.actor].participation,
    "participating",
  );
  assert.equal((await d.pending())[0].content, "late DM revives");
});

test("ordinary runtime claim acquisition never steals a dead supervisor's potentially live child", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    pid = await deadPid();
  const ownerPath = root.path("agents", b.actor, "runtime", "owner");
  const token = uuid();
  await atomic(
    join(ownerPath, "owner.json"),
    record("owner", { host, pid, process_scope: processScope, token }),
  );
  await assert.rejects(claim(ownerPath, {}, 25), /never auto-stolen/);
  assert.equal((await json(join(ownerPath, "owner.json"))).token, token);
});

test("same hostname in another or unknown PID domain cannot certify a pre-admission job dead", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b),
    pid = await deadPid();
  const requestPath = root.path("launches", l, "request.json");
  const request = { ...(await json(requestPath)), supervision_protocol: 1 };
  await atomic(
    root.path("launches", l, "submission.json"),
    record("outcome", { launch_id: l, state: "queued", handle: String(pid) }),
  );
  await root.stop();
  for (const scope of [null, "another-kernel-or-pid-namespace"]) {
    await atomic(requestPath, { ...request, process_scope: scope });
    await serviceJobs(root);
    await assert.rejects(fs.access(root.path("launches", l, "outcome.json")), {
      code: "ENOENT",
    });
    assert((await root.restart()).blocked_agents.includes(b.actor));
  }
  await atomic(requestPath, { ...request, process_scope: processScope });
  await serviceJobs(root);
  assert.equal((await root.restart()).outcomes[0].state, "needs_launch");
});

test("delayed reclaimer cannot recreate a removed lock or touch its replacement", async (t) => {
  const { root } = await fixture(t),
    pid = await deadPid(),
    token = uuid();
  const path = root.path("metadata", "lock");
  await atomic(
    join(path, "owner.json"),
    record("owner", { host, pid, process_scope: processScope, token }),
  );
  const original = io.mkdir;
  let calls = 0,
    earlyEntered = false,
    lateEntered = false,
    releaseEarly,
    releaseLate;
  const bothEntered = new Promise((r) => (releaseEarly = r)),
    allowLate = new Promise((r) => (releaseLate = r));
  io.mkdir = async (p, options) => {
    if (p === root.path("metadata") && options?.recursive) {
      calls++;
      if (calls === 1) {
        earlyEntered = true;
        await bothEntered;
      } else if (calls === 2) {
        lateEntered = true;
        releaseEarly();
        await allowLate;
      }
    }
    return original(p, options);
  };
  let early, late, releaseReplacement;
  try {
    early = recoverDeadClaim(path);
    early.catch(() => {});
    await until(() => earlyEntered, 2000);
    late = recoverDeadClaim(path);
    late.catch(() => {});
    await until(() => lateEntered, 2000);
    assert.equal(await early, true);
    await assert.rejects(fs.access(path), { code: "ENOENT" });
    releaseReplacement = await claim(path, {});
    const replacement = await json(join(path, "owner.json"));
    releaseLate();
    assert.equal(await late, false);
    assert.equal(
      (await json(join(path, "owner.json"))).token,
      replacement.token,
    );
    assert.equal(
      (await json(`${path}.reclaim-${token}.json`)).owner_token,
      token,
    );
  } finally {
    releaseEarly();
    releaseLate();
    io.mkdir = original;
    await Promise.allSettled([early, late].filter(Boolean));
    await releaseReplacement?.();
  }
});
