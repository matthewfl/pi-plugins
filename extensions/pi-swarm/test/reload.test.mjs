import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { RpcProcess, piExecutable } from "./e2e/rpc-process.mjs";
import { scriptedModel, SEED } from "./e2e/scripted-model.mjs";
const read = async (path) => JSON.parse(await fs.readFile(path, "utf8"));

test(
  "actual Pi reload refreshes the whole runtime module graph and safely rebinds a recreated root-only namespace",
  { timeout: 20000 },
  async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "pi-swarm-reload-")),
      bundle = join(base, "plugin"),
      agentDir = join(base, "agent"),
      logs = join(base, "logs"),
      namespace = join(base, "namespace");
    await Promise.all(
      [bundle, agentDir, logs].map((path) =>
        fs.mkdir(path, { recursive: true }),
      ),
    );
    for (const name of [
      "index.ts",
      "storage.ts",
      "config.ts",
      "core.ts",
      "sessions.ts",
      "runtime.ts",
      "dashboard.ts",
      "worker.mjs",
    ])
      await fs.copyFile(
        fileURLToPath(new URL("../" + name, import.meta.url)),
        join(bundle, name),
      );
    await fs.writeFile(
      join(bundle, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    const model = await scriptedModel(logs);
    await fs.writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "swarm-e2e": {
            baseUrl: model.baseUrl,
            api: "openai-completions",
            apiKey: "dummy-local",
            models: [{ id: "fake", contextWindow: 131072, maxTokens: 4096 }],
          },
        },
      }),
    );
    await fs.writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "swarm-e2e",
        defaultModel: "fake",
        cacheWarming: "off",
        retry: { enabled: false },
        compaction: { enabled: false },
      }),
    );
    const reload = join(base, "reload.ts");
    await fs.writeFile(
      reload,
      'export default (pi)=>pi.registerCommand("ui-reload-test",{handler:async(_args,ctx)=>{await ctx.reload();}});\n',
    );
    let allowMismatch = false,
      success = false;
    const client = new RpcProcess({
      executable: piExecutable(),
      args: [
        "--agent-dir",
        agentDir,
        "--session-dir",
        join(base, "sessions"),
        "--no-extensions",
        "-e",
        join(bundle, "index.ts"),
        "-e",
        reload,
        "--offline",
        "--no-context-files",
        "--no-mcp",
      ],
      cwd: base,
      env: {
        PATH: process.env.PATH,
        HOME: base,
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: agentDir,
      },
      logs,
      name: "reload",
      expectedError: (r) =>
        allowMismatch &&
        r.type === "extension_error" &&
        r.event === "session_start" &&
        r.extensionPath === join(bundle, "index.ts") &&
        r.error.includes("protocol/release mismatch"),
    });
    try {
      const initial = (await client.request("get_state")).data;
      await client.prompt(SEED);
      await client.prompt("/swarm init " + namespace);
      const old = await read(join(namespace, "namespace.json"));
      assert.equal(old.root_session_id, initial.sessionId);
      await fs.appendFile(
        join(bundle, "dashboard.ts"),
        "\n// Simulated presentation edit for the reload regression.\n",
      );
      allowMismatch = true;
      await client.prompt("/ui-reload-test");
      allowMismatch = false;
      assert.equal(
        client.expectedErrors.length,
        1,
        "fresh source-build pin must reject the old namespace after reload",
      );
      const owner = join(
        namespace,
        "agents",
        old.root_agent_id,
        "runtime",
        "owner",
      );
      await assert.rejects(fs.access(owner), (e) => e.code === "ENOENT");
      assert.equal(
        (await read(join(namespace, "namespace.json"))).implementation_version,
        old.implementation_version,
        "reload must not rewrite namespace pins",
      );
      const head = (
          await fs.readFile(join(namespace, "metadata", "HEAD"), "utf8")
        ).trim(),
        state = await read(
          join(namespace, "metadata", "revisions", head + ".json"),
        );
      assert.equal(Object.keys(state.agents).length, 1);
      assert.equal(state.agents[state.root].launch_id, null);
      await fs.access(initial.sessionFile);
      await fs.rm(namespace, { recursive: true });
      await client.prompt("/swarm init " + namespace);
      const current = await read(join(namespace, "namespace.json"));
      assert.notEqual(
        current.implementation_version,
        old.implementation_version,
        "module source hash must actually reload",
      );
      assert.notEqual(current.root_agent_id, old.root_agent_id);
      assert.equal(current.root_session_id, old.root_session_id);
      const handshake = await read(
        join(
          namespace,
          "agents",
          current.root_agent_id,
          "runtime",
          "handshake.json",
        ),
      );
      assert.equal(
        handshake.implementation_version,
        current.implementation_version,
        "Swarm, storage and extension must use one fresh module graph",
      );
      assert.equal(
        (await client.request("get_state")).data.sessionFile,
        initial.sessionFile,
      );
      assert.equal((await client.close()).code, 0);
      await assert.rejects(
        fs.access(
          join(namespace, "agents", current.root_agent_id, "runtime", "owner"),
        ),
        (e) => e.code === "ENOENT",
      );
      model.assertHealthy();
      success = true;
    } finally {
      if (!client.exited) {
        try {
          await client.close();
        } catch {
          client.kill("SIGKILL");
        }
      }
      await client.exit;
      await model.close();
      if (success) await fs.rm(base, { recursive: true, force: true });
      else t.diagnostic("Reload regression artifacts: " + base);
    }
  },
);
