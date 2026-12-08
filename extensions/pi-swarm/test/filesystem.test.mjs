import test from "node:test";
import assert from "node:assert/strict";
import * as native from "node:fs/promises";
import * as syncNative from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFilesystem, fs } from "../filesystem.ts";
import { atomic, claim, json, record } from "../storage.ts";
const stale = () =>
  Object.assign(new Error("Unknown system error -116, fstat"), {
    code: "UNKNOWN",
    errno: -116,
    syscall: "fstat",
  });
const temp = async (t) => {
  const d = await native.mkdtemp(join(tmpdir(), "pi-swarm-fs-"));
  t.after(() => native.rm(d, { recursive: true, force: true }));
  return d;
};
const proxy = (handle, overrides) =>
  new Proxy(handle, {
    get(target, key) {
      if (key in overrides) return overrides[key];
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

test("stat-independent file reads reopen after ESTALE and discard partially read bytes", async (t) => {
  const dir = await temp(t),
    path = join(dir, "history.jsonl");
  const data = "🐝abcdef".repeat(18000);
  await native.writeFile(path, data);
  let opens = 0,
    closes = 0,
    statCalls = 0;
  const io = createFilesystem({
    attempts: 3,
    delay: async () => {},
    backend: {
      ...native,
      readFile() {
        throw Error("native readFile/fstat must not be used");
      },
      async open(...args) {
        const h = await native.open(...args),
          attempt = ++opens;
        let reads = 0;
        return proxy(h, {
          async stat() {
            statCalls++;
            throw stale();
          },
          async read(...a) {
            if (attempt === 1 && ++reads === 2) throw stale();
            return h.read(...a);
          },
          async close() {
            closes++;
            return h.close();
          },
        });
      },
    },
  });
  assert.equal(await io.readFile(path, "utf8"), data);
  assert.equal(opens, 2);
  assert.equal(closes, 2);
  assert.equal(statCalls, 0);
});

test("sync package/session reads avoid fstat too, and safe directory errors are bounded/path-aware", async (t) => {
  const dir = await temp(t),
    path = join(dir, "settings.json");
  await native.writeFile(path, '{"ready":true}');
  let syncOpens = 0;
  const io = createFilesystem({
    attempts: 3,
    baseDelay: 0,
    delay: async () => {},
    syncBackend: {
      ...syncNative,
      openSync(...args) {
        if (++syncOpens === 1) throw stale();
        return syncNative.openSync(...args);
      },
      readFileSync() {
        throw Error("native readFileSync must not run");
      },
      fstatSync() {
        throw stale();
      },
    },
  });
  assert.equal(io.readFileSync(path, "utf8"), '{"ready":true}');
  assert.equal(syncOpens, 2);
  let readOpens = 0;
  const unreadable = createFilesystem({
    attempts: 3,
    delay: async () => {},
    backend: {
      ...native,
      async open() {
        readOpens++;
        throw stale();
      },
    },
  });
  await assert.rejects(
    unreadable.readFile(path, "utf8"),
    (e) =>
      e.errno === -116 &&
      e.operation === "readFile" &&
      e.path === path &&
      e.attempts === 3,
  );
  assert.equal(readOpens, 3);
  let calls = 0;
  const bad = createFilesystem({
    attempts: 3,
    delay: async () => {},
    backend: {
      ...native,
      async readdir() {
        calls++;
        throw stale();
      },
    },
  });
  await assert.rejects(
    bad.readdir(dir),
    (e) =>
      e.errno === -116 &&
      e.path === dir &&
      e.operation === "readdir" &&
      e.attempts === 3 &&
      e.message.includes(dir),
  );
  assert.equal(calls, 3);
  let invalid = 0;
  const denied = createFilesystem({
    backend: {
      ...native,
      async access() {
        invalid++;
        throw Object.assign(Error("denied"), { code: "EACCES" });
      },
    },
  });
  await assert.rejects(
    denied.access(path),
    (e) => e.code === "EACCES" && e.path === path,
  );
  assert.equal(invalid, 1);
  for (const code of ["EIO", "ENOTCONN", "EBUSY"]) {
    let observations = 0;
    const recovering = createFilesystem({
      delay: async () => {},
      backend: {
        ...native,
        async access(...args) {
          if (++observations === 1) throw Object.assign(Error(code), { code });
          return native.access(...args);
        },
      },
    });
    await recovering.access(path);
    assert.equal(observations, 2, code);
  }
});

test("private staging retries preserve canonical bytes; publication is performed once", async (t) => {
  const dir = await temp(t),
    path = join(dir, "message.json");
  let staging = 0,
    publishes = 0;
  const io = {
    ...fs,
    async open(p, flags, ...rest) {
      const h = await fs.open(p, flags, ...rest);
      if (flags !== "wx") return h;
      const first = ++staging === 1;
      return proxy(h, {
        async writeFile(data) {
          if (first) {
            await h.writeFile(String(data).slice(0, 3));
            throw stale();
          }
          return h.writeFile(data);
        },
      });
    },
    async rename(...a) {
      publishes++;
      return fs.rename(...a);
    },
  };
  await atomic(path, { message_id: "stable", content: "complete" }, { io });
  assert.deepEqual(await json(path), {
    message_id: "stable",
    content: "complete",
  });
  assert.equal(staging, 2);
  assert.equal(publishes, 1);
  assert(!(await native.readdir(dir)).some((p) => p.endsWith(".tmp")));
});

test("exclusive staging collision never removes somebody else's file", async (t) => {
  const dir = await temp(t),
    path = join(dir, "record.json");
  let occupied;
  await assert.rejects(
    atomic(
      path,
      { ok: true },
      {
        io: {
          ...fs,
          async open(p, flags, ...args) {
            if (flags !== "wx") return fs.open(p, flags, ...args);
            occupied = p;
            await native.writeFile(p, "foreign staging data");
            throw Object.assign(Error("occupied"), { code: "EEXIST" });
          },
        },
      },
    ),
    (e) => e.code === "EEXIST",
  );
  assert.equal(await native.readFile(occupied, "utf8"), "foreign staging data");
  await assert.rejects(native.access(path), (e) => e.code === "ENOENT");
});

for (const exclusive of [false, true])
  test(`lost ${exclusive ? "link" : "rename"} acknowledgement reconciles exact bytes without replay`, async (t) => {
    const dir = await temp(t),
      path = join(dir, "record.json");
    let calls = 0;
    const op = exclusive ? "link" : "rename";
    const io = {
      ...fs,
      [op]: async (...a) => {
        calls++;
        await fs[op](...a);
        throw stale();
      },
    };
    await atomic(path, { accepted: true }, { exclusive, io });
    assert.equal(calls, 1);
    assert.deepEqual(await json(path), { accepted: true });
  });

test("unreconciled publication never clobbers a newer file and remains explicitly uncertain", async (t) => {
  const dir = await temp(t),
    path = join(dir, "HEAD");
  await native.writeFile(path, "newer\n");
  let renames = 0;
  await assert.rejects(
    atomic(path, "older\n", {
      raw: true,
      io: {
        ...fs,
        async rename() {
          renames++;
          throw stale();
        },
      },
    }),
    (e) =>
      e.publicationUncertain &&
      e.path === path &&
      e.message.includes("publish"),
  );
  assert.equal(renames, 1);
  assert.equal(await native.readFile(path, "utf8"), "newer\n");
});

test("directory fsync retries reopen the directory, while unsupported durability is visible", async (t) => {
  const dir = await temp(t),
    path = join(dir, "state.json");
  let opens = 0,
    renames = 0;
  const io = {
    ...fs,
    async open(p, flags, ...a) {
      const h = await fs.open(p, flags, ...a);
      if (p !== dir || flags !== "r") return h;
      const first = ++opens === 1;
      return proxy(h, {
        async sync() {
          if (first) throw stale();
          return h.sync();
        },
      });
    },
    async rename(...a) {
      renames++;
      return fs.rename(...a);
    },
  };
  await atomic(path, { ok: true }, { io });
  assert.equal(opens, 2);
  assert.equal(renames, 1);
  await assert.rejects(
    atomic(
      path,
      { ok: "visible but uncertain" },
      {
        io: {
          ...fs,
          async open(p, f, ...a) {
            const h = await fs.open(p, f, ...a);
            if (p !== dir || f !== "r") return h;
            return proxy(h, {
              async sync() {
                throw Object.assign(Error("unsupported"), { code: "EINVAL" });
              },
            });
          },
        },
      },
    ),
    (e) =>
      e.publicationUncertain &&
      e.path === path &&
      e.message.includes("durability"),
  );
});

test("exclusive mkdir uncertainty is not retried or stolen", async (t) => {
  const dir = await temp(t),
    path = join(dir, "lock");
  const original = fs.mkdir;
  let attempts = 0;
  fs.mkdir = async (p, o) => {
    const value = await original(p, o);
    if (p === path) {
      attempts++;
      throw stale();
    }
    return value;
  };
  try {
    await assert.rejects(claim(path, {}), (e) => e.errno === -116);
    assert.equal(attempts, 1);
    await native.access(path);
  } finally {
    fs.mkdir = original;
  }
});

test("owned-lock release recovers transient deletion but preserves any replacement owner", async (t) => {
  const dir = await temp(t),
    path = join(dir, "lock");
  let release = await claim(path, {});
  const original = fs.rm;
  let attempts = 0;
  fs.rm = async (p, o) => {
    if (p === path && ++attempts === 1) throw stale();
    return original(p, o);
  };
  try {
    await release();
    await release();
    assert.equal(attempts, 2);
    await assert.rejects(native.access(path), (e) => e.code === "ENOENT");
  } finally {
    fs.rm = original;
  }
  release = await claim(path, {});
  attempts = 0;
  fs.rm = async (p, o) => {
    if (p === path && ++attempts === 1) {
      await original(p, o);
      await native.mkdir(path);
      await atomic(
        join(path, "owner.json"),
        record("owner", { token: "replacement" }),
      );
      throw stale();
    }
    return original(p, o);
  };
  try {
    await release();
    assert.equal(attempts, 1);
    assert.equal((await json(join(path, "owner.json"))).token, "replacement");
  } finally {
    fs.rm = original;
  }
});
