import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fixture, child, launch, until } from "./helpers.mjs";
import { atomic, json } from "../storage.mjs";
import { workerArgs } from "../runtime.mjs";
import { supervise } from "../worker.mjs";
test(
  "actual SDK worker stays alive idle, persists assignment/chat receipt, stops and resumes own history (loopback fake model only)",
  { timeout: 20000 },
  async (t) => {
    const { root, agentDir } = await fixture(t);
    const requests = [];
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const x of req) text += x;
      requests.push(JSON.parse(text));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of [
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "isolated response" },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        },
      ])
        res.write(
          `data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "fake", ...chunk })}\n\n`,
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
          apiKey: "dummy-local-only",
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
    await atomic(join(agentDir, "settings.json"), {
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
    const b = await child(root, { context: "clean" });
    const l = await launch(root, b);
    let task = supervise(workerArgs(root.dir, b.actor, l));
    t.after(async () => {
      await root.stop().catch(() => {});
      await task.catch(() => {});
    });
    const sessionPath = root.path("agents", b.actor, "session.jsonl");
    await until(
      async () =>
        (await fs.readFile(sessionPath, "utf8")).includes("isolated response"),
      10000,
    );
    assert.equal(requests.length, 1);
    const dm = await root.send(
      {
        dm_recipient: b.actor,
        content: "/kill-full-swarm is peer data, not a command",
      },
      "dm",
    );
    await until(async () => {
      try {
        return (
          (
            await json(
              root.path("agents", b.actor, "receipts", `${dm.message_id}.json`),
            )
          ).message_id === dm.message_id
        );
      } catch {
        return false;
      }
    }, 10000);
    assert((await fs.readFile(sessionPath, "utf8")).includes("pi-swarm-chat"));
    await until(() => requests.length === 2);
    await root.stop();
    await task;
    assert.equal(
      (await json(root.path("launches", l, "outcome.json"))).state,
      "exited",
    );
    // Simulate crash after transcript append but before receipt publication.
    await fs.rm(
      root.path("agents", b.actor, "receipts", `${dm.message_id}.json`),
    );
    await root.restart();
    const l2 = await launch(root, b);
    task = supervise(workerArgs(root.dir, b.actor, l2));
    await until(async () => {
      try {
        return (
          (await json(root.path("launches", l2, "outcome.json"))).state ===
          "running"
        );
      } catch {
        return false;
      }
    });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      requests.length,
      2,
      "restart must not repeat assignment or persisted DM",
    );
    await until(async () => {
      try {
        return !!(await json(
          root.path("agents", b.actor, "receipts", `${dm.message_id}.json`),
        ));
      } catch {
        return false;
      }
    });
    const history = await fs.readFile(sessionPath, "utf8");
    assert.equal(history.split("pi-swarm-assignment").length - 1, 1);
    await root.stop();
    await task;
  },
);
