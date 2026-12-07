import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixture, child, launch, until } from "./helpers.mjs";
import { atomic, claim, json } from "../storage.mjs";
import {
  parseWorkerArgs,
  workerArgs,
  admit,
  claimRuntime,
  serviceLaunches,
} from "../runtime.mjs";
import { supervise } from "../worker.mjs";
test("strict four flags, wrong agent, stale launch, maintenance and duplicate ownership", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  const args = workerArgs(root.dir, b.actor, l);
  assert.deepEqual(parseWorkerArgs(args), {
    dir: root.dir,
    agent: b.actor,
    launch: l,
  });
  assert.throws(() => parseWorkerArgs([...args, "--continue"]), /Unknown/);
  assert.throws(() => parseWorkerArgs([...args, "--swarm-node"]), /duplicate/);
  assert.throws(() => parseWorkerArgs(args.slice(0, -2)), /four/);
  await admit(b, l);
  const release = await claimRuntime(b, l);
  await assert.rejects(claimRuntime(b, l), /never auto-stolen/);
  await release();
  await root.stop();
  await assert.rejects(admit(b, l), /stopped/);
});
test("external watchdog kills stuck event loop, persists confirmed exit, releases ownership", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  const task = supervise(workerArgs(root.dir, b.actor, l), {
    childCommand: [process.execPath, "-e", "while(true){}"],
    interval: 20,
    killDelay: 50,
  });
  await until(async () => {
    try {
      return (
        (await json(root.path("launches", l, "outcome.json"))).state ===
        "running"
      );
    } catch {
      return false;
    }
  });
  await root.stop();
  await task;
  assert.equal(
    (await json(root.path("launches", l, "outcome.json"))).state,
    "exited",
  );
  await assert.rejects(
    fs.access(root.path("agents", b.actor, "runtime", "owner")),
  );
  assert.equal((await root.state()).agents[b.actor].execution, "exited");
});
test("grace deadline uses original time and immediate escalation cannot be extended", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  const task = supervise(workerArgs(root.dir, b.actor, l), {
    childCommand: [process.execPath, "-e", "setInterval(()=>{},1000)"],
    interval: 20,
    killDelay: 50,
  });
  await until(async () => {
    try {
      return (
        (await json(root.path("launches", l, "outcome.json"))).state ===
        "running"
      );
    } catch {
      return false;
    }
  });
  const start = Date.now();
  await root.stop({ mode: "graceful", timeout_seconds: 0.15 });
  await task;
  assert(Date.now() - start < 1500);
  assert(Date.now() - start >= 100);
});
test("script launcher forwards exact argv with spaces, coalesces requests, leaves uncertain submissions visible", async (t) => {
  const { root, dir, agentDir } = await fixture(t);
  const script = root.path("launchers", "submit.mjs");
  await atomic(
    script,
    `#!/usr/bin/env node\nimport fs from 'node:fs';const args=process.argv.slice(2);const request=JSON.parse(fs.readFileSync(args[args.indexOf('--request')+1],'utf8'));fs.writeFileSync(${JSON.stringify(root.path("forwarded.json"))},JSON.stringify(args.slice(args.indexOf('--')+1)));console.log(JSON.stringify({launch_id:request.launch_id,handle:'fake-job',state:'queued'}));\n`,
    { raw: true },
  );
  await fs.chmod(script, 0o700);
  await atomic(root.path("settings.json"), {
    swarm: {
      defaultLaunchLocation: "cluster",
      launchLocations: { cluster: { type: "script", submit: [script] } },
    },
  });
  await root.reloadConfig(agentDir);
  const b = await child(root);
  await Promise.all([serviceLaunches(root), serviceLaunches(root)]);
  const s = await root.state(),
    a = s.agents[b.actor],
    r = await json(root.path("launches", a.launch_id, "request.json"));
  assert.deepEqual(
    await json(root.path("forwarded.json")),
    workerArgs(dir, b.actor, a.launch_id),
  );
  assert.equal(a.generation, 1);
  assert.equal(a.execution, "queued");
  assert.equal(r.agent_id, b.actor);
  assert.equal(
    (await json(root.path("launches", a.launch_id, "submission.json"))).handle,
    "fake-job",
  );
  await assert.rejects(
    root.restart().then((x) => {
      assert(x.blocked_agents.includes(b.actor));
      throw new Error("blocked correctly");
    }),
    /blocked correctly/,
  );
});
test("independent Node processes serialize revisions without lost status updates", async (t) => {
  const { root } = await fixture(t);
  const core = fileURLToPath(new URL("../core.mjs", import.meta.url));
  const children = await Promise.all(
    Array.from({ length: 5 }, () => child(root)),
  );
  await Promise.all(
    children.map(
      (b, i) =>
        new Promise((resolve, reject) => {
          const p = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import {Swarm} from ${JSON.stringify(core)};await new Swarm(${JSON.stringify(root.dir)},${JSON.stringify(b.actor)}).status('process-${i}');`,
            ],
            { stdio: ["ignore", "ignore", "pipe"] },
          );
          let err = "";
          p.stderr.on("data", (x) => (err += x));
          p.on("error", reject);
          p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
        }),
    ),
  );
  const s = await root.state();
  for (const [i, b] of children.entries())
    assert.equal(s.agents[b.actor].status_text, `process-${i}`);
});
