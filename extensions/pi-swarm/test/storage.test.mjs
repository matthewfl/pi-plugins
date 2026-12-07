import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { atomic, json, rescan } from "../storage.mjs";
import { fixture, until } from "./helpers.mjs";
test("atomic publication exposes complete JSON, exclusive records never overwrite, temp files ignored", async (t) => {
  const { dir } = await fixture(t),
    path = join(dir, "atomic.json");
  await atomic(path, { n: 0 });
  let done = false;
  const reader = (async () => {
    while (!done) {
      assert(Number.isInteger((await json(path)).n));
      await new Promise((r) => setImmediate(r));
    }
  })();
  await Promise.all(
    Array.from({ length: 30 }, (_, n) =>
      atomic(path, { n, padding: "x".repeat(2048) }),
    ),
  );
  done = true;
  await reader;
  await assert.rejects(
    atomic(path, { n: 99 }, { exclusive: true }),
    (e) => e.code === "EEXIST",
  );
  assert.notEqual((await json(path)).n, 99);
  assert(!(await fs.readdir(dir)).some((x) => x.endsWith(".tmp")));
});
test("watcher hints not required: polling runs without any filesystem event and never overlaps", async (t) => {
  const { dir } = await fixture(t);
  let scans = 0,
    active = 0,
    max = 0;
  const errors = [];
  const close = rescan(
    dir,
    async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 20));
      scans++;
      active--;
    },
    (e) => errors.push(e),
    10,
  );
  await until(() => scans >= 3);
  await close();
  assert.equal(max, 1);
  assert.deepEqual(errors, []);
  const count = scans;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(scans, count);
});
