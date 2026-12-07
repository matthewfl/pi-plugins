import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture } from "./helpers.mjs";
import { atomic, json, uuid } from "../storage.mjs";
import { workerArgs } from "../runtime.mjs";
const run = promisify(execFile);
test("shipped job wrapper preserves exact worker argv through PATH entry point (including spaces)", async (t) => {
  const { base, dir } = await fixture(t),
    bin = join(base, "bin"),
    output = join(base, "argv.json");
  await fs.mkdir(bin);
  const fake = join(bin, "pi-swarm-node");
  await atomic(
    fake,
    "#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.SWARM_TEST_ARGV,JSON.stringify(process.argv.slice(2)));\n",
    { raw: true },
  );
  await fs.chmod(fake, 0o700);
  const args = workerArgs(dir, uuid(), uuid());
  await run(
    "bash",
    [
      fileURLToPath(
        new URL(
          "../skills/swarm-management/examples/worker-job.sh",
          import.meta.url,
        ),
      ),
      ...args,
    ],
    {
      env: {
        ...process.env,
        PATH: bin + ":" + process.env.PATH,
        SWARM_TEST_ARGV: output,
      },
    },
  );
  assert.deepEqual(await json(output), args);
});
test("shipped forwarding-only adapter consumes request bookkeeping without launching a job", async (t) => {
  const { root } = await fixture(t),
    launch = uuid(),
    path = root.path("test-request.json");
  await atomic(path, { launch_id: launch });
  const args = workerArgs(root.dir, uuid(), launch);
  const result = await run(process.execPath, [
    fileURLToPath(
      new URL(
        "../skills/swarm-management/examples/forwarding-adapter.mjs",
        import.meta.url,
      ),
    ),
    "--request",
    path,
    "--",
    ...args,
  ]);
  assert.equal(JSON.parse(result.stdout).handle, "dry-run-NOT-A-JOB");
  assert.deepEqual(JSON.parse(result.stderr).forwarded_worker_argv, args);
});
