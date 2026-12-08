import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixture } from "./helpers.mjs";
import { sdk } from "../sessions.ts";
const exec = promisify(execFile);
const adapter = fileURLToPath(
  new URL(
    "../skills/swarm-management/examples/slurm-adapter.mjs",
    import.meta.url,
  ),
);

test("Slurm example preserves worker argv, discovers duplicate submits and distinguishes cancellation from terminal evidence", async (t) => {
  const { base } = await fixture(t);
  const bin = join(base, "bin");
  await fs.mkdir(bin);
  const statePath = join(base, "scheduler.json"),
    logPath = join(base, "calls.jsonl");
  const fake = `#!/usr/bin/env node
import fs from 'node:fs'; import {basename} from 'node:path';
const name=basename(process.argv[1]), args=process.argv.slice(2), s=JSON.parse(fs.readFileSync(process.env.FAKE_STATE));
fs.appendFileSync(process.env.FAKE_LOG,JSON.stringify({name,args})+'\\n');
if(s.fail===name)process.exit(2);
process.stdout.write(name==='sbatch'?'12345;cluster\\n':name==='squeue'?(s.queue||''):name==='sacct'?(s.history||''):'');
`;
  for (const name of ["sbatch", "squeue", "sacct", "scancel"]) {
    await fs.writeFile(join(bin, name), fake);
    await fs.chmod(join(bin, name), 0o755);
  }
  const requestPath = join(base, "request with spaces.json");
  const id = "147c91da-e5fa-49a1-a685-cf7fba95e74e";
  await fs.writeFile(requestPath, JSON.stringify({ launch_id: id }));
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    FAKE_STATE: statePath,
    FAKE_LOG: logPath,
  };
  const write = async (state) => fs.writeFile(statePath, JSON.stringify(state));
  const run = async (op, args = []) =>
    JSON.parse(
      (
        await exec(
          process.execPath,
          [adapter, op, "--request", requestPath, ...args],
          { env },
        )
      ).stdout,
    );
  await write({});
  const argv = [
    "--swarm-node",
    "--swarm-dir",
    "/shared path/project",
    "--swarm-agent-id",
    id,
    "--swarm-launch-id",
    id,
  ];
  assert.equal((await run("submit", ["--", ...argv])).handle, "12345");
  const calls = () =>
    fs.readFile(logPath, "utf8").then((x) =>
      x
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x)),
    );
  const submit = (await calls()).find((x) => x.name === "sbatch");
  assert.deepEqual(submit.args.slice(-argv.length), argv);
  await assert.rejects(
    run("submit", ["--", ...argv]),
    /EEXIST/,
    "uncertain invisible submit cannot be repeated",
  );
  assert.equal((await calls()).filter((x) => x.name === "sbatch").length, 1);
  await write({ queue: "12345|RUNNING\n" });
  assert.equal((await run("submit", ["--", ...argv])).handle, "12345");
  assert.equal((await run("query")).state, "running");
  assert.equal((await run("cancel")).state, "cancel_requested");
  assert.deepEqual((await calls()).find((x) => x.name === "scancel").args, [
    "12345",
  ]);
  for (const [scheduler, state] of [
    ["PENDING", "queued"],
    ["SUSPENDED", "running"],
    ["COMPLETED", "completed"],
    ["FAILED", "failed"],
    ["PREEMPTED", "preempted"],
    ["CANCELLED", "canceled"],
    ["FUTURE_STATE", "unknown"],
  ]) {
    await write({ history: `12345|${scheduler}\n` });
    assert.equal((await run("query")).state, state);
  }
  await write({ history: "12345|COMPLETED\n12346|MYSTERY\n" });
  assert.equal(
    (await run("query")).state,
    "unknown",
    "all duplicate allocations need terminal evidence",
  );
  await write({});
  assert.equal((await run("query")).state, "unknown");
  await write({ fail: "squeue" });
  await assert.rejects(run("query"));
});

test("installed-style skills discover both roles and resolve README and example references from skill directory", async () => {
  const pi = await sdk();
  const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
  const loaded = pi.loadSkillsFromDir({ dir: skillsDir, source: "test" });
  assert.deepEqual(loaded.diagnostics, []);
  assert.deepEqual(loaded.skills.map((s) => s.name).sort(), [
    "swarm-agent",
    "swarm-management",
  ]);
  for (const skill of loaded.skills) {
    const text = await fs.readFile(skill.filePath, "utf8");
    for (const [, ref] of text.matchAll(/\]\(([^)]+)\)/g))
      if (!ref.includes("://"))
        await fs.access(join(dirname(skill.filePath), ref));
  }
});
