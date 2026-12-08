import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { sdk } from "../sessions.ts";
import { atomic, json } from "../storage.ts";
import { Swarm } from "../core.ts";

test(
  "real SDK model-issued parallel forks capture finalized sibling tool results at turn_end; clean child contains none of parent state",
  { timeout: 15000 },
  async (t) => {
    const pi = await sdk(),
      base = await fs.mkdtemp("/tmp/pi-swarm-fork-"),
      agentDir = join(base, "agent"),
      dir = join(base, "namespace");
    await fs.mkdir(agentDir);
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    });
    let requests = 0;
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
      }
      requests++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const first = requests === 1;
      const calls = [
        {
          id: "fork-inherit",
          type: "function",
          function: {
            name: "fork_subagent",
            arguments: JSON.stringify({
              instructions_for_new_agent: "inherited assignment",
              name: "inherited",
            }),
          },
        },
        {
          id: "fork-clean",
          type: "function",
          function: {
            name: "fork_subagent",
            arguments: JSON.stringify({
              instructions_for_new_agent: "fresh assignment",
              name: "fresh",
              context: "clean",
            }),
          },
        },
        {
          id: "status-sibling",
          type: "function",
          function: {
            name: "set_agent_status",
            arguments: JSON.stringify({ status: "sibling finalized" }),
          },
        },
      ];
      const chunks = first
        ? [
            {
              delta: {
                role: "assistant",
                tool_calls: calls.map((c, index) => ({ index, ...c })),
              },
              finish_reason: null,
            },
            { delta: {}, finish_reason: "tool_calls" },
          ]
        : [
            {
              delta: { role: "assistant", content: "root done" },
              finish_reason: null,
            },
            { delta: {}, finish_reason: "stop" },
          ];
      for (const c of chunks)
        res.write(
          `data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, ...c }] })}\n\n`,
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
          apiKey: "local-dummy",
          models: [{ id: "fake", contextWindow: 32768, maxTokens: 1024 }],
        },
      },
    });
    await atomic(join(agentDir, "settings.json"), {
      defaultProvider: "swarm-test",
      defaultModel: "fake",
      cacheWarming: "off",
      retry: { enabled: false },
    });
    const settings = pi.SettingsManager.create(base, agentDir),
      manager = pi.SessionManager.create(base, join(base, "sessions"));
    manager.appendMessage({
      role: "user",
      content: "PARENT_SECRET",
      timestamp: Date.now(),
    });
    manager.appendCustomEntry("foreign-plugin", { value: "PLUGIN_SECRET" });
    const loader = new pi.DefaultResourceLoader({
      cwd: base,
      agentDir,
      settingsManager: settings,
      additionalExtensionPaths: [
        fileURLToPath(new URL("../index.ts", import.meta.url)),
      ],
      extensionFactories: [
        (pi) =>
          pi.on("turn_end", (event) =>
            event.toolResults.length
              ? {
                  entries: [
                    ...event.entries,
                    {
                      type: "custom",
                      customType: "foreign-boundary-plugin",
                      data: { value: "BOUNDARY_PLUGIN_SECRET" },
                    },
                  ],
                }
              : undefined,
          ),
      ],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await pi.createAgentSession({
      cwd: base,
      resourceLoader: loader,
      settingsManager: settings,
      sessionManager: manager,
    });
    const errors = [];
    await session.bindExtensions({
      mode: "json",
      onError: (e) => errors.push(e),
    });
    let root;
    try {
      await session.prompt(`/swarm init ${dir}`);
      const pin = await json(join(dir, "namespace.json"));
      root = new Swarm(dir, pin.root_agent_id);
      // Dry-run placement prevents this test from launching any model subprocesses.
      const adapter = fileURLToPath(
        new URL(
          "../skills/swarm-management/examples/forwarding-adapter.mjs",
          import.meta.url,
        ),
      );
      await atomic(join(dir, "settings.json"), {
        swarm: {
          defaultLaunchLocation: "dry",
          launchLocations: {
            dry: { type: "script", submit: [process.execPath, adapter] },
          },
        },
      });
      // File edits become effective for this root's model-issued forks without
      // an explicit config/reload command.
      await session.prompt("Create both review agents now.");
      const s = await root.state(),
        children = Object.values(s.agents).filter((a) => a.agent_id !== s.root);
      assert.equal(children.length, 2);
      assert(
        children.every((a) => a.launch_location === "dry"),
        "root forks automatically consume current namespace settings",
      );
      assert.equal(s.agents[s.root].status_text, "sibling finalized");
      const inherit = children.find((a) => a.name === "inherited"),
        clean = children.find((a) => a.name === "fresh");
      const inherited = await fs.readFile(
          join(dir, inherit.session_ref),
          "utf8",
        ),
        fresh = await fs.readFile(join(dir, clean.session_ref), "utf8");
      assert(inherited.includes("PARENT_SECRET"));
      assert(inherited.includes("PLUGIN_SECRET"));
      assert(inherited.includes("BOUNDARY_PLUGIN_SECRET"));
      const entries = inherited.trim().split("\n").map(JSON.parse);
      assert.equal(
        entries.find((e) => e.message?.toolCallId === "fork-inherit").message
          .details.agent_id,
        inherit.agent_id,
      );
      for (const call of ["fork-inherit", "fork-clean", "status-sibling"])
        assert(
          entries.some(
            (e) =>
              e.message?.role === "toolResult" && e.message.toolCallId === call,
          ),
          `missing finalized ${call}`,
        );
      assert(!fresh.includes("PARENT_SECRET"));
      assert(!fresh.includes("PLUGIN_SECRET"));
      assert(!fresh.includes("BOUNDARY_PLUGIN_SECRET"));
      assert(!fresh.includes("toolResult"));
      assert.equal(inherit.context_mode, "inherit");
      assert.equal(clean.context_mode, "clean");
      assert.equal(manager.getSessionId(), pin.root_session_id);
      assert.deepEqual(errors, []);
    } finally {
      if (root) await root.stop();
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      session.dispose();
    }
  },
);
