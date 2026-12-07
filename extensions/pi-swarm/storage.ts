// @ts-nocheck — runtime modules are exercised by the Node test suite.
import * as fs from "node:fs/promises";
import { watch, readFileSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { hostname } from "node:os";
// Exact source-build fingerprint for launch/runtime provenance. Protocol version
// governs wire compatibility. Deploy immutable side-by-side package directories.
export const VERSION =
  "0.1.0+" +
  createHash("sha256")
    .update(
      [
        "storage.ts",
        "config.ts",
        "core.ts",
        "sessions.ts",
        "runtime.ts",
        "worker.mjs",
        "index.ts",
        "dashboard.ts",
      ]
        .map((name) => readFileSync(new URL(name, import.meta.url), "utf8"))
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16);
export const uuid = () => randomUUID();
export const host = hostname();
export const record = (kind, data) => ({ version: 1, kind, ...data });
export const digest = (x) =>
  createHash("sha256")
    .update(typeof x === "string" ? x : JSON.stringify(x))
    .digest("hex");
export function assert(ok, message) {
  if (!ok) throw new Error(message);
}
export function id(x) {
  assert(
    typeof x === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        x,
      ),
    "Invalid UUID",
  );
  return x;
}
export function inside(root, ref) {
  assert(
    typeof ref === "string" && ref.length > 0 && !isAbsolute(ref),
    "Expected namespace-relative path",
  );
  const p = resolve(root, ref);
  assert(
    relative(root, p) !== ".." && !relative(root, p).startsWith("../"),
    "Path traversal",
  );
  return p;
}
export function envelope(x, kind, keys) {
  assert(
    x && x.version === 1 && x.kind === kind,
    `Unsupported/malformed ${kind} version or kind`,
  );
  if (keys)
    for (const k of Object.keys(x))
      assert(
        ["version", "kind", ...keys].includes(k),
        `Unknown ${kind} field: ${k}`,
      );
  return x;
}
export function outcomeRecord(x, launch) {
  envelope(x, "outcome", [
    "launch_id",
    "state",
    "handle",
    "observed_at",
    "pid",
    "implementation_version",
    "code",
    "signal",
    "error",
    "scheduler_state",
  ]);
  assert(
    id(x.launch_id) === launch &&
      ["queued", "running", "exited", "failed", "canceled", "unknown"].includes(
        x.state,
      ),
    "Malformed/wrong launch outcome",
  );
  return x;
}
export async function json(path) {
  return JSON.parse(await fs.readFile(path, "utf8"));
}
export async function optional(path) {
  try {
    return await json(path);
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}
export async function files(path) {
  try {
    return (await fs.readdir(path)).filter((x) => x.endsWith(".json")).sort();
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}
// Temp and destination share a directory. fsync failures are not silently called durable.
export async function atomic(
  path,
  value,
  { exclusive = false, raw = false } = {},
) {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${uuid()}.tmp`);
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(raw ? value : JSON.stringify(value) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (exclusive) {
      await fs.link(temp, path);
      await fs.unlink(temp);
    } else await fs.rename(temp, path);
    const dir = await fs.open(dirname(path), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await fs.rm(temp, { force: true });
  }
}
export async function claim(path, owner, timeout = 2000) {
  const until = Date.now() + timeout;
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await fs.mkdir(path, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      assert(
        Date.now() < until,
        `Ownership/lock busy: ${path}; never auto-stolen`,
      );
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    await atomic(
      join(path, "owner.json"),
      record("owner", { host, pid: process.pid, token: uuid(), ...owner }),
    );
  } catch (e) {
    await fs.rm(path, { recursive: true, force: true });
    throw e;
  }
  let released = false;
  return async () => {
    if (!released) {
      released = true;
      await fs.rm(path, { recursive: true });
    }
  };
}
// Serialize hints and polls; polling alone must be sufficient. Watch recreation is best effort.
export function rescan(path, task, onError, interval = 1000) {
  let closed = false,
    running = false,
    again = false,
    watcher;
  const scan = async () => {
    if (closed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      try {
        await task();
      } catch (e) {
        onError(e);
      }
    } while (again && !closed);
    running = false;
  };
  const attach = () => {
    if (closed || watcher) return;
    try {
      watcher = watch(path, () => void scan());
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      /* poll will retry */
    }
  };
  attach();
  void scan();
  const timer = setInterval(() => {
    attach();
    void scan();
  }, interval);
  return async () => {
    closed = true;
    clearInterval(timer);
    watcher?.close();
    while (running) await new Promise((r) => setTimeout(r, 10));
  };
}
