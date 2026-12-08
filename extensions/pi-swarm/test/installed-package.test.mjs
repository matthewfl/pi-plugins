import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fixture, child, launch, until } from "./helpers.mjs";
import { sdk } from "../sessions.ts";
import { VERSION, atomic, json } from "../storage.ts";
import { workerArgs } from "../runtime.ts";

test(
  "actual npm-installed node_modules package loads Pi resources and runs normal Node worker/chat/stop without TS stripping",
  { timeout: 30000 },
  async (t) => {
    const { base, root, agentDir } = await fixture(t);
    const source = fileURLToPath(new URL("../", import.meta.url));
    const packed = JSON.parse(
      execFileSync(
        "npm",
        ["pack", "--ignore-scripts", "--pack-destination", base, "--json"],
        { cwd: source, encoding: "utf8" },
      ),
    );
    const pkgInfo = Array.isArray(packed)
      ? packed[0]
      : Object.values(packed)[0];
    const app = join(base, "app");
    await fs.mkdir(app);
    await fs.writeFile(
      join(app, "package.json"),
      '{"private":true,"type":"module"}',
    );
    execFileSync(
      "npm",
      [
        "install",
        "--offline",
        "--ignore-scripts",
        "--legacy-peer-deps",
        "--no-audit",
        "--no-fund",
        "--cache",
        join(base, "npm-cache"),
        join(base, pkgInfo.filename),
      ],
      { cwd: app, stdio: "pipe" },
    );
    const dir = join(app, "node_modules", "@matthewfl", "pi-swarm");
    const pkg = JSON.parse(
      await fs.readFile(join(dir, "package.json"), "utf8"),
    );
    assert.equal(pkg.bin["pi-swarm-node"], "dist/worker.mjs");
    const bin = join(app, "node_modules", ".bin", "pi-swarm-node");
    const invoked = spawnSync(bin, [], {
      cwd: app,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(invoked.status, 1);
    assert(invoked.stderr.includes("All four swarm-node flags required"));
    assert(
      !invoked.stderr.includes("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"),
    );
    for (const name of (await fs.readdir(join(dir, "dist"))).filter((n) =>
      /\.(?:js|mjs)$/.test(n),
    ))
      assert(
        !/from\s+["'][^"']+\.ts["']/.test(
          await fs.readFile(join(dir, "dist", name), "utf8"),
        ),
        name + " must have only JS imports",
      );
    const installed = await import(
      pathToFileURL(join(dir, "dist", "worker.mjs"))
    );
    const installedStorage = await import(
      pathToFileURL(join(dir, "dist", "storage.js"))
    );
    assert.equal(
      installedStorage.VERSION,
      VERSION,
      "source and emitted worker share one logical source-build identity",
    );
    const pi = await sdk();
    const loader = new pi.DefaultResourceLoader({
      cwd: app,
      agentDir,
      settingsManager: pi.SettingsManager.inMemory({}),
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      additionalExtensionPaths: pkg.pi.extensions.map((p) => resolve(dir, p)),
      additionalSkillPaths: pkg.pi.skills.map((p) => resolve(dir, p)),
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    assert(
      loader
        .getExtensions()
        .extensions.some((e) => e.tools.has("fork_subagent")),
    );
    assert.deepEqual(
      loader
        .getSkills()
        .skills.map((s) => s.name)
        .sort(),
      ["swarm-agent", "swarm-management"],
    );
    let requests = 0;
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
      }
      requests++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of [
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "INSTALLED_WORKER_READY" },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ])
        res.write(
          `data: ${JSON.stringify({ id: "installed", object: "chat.completion.chunk", created: 1, model: "fake", ...chunk })}\n\n`,
        );
      res.end("data: [DONE]\n\n");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const oldDir = process.env.PI_CODING_AGENT_DIR,
      oldOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = "1";
    let task;
    try {
      await atomic(join(agentDir, "models.json"), {
        providers: {
          "installed-test": {
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            api: "openai-completions",
            apiKey: "local",
            models: [{ id: "fake", contextWindow: 32768, maxTokens: 1024 }],
          },
        },
      });
      await atomic(join(agentDir, "settings.json"), {
        defaultProvider: "installed-test",
        defaultModel: "fake",
        cacheWarming: "off",
        retry: { enabled: false },
      });
      const peer = await child(root, { context: "clean" }),
        attempt = await launch(root, peer);
      task = installed.supervise(workerArgs(root.dir, peer.actor, attempt));
      const session = root.path("agents", peer.actor, "session.jsonl");
      await until(
        async () =>
          (await fs.readFile(session, "utf8")).includes(
            "INSTALLED_WORKER_READY",
          ),
        10000,
      );
      const dm = await root.send(
        { dm_recipient: peer.actor, content: "installed mailbox roundtrip" },
        "installed-dm",
      );
      await until(async () => {
        try {
          return !!(await json(
            root.path(
              "agents",
              peer.actor,
              "receipts",
              dm.message_id + ".json",
            ),
          ));
        } catch {
          return false;
        }
      }, 10000);
      await until(() => requests >= 2);
      await root.stop();
      await task;
      assert.equal(
        (await json(root.path("launches", attempt, "outcome.json"))).state,
        "exited",
      );
      await assert.rejects(
        fs.access(root.path("agents", peer.actor, "runtime", "owner")),
        (e) => e.code === "ENOENT",
      );
    } finally {
      await root.stop().catch(() => {});
      await task?.catch(() => {});
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      if (oldOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = oldOffline;
    }
  },
);
