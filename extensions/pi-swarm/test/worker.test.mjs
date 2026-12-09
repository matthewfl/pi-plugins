import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fixture, child, launch, until } from "./helpers.mjs";
import { atomic, json } from "../storage.ts";
import { workerArgs } from "../runtime.ts";
import { supervise } from "../worker.mjs";
import { sdk } from "../sessions.ts";
import { postNotice } from "../messaging.ts";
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
    // A normal installed plugin may initialize a renderer even in headless
    // mode. Exercise the public theme API during session_start like token-speed.
    await fs.mkdir(join(agentDir, "extensions"), { recursive: true });
    await fs.writeFile(
      join(agentDir, "extensions", "theme-user.ts"),
      `
      import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
      export default (pi) => pi.on("session_start", () => {
        const theme = getMarkdownTheme();
        if (typeof theme.heading !== "function") throw Error("theme missing");
        pi.appendEntry("theme-plugin-ready", { ready: true });
      });
    `,
    );
    if (process.env.PI_SWARM_TEST_PLUGIN)
      await fs.symlink(
        process.env.PI_SWARM_TEST_PLUGIN,
        join(agentDir, "extensions", "installed-plugin.ts"),
      );
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    });
    await root.send({
      channel: "general",
      content: "EARLY_GENERAL_CONTEXT_42",
    });
    const b = await child(root, { context: "clean" });
    // Inherited histories may contain another agent's assignment. Bootstrap
    // must key its one-time task delivery by this agent, not customType alone.
    const copied = (await sdk()).SessionManager.open(
      root.path("agents", b.actor, "session.jsonl"),
    );
    copied.appendCustomMessageEntry(
      "pi-swarm-assignment",
      "Earlier parent assignment",
      true,
      { agent_id: root.actor },
    );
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
    assert(JSON.stringify(requests[0]).includes("EARLY_GENERAL_CONTEXT_42"));
    const eventId = await postNotice(b, {
      key: "isolated-launch-failure",
      content: "LAUNCH_FAILURE_NOTICE_42: worker failed before admission",
      details: { phase: "launch" },
    });
    await until(async () => {
      try {
        return !!(await json(
          root.path("agents", b.actor, "event-receipts", `${eventId}.json`),
        ));
      } catch {
        return false;
      }
    });
    await until(() => requests.length === 2);
    assert(JSON.stringify(requests[1]).includes("LAUNCH_FAILURE_NOTICE_42"));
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
    await until(() => requests.length === 3);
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
      3,
      "restart must not repeat assignment, persisted notice or DM",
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
    const persisted = history
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.equal(
      persisted.filter(
        (e) =>
          e.customType === "pi-swarm-assignment" &&
          e.details?.agent_id === b.actor,
      ).length,
      1,
    );
    assert.equal(
      persisted.filter(
        (e) =>
          e.type === "custom_message" &&
          e.customType === "pi-swarm-notice" &&
          e.details?.event_id === eventId,
      ).length,
      1,
    );
    assert.equal(history.split("pi-swarm-resumed").length - 1, 1);
    assert.equal(history.split("theme-plugin-ready").length - 1, 2);
    assert(history.includes("do not repeat completed assignments"));
    await root.stop();
    await task;
  },
);
