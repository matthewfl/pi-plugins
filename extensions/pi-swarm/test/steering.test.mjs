import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fixture, child, launch, until } from "./helpers.mjs";
import { atomic, claim, json } from "../storage.ts";
import { workerArgs } from "../runtime.ts";
import { supervise } from "../worker.mjs";

test(
  "actual Pi worker steers peer chat before its next tool-loop model request and stops despite held metadata lock",
  { timeout: 20000 },
  async (t) => {
    const { root, agentDir, base } = await fixture(t);
    const requests = [];
    let releaseFirst;
    const gate = new Promise((resolve) => (releaseFirst = resolve));
    const input = join(base, "tool-input.txt");
    await fs.writeFile(input, "tool boundary evidence");
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const x of req) body += x;
      requests.push(JSON.parse(body));
      const first = requests.length === 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta, finish_reason = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "steer", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      if (first) {
        send({
          role: "assistant",
          content: "Working before the peer message. ",
        });
        await gate;
        send({
          tool_calls: [
            {
              index: 0,
              id: "read-boundary",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ path: input }),
              },
            },
          ],
        });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: "Finished after steering." });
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
          apiKey: "local-only",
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
    const b = await child(root, { context: "clean" }),
      l = await launch(root, b);
    const task = supervise(workerArgs(root.dir, b.actor, l));
    // Attach rejection handling immediately, even if an assertion fails early.
    task.catch(() => {});
    let release;
    t.after(async () => {
      releaseFirst();
      await root.stop().catch(() => {});
      await task.catch(() => {});
      await release?.();
    });
    await until(() => requests.length === 1, 10000);
    release = await claim(root.path("metadata", "lock"), {});
    const dm = await root.send({
      dm_recipient: b.actor,
      content: "STEER_DURING_ACTIVE_STREAM",
    });
    await b.status("status while lifecycle writer blocked");
    // First response is still streaming: idle-only delivery cannot pass this test.
    await new Promise((r) => setTimeout(r, 1400));
    assert.equal(requests.length, 1);
    releaseFirst();
    await until(() => requests.length >= 2, 5000);
    assert(
      JSON.stringify(requests[1]).includes("STEER_DURING_ACTIVE_STREAM"),
      "peer chat must reach next provider request, before the tool loop goes idle",
    );
    assert(
      requests[1].messages.some((m) => m.role === "tool"),
      "second request follows a real Pi tool boundary",
    );
    await until(
      async () =>
        !!(await fs
          .readFile(
            root.path("agents", b.actor, "receipts", `${dm.message_id}.json`),
          )
          .catch(() => false)),
    );
    await root.stop();
    await task;
    assert.equal(
      (await json(root.path("launches", l, "outcome.json"))).state,
      "exited",
    );
    await assert.rejects(
      fs.access(root.path("agents", b.actor, "runtime", "owner")),
      { code: "ENOENT" },
    );
    const entries = (
      await fs.readFile(root.path("agents", b.actor, "session.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(
      entries.filter(
        (e) =>
          e.customType === "pi-swarm-chat" &&
          e.details?.message_id === dm.message_id,
      ).length,
      1,
    );
    await release();
    release = undefined;
  },
);
