import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { fixture, child, launch } from "./helpers.mjs";
import { atomic, json, claim } from "../storage.mjs";
import {
  deadlineFor,
  admit,
  serviceLaunches,
  serviceStops,
  serviceJobs,
} from "../runtime.mjs";

test("fake-clock 180s grace retains original monotonic deadline across duplicates, delayed observation and backwards wall-clock jump", () => {
  const c = { mode: "graceful", deadline: 1180000 };
  let deadline = deadlineFor([c], 1000000, 100);
  assert.equal(deadline, 180100);
  deadline = deadlineFor([c], 1005000, 5100, deadline);
  assert.equal(deadline, 180100);
  deadline = deadlineFor(
    [{ mode: "graceful", deadline: 2000000 }],
    900000,
    6100,
    deadline,
  );
  assert.equal(deadline, 180100);
  assert.equal(deadlineFor([c], 1200000, 100), 100);
  assert.equal(
    deadlineFor([{ mode: "immediate" }], 1000000, 6100, deadline),
    6100,
  );
});
test("single-target latch releases explicitly without changing running peers epoch; active peer reported already-running", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(root);
  const bl = await launch(root, b),
    cl = await launch(root, c);
  const release = await claim(
    root.path("agents", c.actor, "runtime", "owner"),
    {},
  );
  t.after(() => release().catch(() => {}));
  const epoch = (await root.state()).epoch;
  await root.stop({ targets: [b.actor] });
  assert.equal(await b.blocked(await b.state()), true);
  assert.equal(await c.blocked(await c.state()), false);
  await atomic(root.path("launches", bl, "outcome.json"), {
    version: 1,
    kind: "outcome",
    launch_id: bl,
    state: "exited",
  });
  // c is still owned/running and must neither block independent b nor be reset.
  await atomic(root.path("launches", cl, "outcome.json"), {
    version: 1,
    kind: "outcome",
    launch_id: cl,
    state: "running",
  });
  const r = await root.restart([b.actor, c.actor]);
  assert.equal(
    r.outcomes.find((x) => x.agent_id === c.actor).state,
    "already_running",
  );
  assert.equal(await b.blocked(await b.state()), false);
  assert.equal((await root.state()).epoch, epoch);
  assert.equal((await root.state()).agents[c.actor].launch_id, cl);
  await assert.rejects(admit(b, bl), /Stale/);
});
test("offline launch owner means durable pending work, not arbitrary compute-node submission", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    c = await child(b);
  await root.send({ dm_recipient: c.actor, content: "pending" });
  await serviceLaunches(b);
  const a = (await root.state()).agents[c.actor];
  assert.equal(a.execution, "needs_launch");
  assert.equal(a.launch_id, null);
  assert.equal(a.launch_owner_agent_id, root.actor);
});
test("retirement cannot be revived by DM during a bulk stop and cannot be restarted as ordinary worker", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  await root.retire(b.actor);
  await root.stop();
  await root.send({ dm_recipient: b.actor, content: "later" });
  assert.equal((await root.state()).agents[b.actor].participation, "retired");
  const result = await root.restart([b.actor]);
  assert.equal(result.outcomes[0].state, "ineligible");
});
test("pinned query/cancel contracts distinguish acceptance from confirmed job exit", async (t) => {
  const { root, agentDir } = await fixture(t);
  const script = root.path("launchers", "scheduler.mjs");
  await atomic(
    script,
    `#!/usr/bin/env node\nimport fs from 'node:fs';const [op,...args]=process.argv.slice(2);const r=JSON.parse(fs.readFileSync(args[args.indexOf('--request')+1],'utf8'));if(op==='submit')console.log(JSON.stringify({launch_id:r.launch_id,handle:'fake-job',state:'queued'}));else if(op==='cancel')console.log(JSON.stringify({launch_id:r.launch_id,accepted:true}));else console.log(JSON.stringify({launch_id:r.launch_id,state:'completed'}));\n`,
    { raw: true },
  );
  await fs.chmod(script, 0o700);
  await atomic(root.path("settings.json"), {
    swarm: {
      defaultLaunchLocation: "site",
      launchLocations: {
        site: {
          type: "script",
          submit: [script, "submit"],
          query: [script, "query"],
          cancel: [script, "cancel"],
        },
      },
    },
  });
  await root.reloadConfig(agentDir);
  const b = await child(root);
  await serviceLaunches(root);
  const a = (await root.state()).agents[b.actor];
  await root.stop();
  await serviceStops(root);
  assert.equal(
    (await json(root.path("launches", a.launch_id, "cancel.json"))).state,
    "unconfirmed",
  );
  assert((await root.restart()).blocked_agents.includes(b.actor));
  await serviceJobs(root);
  assert.equal(
    (await json(root.path("launches", a.launch_id, "outcome.json"))).state,
    "exited",
  );
  assert(
    (await root.restart()).outcomes.some((x) => x.state === "needs_launch"),
  );
  await assert.rejects(admit(b, a.launch_id), /Stale/);
});
