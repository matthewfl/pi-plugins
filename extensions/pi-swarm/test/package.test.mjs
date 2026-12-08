import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { VERSION } from "../storage.ts";

test("release manifest, lockfile and runtime identity stay aligned for public Pi publication", async () => {
  const pkg = JSON.parse(
    await fs.readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const lock = JSON.parse(
    await fs.readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
  );
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert(
    VERSION.startsWith(pkg.version + "+"),
    "runtime reports the published release version",
  );
  assert.equal(pkg.publishConfig.access, "public");
  assert.notEqual(pkg.private, true);
  assert(pkg.keywords.includes("pi-package"));
  assert.equal(pkg.repository.directory, "extensions/pi-swarm");
  assert.equal(pkg.license, "MIT");
  assert(
    (
      await fs.readFile(new URL("../LICENSE", import.meta.url), "utf8")
    ).startsWith("MIT License"),
  );
  for (const file of [...pkg.pi.extensions, pkg.bin["pi-swarm-node"]])
    await fs.access(new URL("../" + file, import.meta.url));
});

test("npm-style symlinked worker bin actually runs and validates flags instead of silently exiting", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pi-swarm-bin-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "pi-swarm-node");
  await fs.symlink(
    fileURLToPath(new URL("../dist/worker.mjs", import.meta.url)),
    bin,
  );
  for (const [args, error] of [
    [[], "All four swarm-node flags required"],
    [["--unknown"], "Unknown/duplicate worker argument"],
  ]) {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 10000 });
    assert.equal(r.error, undefined);
    assert.equal(r.status, 1);
    assert(r.stderr.includes(error), r.stderr);
    assert.equal(r.stdout, "");
  }
});
