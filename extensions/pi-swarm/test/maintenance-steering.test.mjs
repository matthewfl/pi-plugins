import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sdk } from "../sessions.ts";
import { atomic, json } from "../storage.ts";
import { Swarm } from "../core.ts";
import { child, until } from "./helpers.mjs";

test(
  "actual root receives active-turn steering while its scheduler query remains blocked",
  { timeout: 20000 },
  async (t) => {
    const base = await fs.mkdtemp("/tmp/pi-swarm-maintenance-steer-");
    const agentDir = join(base, "agent");
    await fs.mkdir(agentDir);
    const entered = join(base, "query-entered"),
      releaseQuery = join(base, "release-query");
    const adapter = join(base, "adapter.mjs");
    await fs.writeFile(
      adapter,
      `import fs from 'node:fs'; const op=process.argv[2];const args=process.argv.slice(3);const r=JSON.parse(fs.readFileSync(args[args.indexOf('--request')+1],'utf8'));if(op==='query'){fs.writeFileSync(${JSON.stringify(entered)},'started');while(!fs.existsSync(${JSON.stringify(releaseQuery)}))await new Promise(r=>setTimeout(r,20));console.log(JSON.stringify({launch_id:r.launch_id,state:'queued'}));}else console.log(JSON.stringify({launch_id:r.launch_id,handle:'isolated-job',state:'queued'}));`,
    );
    const requests = [];
    let releaseFirst;
    const firstGate = new Promise((r) => (releaseFirst = r));
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const x of req) body += x;
      requests.push(JSON.parse(body));
      const first = requests.length === 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta, finish_reason = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "root-steer", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      if (first) {
        send({ role: "assistant", content: "Busy root " });
        await firstGate;
        send({
          tool_calls: [
            {
              index: 0,
              id: "read-root",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ path: entered }),
              },
            },
          ],
        });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: "Root incorporated steering." });
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      releaseFirst();
      server.closeAllConnections();
      server.close();
    });
    await atomic(join(agentDir, "models.json"), {
      providers: {
        "swarm-test": {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          api: "openai-completions",
          apiKey: "isolated",
          models: [
            {
              id: "fake",
              reasoning: false,
              input: ["text"],
              contextWindow: 32768,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    });
    const settings = {
      defaultProvider: "swarm-test",
      defaultModel: "fake",
      cacheWarming: "off",
      retry: { enabled: false },
      swarm: {
        launchLocations: {
          cluster: {
            type: "script",
            submit: [process.execPath, adapter, "submit"],
            query: [process.execPath, adapter, "query"],
          },
        },
      },
    };
    await atomic(join(agentDir, "settings.json"), settings);
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    });
    const pi = await sdk(),
      settingsManager = pi.SettingsManager.create(base, agentDir);
    pi.initTheme(settingsManager.getTheme(), false);
    const manager = pi.SessionManager.create(base, join(base, "sessions"));
    manager.appendMessage({
      role: "user",
      content: "setup",
      timestamp: Date.now(),
    });
    const loader = new pi.DefaultResourceLoader({
      cwd: base,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [
        fileURLToPath(new URL("../index.ts", import.meta.url)),
      ],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await pi.createAgentSession({
      cwd: base,
      resourceLoader: loader,
      settingsManager,
      sessionManager: manager,
      thinkingLevel: "off",
    });
    const errors = [];
    await session.bindExtensions({
      mode: "json",
      onError: (e) => errors.push(e),
    });
    let run;
    t.after(async () => {
      releaseFirst();
      await fs.writeFile(releaseQuery, "release");
      await session.abort();
      await run?.catch(() => {});
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      session.dispose();
      await fs.rm(base, { recursive: true, force: true });
    });
    const namespace = join(base, "namespace");
    await session.prompt(`/swarm init ${namespace}`);
    const n = await json(join(namespace, "namespace.json")),
      root = new Swarm(namespace, n.root_agent_id);
    const b = await child(root, { launch_location: "cluster" });
    await until(
      () =>
        fs.access(entered).then(
          () => true,
          () => false,
        ),
      10000,
    );
    run = session.prompt(
      "Work through one tool boundary while scheduler maintenance is pending.",
    );
    run.catch(() => {});
    await until(() => requests.length === 1);
    const dm = await b.send({
      dm_recipient: root.actor,
      content: "ROOT_STEER_WITH_QUERY_BLOCKED",
    });
    await new Promise((r) => setTimeout(r, 1400));
    assert.equal(requests.length, 1);
    releaseFirst();
    await until(() => requests.length >= 2);
    assert(
      JSON.stringify(requests[1]).includes("ROOT_STEER_WITH_QUERY_BLOCKED"),
    );
    await assert.rejects(fs.access(releaseQuery), { code: "ENOENT" });
    await run;
    await until(async () => !!(await root.receiptFor(dm.message_id)));
    assert.equal(
      manager
        .getEntries()
        .filter(
          (e) =>
            e.customType === "pi-swarm-chat" &&
            e.details?.message_id === dm.message_id,
        ).length,
      1,
    );
    assert.deepEqual(errors, []);
  },
);
