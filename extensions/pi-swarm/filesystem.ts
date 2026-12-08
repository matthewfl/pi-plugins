// @ts-nocheck
import * as native from "node:fs/promises";
import * as syncNative from "node:fs";
import { fileURLToPath } from "node:url";

export const transientFilesystemError = (e) =>
  [
    "ESTALE",
    "EINTR",
    "EAGAIN",
    "ETIMEDOUT",
    "EIO",
    "ENOTCONN",
    "EBUSY",
  ].includes(e?.code) || e?.errno === -116;
const displayPath = (p) => (p instanceof URL ? fileURLToPath(p) : String(p));
export function filesystemError(operation, path, cause, attempts = 1) {
  const error = new Error(
    `${operation} ${displayPath(path)} failed (${attempts} attempt${attempts === 1 ? "" : "s"}): ${cause?.message ?? cause}`,
    { cause },
  );
  for (const key of ["code", "errno", "syscall", "publicationUncertain"])
    if (cause?.[key] !== undefined) error[key] = cause[key];
  error.path = displayPath(path);
  error.operation = operation;
  error.attempts = attempts;
  return error;
}
export async function retryFilesystem(
  operation,
  path,
  task,
  {
    attempts = 4,
    delay = (ms) => new Promise((r) => setTimeout(r, ms)),
    baseDelay = 25,
    shouldRetry = transientFilesystemError,
  } = {},
) {
  for (let n = 1; ; n++) {
    try {
      return await task();
    } catch (e) {
      if (!shouldRetry(e) || n >= attempts)
        throw filesystemError(operation, path, e, n);
      await delay(baseDelay * 2 ** (n - 1));
    }
  }
}
const once = (operation, path, task) =>
  retryFilesystem(operation, path, task, { attempts: 1 });

// Avoid readFile's internal fstat: some FUSE implementations can read a file
// successfully yet fail fstat on the opened descriptor. Retry starts from byte 0
// with a NEW descriptor; no partial bytes escape a failed attempt.
async function readWhole(backend, path, options) {
  const encoding = typeof options === "string" ? options : options?.encoding;
  const signal = typeof options === "object" ? options?.signal : undefined;
  signal?.throwIfAborted();
  const handle = await backend.open(path, "r");
  const chunks = [];
  let primary;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(65536);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const value = Buffer.concat(chunks);
    return encoding ? value.toString(encoding) : value;
  } catch (e) {
    primary = e;
    throw e;
  } finally {
    try {
      await handle.close();
    } catch (e) {
      if (!primary) throw e;
    }
  }
}
function readWholeSync(backend, path, options) {
  const encoding = typeof options === "string" ? options : options?.encoding;
  const fd = backend.openSync(path, "r");
  const chunks = [];
  let primary;
  try {
    for (;;) {
      const buffer = Buffer.allocUnsafe(65536);
      const size = backend.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      chunks.push(buffer.subarray(0, size));
    }
    const value = Buffer.concat(chunks);
    return encoding ? value.toString(encoding) : value;
  } catch (e) {
    primary = e;
    throw e;
  } finally {
    try {
      backend.closeSync(fd);
    } catch (e) {
      if (!primary) throw e;
    }
  }
}
export function createFilesystem({
  backend = native,
  syncBackend = syncNative,
  ...policy
} = {}) {
  const io = { ...backend };
  io.readFile = (path, options) =>
    retryFilesystem(
      "readFile",
      path,
      () => readWhole(backend, path, options),
      policy,
    );
  for (const op of ["readdir", "access", "realpath", "stat", "lstat"])
    io[op] = (path, ...args) =>
      retryFilesystem(op, path, () => backend[op](path, ...args), policy);
  // Exclusive mutations are contextualized, not replayed: their outcome may
  // already be visible elsewhere. Only recursive parent creation is idempotent.
  io.mkdir = (path, options) =>
    options?.recursive
      ? retryFilesystem(
          "mkdir parents",
          path,
          () => backend.mkdir(path, options),
          policy,
        )
      : once("mkdir exclusive", path, () => backend.mkdir(path, options));
  for (const op of ["rename", "link", "unlink", "rm", "writeFile"])
    io[op] = (path, ...args) =>
      once(
        op === "rename" || op === "link"
          ? `${op} -> ${displayPath(args[0])}`
          : op,
        path,
        () => backend[op](path, ...args),
      );
  io.open = async (path, flags, ...args) => {
    const handle = await retryFilesystem(
      "open",
      path,
      () => backend.open(path, flags, ...args),
      flags === "r" ? policy : { attempts: 1 },
    );
    const methods = new Set([
      "writeFile",
      "sync",
      "close",
      "read",
      "write",
      "stat",
      "truncate",
    ]);
    return new Proxy(handle, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (!methods.has(key)) return value.bind(target);
        return (...params) =>
          once(`file.${String(key)}`, path, () => value.apply(target, params));
      },
    });
  };
  const safeSync = (op, path, task) => {
    const attempts = policy.attempts ?? 4;
    for (let n = 1; ; n++) {
      try {
        return task();
      } catch (e) {
        if (!transientFilesystemError(e) || n >= attempts)
          throw filesystemError(op, path, e, n);
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          (policy.baseDelay ?? 25) * 2 ** (n - 1),
        );
      }
    }
  };
  io.readFileSync = (path, options) =>
    safeSync("readFileSync", path, () =>
      readWholeSync(syncBackend, path, options),
    );
  io.realpathSync = (path) =>
    safeSync("realpathSync", path, () => syncBackend.realpathSync(path));
  return io;
}
export const fs = createFilesystem();
export const readFileSync = fs.readFileSync;
export const realpathSync = fs.realpathSync;
