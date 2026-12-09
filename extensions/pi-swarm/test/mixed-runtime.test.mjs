import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { fixture, child, launch, until } from "./helpers.mjs";
import { atomic, json, VERSION } from "../storage.ts";
import { supervise } from "../worker.mjs";
import { workerArgs } from "../runtime.ts";

test(
  "real legacy exact-pin and updated worker processes coexist and receive chat in the same retained namespace",
  { timeout: 20000 },
  async (t) => {
    const { root, base, agentDir } = await fixture(t);
    const bundle = join(base, "legacy-package");
    await fs.mkdir(bundle);
    for (const name of [
      "storage.ts",
      "filesystem.ts",
      "pi-runtime.ts",
      "messaging.ts",
      "config.ts",
      "core.ts",
      "sessions.ts",
      "runtime.ts",
      "dashboard.ts",
      "index.ts",
      "worker.mjs",
    ])
      await fs.copyFile(
        fileURLToPath(new URL("../" + name, import.meta.url)),
        join(bundle, name),
      );
    // Reproduce the previous admission contract in a frozen package. Keep the
    // theme fix so this test isolates mixed-build admission, not startup plugins.
    let core = await fs.readFile(join(bundle, "core.ts"), "utf8");
    core = core.replace(
      'n.protocol_version === 1 && typeof n.implementation_version === "string"',
      "n.protocol_version === 1 && n.implementation_version === VERSION",
    );
    assert(core.includes("n.implementation_version === VERSION"));
    await fs.writeFile(join(bundle, "core.ts"), core);
    let runtime = await fs.readFile(join(bundle, "runtime.ts"), "utf8");
    runtime = runtime.replace(
      'r.protocol_version === 1 && typeof r.implementation_version === "string"',
      "r.protocol_version === 1 && r.implementation_version === VERSION",
    );
    assert(runtime.includes("r.implementation_version === VERSION"));
    await fs.writeFile(join(bundle, "runtime.ts"), runtime);
    await fs.writeFile(join(bundle, "package.json"), '{"type":"module"}');
    const oldStorage = await import(pathToFileURL(join(bundle, "storage.ts")));
    const oldWorker = await import(pathToFileURL(join(bundle, "worker.mjs")));
    assert.notEqual(oldStorage.VERSION, VERSION);
    await atomic(root.path("namespace.json"), {
      ...(await root.pin()),
      implementation_version: oldStorage.VERSION,
    });
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of [
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "mixed build ready" },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ])
        res.write(
          `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", model: "fake", created: 1, ...chunk })}\n\n`,
        );
      res.end("data: [DONE]\n\n");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await atomic(join(agentDir, "models.json"), {
      providers: {
        "swarm-test": {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          api: "openai-completions",
          apiKey: "local",
          models: [{ id: "fake", contextWindow: 32768, maxTokens: 1024 }],
        },
      },
    });
    await atomic(join(agentDir, "settings.json"), {
      extensions: [fileURLToPath(new URL("../index.ts", import.meta.url))],
      defaultProvider: "swarm-test",
      defaultModel: "fake",
      cacheWarming: "off",
      retry: { enabled: false },
    });
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    });
    const oldPeer = await child(root),
      newPeer = await child(root);
    const oldLaunch = await launch(root, oldPeer),
      newLaunch = await launch(root, newPeer);
    const path = root.path("launches", oldLaunch, "request.json");
    await atomic(path, {
      ...(await json(path)),
      implementation_version: oldStorage.VERSION,
    });
    const jobs = [
      oldWorker.supervise(workerArgs(root.dir, oldPeer.actor, oldLaunch)),
      supervise(workerArgs(root.dir, newPeer.actor, newLaunch)),
    ];
    t.after(async () => {
      await root.stop().catch(() => {});
      await Promise.allSettled(jobs);
    });
    for (const peer of [oldPeer, newPeer])
      await until(
        async () =>
          (
            await fs.readFile(
              root.path("agents", peer.actor, "session.jsonl"),
              "utf8",
            )
          ).includes("mixed build ready"),
        10000,
      );
    const oldHandshake = await json(
      root.path("agents", oldPeer.actor, "runtime", "handshake.json"),
    );
    const newHandshake = await json(
      root.path("agents", newPeer.actor, "runtime", "handshake.json"),
    );
    assert.equal(oldHandshake.implementation_version, oldStorage.VERSION);
    assert.equal(newHandshake.implementation_version, VERSION);
    assert.notEqual(oldHandshake.pid, newHandshake.pid);
    const message = await root.send(
      { channel: "general", content: "continue mixed-release collaboration" },
      "mixed-runtime-chat",
    );
    for (const peer of [oldPeer, newPeer])
      await until(async () => {
        try {
          return !!(await json(
            root.path(
              "agents",
              peer.actor,
              "receipts",
              message.message_id + ".json",
            ),
          ));
        } catch {
          return false;
        }
      });
    assert.equal(
      (await root.pin()).implementation_version,
      oldStorage.VERSION,
      "creation provenance stays unchanged for legacy nodes",
    );
    await root.stop();
    await Promise.all(jobs);
    for (const peer of [oldPeer, newPeer])
      await assert.rejects(
        fs.access(root.path("agents", peer.actor, "runtime", "owner")),
        (e) => e.code === "ENOENT",
      );
  },
);
