import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fixture, child, launch } from "./helpers.mjs";
import { atomic, json } from "../storage.mjs";
import { workerArgs } from "../runtime.mjs";
import { supervise } from "../worker.mjs";
test(
  "worker fails closed before model work if a required resource cannot load; ownership is released after actual exit",
  { timeout: 15000 },
  async (t) => {
    const { root, agentDir } = await fixture(t),
      prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    });
    await atomic(
      join(agentDir, "extensions", "broken.ts"),
      "export default function(){throw new Error('intentional isolated bootstrap failure');}\n",
      { raw: true },
    );
    const b = await child(root),
      l = await launch(root, b);
    const result = await supervise(workerArgs(root.dir, b.actor, l));
    assert.notEqual(result.code, 0);
    assert.equal(
      (await json(root.path("launches", l, "outcome.json"))).state,
      "exited",
    );
    assert(
      !(
        await fs.readFile(root.path("agents", b.actor, "session.jsonl"), "utf8")
      ).includes("pi-swarm-assignment"),
    );
    await assert.rejects(
      fs.access(root.path("agents", b.actor, "runtime", "owner")),
    );
  },
);
