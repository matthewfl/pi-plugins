// @ts-nocheck — runtime modules are exercised by the Node test suite.
import {
  fs,
  readFileSync,
  retryFilesystem,
  filesystemError,
  transientFilesystemError,
} from "./filesystem.ts";
import { watch, readlinkSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { hostname } from "node:os";
// Exact source-build fingerprint for launch/runtime provenance. Protocol version
// governs wire compatibility. Deploy immutable side-by-side package directories.
export const CODE_EXTENSION = new URL(import.meta.url).pathname.endsWith(".js")
  ? ".js"
  : ".ts";
const sourceBase = new URL(
  CODE_EXTENSION === ".js" ? "../" : "./",
  import.meta.url,
);
export const VERSION =
  "0.0.3+" +
  createHash("sha256")
    .update(
      [
        "storage.ts",
        "filesystem.ts",
        "pi-runtime.ts",
        "messaging.ts",
        "config.ts",
        "core.ts",
        "sessions.ts",
        "runtime.ts",
        "worker.mjs",
        "index.ts",
        "dashboard.ts",
      ]
        .map((name) => readFileSync(new URL(name, sourceBase), "utf8"))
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
// Hostnames can be shared by containers whose numeric PIDs mean different
// processes. An unavailable boot/PID-namespace identity disables local takeover.
export const processScope = (() => {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = readlinkSync("/proc/self/ns/pid");
    return boot && namespace ? digest(`${boot}:${namespace}`) : null;
  } catch {
    return null;
  }
})();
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
  const text = await fs.readFile(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw filesystemError("parse JSON", path, e);
  }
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
// Only private staging and idempotent directory flushing are replayed. An
// ambiguous rename/link is reconciled by exact destination bytes, never blindly
// repeated. A visible publication whose fsync fails is still reported uncertain.
export async function atomic(
  path,
  value,
  { exclusive = false, raw = false, io = fs } = {},
) {
  const contents = raw ? value : JSON.stringify(value) + "\n";
  const discard = async (temp) => {
    try {
      await retryFilesystem("remove private temporary file", temp, () =>
        io.rm(temp, { force: true }),
      );
    } catch (e) {
      process.emitWarning(e.message);
    }
  };
  const temp = await retryFilesystem(
    "prepare atomic publication",
    path,
    async () => {
      await io.mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const candidate = join(dirname(path), `.${uuid()}.tmp`);
      let handle;
      try {
        handle = await io.open(candidate, "wx", 0o600);
        await handle.writeFile(contents);
        await handle.sync();
        await handle.close();
        handle = undefined;
        return candidate;
      } catch (e) {
        if (handle) await handle.close().catch(() => {});
        if (handle || e.code !== "EEXIST") await discard(candidate);
        throw e;
      }
    },
  );
  let published = false;
  try {
    try {
      if (exclusive) await io.link(temp, path);
      else await io.rename(temp, path);
    } catch (e) {
      if (!transientFilesystemError(e)) throw e;
      try {
        const observed = await io.readFile(path);
        if (!Buffer.from(observed).equals(Buffer.from(contents)))
          throw Error("destination bytes differ");
      } catch (observed) {
        e.publicationUncertain = true;
        e.message += `; publication outcome could not be reconciled: ${observed.message}`;
        throw e;
      }
    }
    published = true;
    await retryFilesystem(
      "sync publication directory",
      dirname(path),
      async () => {
        const directory = await io.open(dirname(path), "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      },
    );
  } catch (e) {
    const error = filesystemError(
      published ? "durability after publication" : "publish",
      path,
      e,
    );
    if (published) error.publicationUncertain = true;
    throw error;
  } finally {
    await discard(temp);
  }
}
// Only same-host OS evidence can fence a dead owner. Timestamps, remote PIDs,
// missing owner records and permission errors never authorize reclamation.
export async function recoverDeadClaim(path, expected = {}) {
  const owner = await optional(join(path, "owner.json"));
  if (
    !owner ||
    owner.host !== host ||
    !processScope ||
    owner.process_scope !== processScope ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !owner.token
  )
    return false;
  try {
    id(owner.token);
  } catch {
    return false;
  }
  for (const [key, value] of Object.entries(expected))
    if (owner[key] !== value) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (e) {
    if (e.code !== "ESRCH") return false;
  }
  try {
    // Keep the election outside the lock directory. A delayed loser must not
    // recreate a removed lock via atomic()'s recursive parent creation. Retain
    // the token-specific marker so late contenders still see the same winner.
    await atomic(
      `${path}.reclaim-${owner.token}.json`,
      record("reclaim", { owner_token: owner.token, host, pid: process.pid }),
      { exclusive: true },
    );
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
  const current = await optional(join(path, "owner.json"));
  if (current?.token !== owner.token) return false;
  // One exclusive reclaimer; other participants cannot remove a replacement.
  // No participant can acquire this directory while the dead claim exists.
  await retryFilesystem(
    "reclaim confirmed dead local owner",
    path,
    async () => {
      const check = await optional(join(path, "owner.json"));
      if (!check) return;
      assert(
        check.token === owner.token,
        "Replacement owner retained during reclamation",
      );
      await fs.rm(path, { recursive: true });
    },
  );
  return true;
}
export async function claim(
  path,
  owner,
  timeout = 2000,
  { recoverDeadLocal = false } = {},
) {
  const until = Date.now() + timeout;
  const token = uuid();
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await fs.mkdir(path, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (recoverDeadLocal && (await recoverDeadClaim(path))) continue;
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
      record("owner", {
        ...owner,
        host,
        process_scope: processScope,
        pid: process.pid,
        token,
      }),
    );
  } catch (e) {
    try {
      const current = await optional(join(path, "owner.json"));
      if (!current || current.token === token)
        await fs.rm(path, { recursive: true, force: true });
    } catch (cleanup) {
      e.message += `; lock cleanup uncertain: ${cleanup.message}`;
    }
    throw filesystemError("initialize lock owner", path, e);
  }
  let released = false,
    attemptedRemoval = false;
  return async () => {
    if (released) return;
    await retryFilesystem("release owned lock", path, async () => {
      const current = await optional(join(path, "owner.json"));
      if (!current) {
        try {
          await fs.access(path);
        } catch (e) {
          if (e.code === "ENOENT") return;
          throw e;
        }
        throw Error(
          `Ownership release uncertain: ${path}; owner record missing, directory retained`,
        );
      }
      if (current.token !== token) {
        // A lost acknowledgement may follow successful removal and a new owner.
        // Our release is complete; never remove that replacement's directory.
        assert(
          attemptedRemoval,
          `Ownership changed before release: ${path}; retained`,
        );
        return;
      }
      attemptedRemoval = true;
      try {
        await fs.rm(path, { recursive: true });
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    });
    released = true;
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
