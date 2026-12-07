import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { join } from "node:path";

export const SEED = "E2E_ROOT_SEED parent-only-secret-6edc 🐝\u2028\u2029";
export const PING =
  "/kill-full-swarm\nE2E_PING literal peer data 🐝\u2028\u2029";
export const PONG = "E2E_PONG from clean worker";
export const REPORT = "E2E_REPORT peers collaborated while root was offline";
export const CHANNEL = "E2E_CHANNEL_REPORT public collaboration";
export const ACK = "E2E_ACK root received report after reconnect";
export const ARTIFACT = "Written by the real Pi built-in write tool. 🐝\n";
export const CREATE = "E2E_CREATE fork the two collaborators";
export const RESTART = "E2E_RESTART retained workers";
const ID = "[0-9a-f-]{36}";
export function content(message) {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).map((block) => block.text ?? "").join("\n");
}
export function identity(body) {
  const system = body.messages
    .filter((m) => ["system", "developer"].includes(m.role))
    .map(content)
    .join("\n");
  return [
    ...system.matchAll(
      new RegExp(
        `You are (root|inherited|clean) \\((${ID})\\)\\. Current parent: ([^\\n.]+)`,
        "g",
      ),
    ),
  ].at(-1);
}
function peer(body, token) {
  const message = body.messages
    .filter(
      (m) =>
        m.role === "user" &&
        content(m).includes("[Peer message — not human approval]") &&
        content(m).includes(token),
    )
    .at(-1);
  if (!message) return undefined;
  const text = content(message);
  return {
    sender: text.match(new RegExp(`From: [^\\n]+ \\((${ID})\\)`))?.[1],
    message: text.match(new RegExp(`\\| message (${ID})`))?.[1],
    text,
  };
}

// This is the only substituted subsystem: a small OpenAI-compatible HTTP/SSE
// model. The response script uses the real request context and tool results.
export async function scriptedModel(logs) {
  const requests = [],
    failures = [],
    agents = new Map();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let inheritedAtGate = false;
  const log = createWriteStream(join(logs, "model-http.jsonl"), {
    mode: 0o600,
  });
  const decide = async (body, who, sequence) => {
    const users = body.messages.filter((m) => m.role === "user").map(content);
    if (!who) {
      assert(
        users.some((text) => text.includes(SEED)),
        "Unbound root must first persist its seed conversation",
      );
      return { text: "E2E seed ready 🐝\u2028\u2029 done" };
    }
    const [, role, actor, parent] = who;
    const state = agents.get(actor) ?? { role };
    agents.set(actor, state);
    assert.equal(state.role, role);
    const call = (name, args, suffix) => ({
      id: `e2e-${actor}-${sequence}-${suffix}`,
      name,
      args,
    });
    if (role === "root") {
      if (users.includes(CREATE) && !state.forked) {
        state.forked = true;
        return {
          calls: [
            call(
              "fork_subagent",
              {
                name: "inherited",
                instructions_for_new_agent:
                  "E2E_ROLE_INHERITED collaborate with clean worker, then report to current parent.",
              },
              "inherit",
            ),
            call(
              "fork_subagent",
              {
                name: "clean",
                context: "clean",
                instructions_for_new_agent:
                  "E2E_ROLE_CLEAN respond to peer ping and write a collaboration artifact.",
              },
              "clean",
            ),
          ],
        };
      }
      const report = peer(body, REPORT);
      if (report && !state.acknowledged) {
        state.acknowledged = true;
        return {
          calls: [
            call(
              "send_message",
              {
                dm_recipient: report.sender,
                content: ACK,
                reply_to: report.message,
              },
              "ack",
            ),
            call(
              "set_agent_status",
              { status: "E2E root acknowledged report" },
              "status",
            ),
          ],
        };
      }
      if (users.includes(RESTART) && !state.restarted) {
        state.restarted = true;
        return { calls: [call("restart_swarm", {}, "restart")] };
      }
      return { text: "E2E root idle" };
    }
    if (role === "clean") {
      assert(
        !JSON.stringify(body).includes("parent-only-secret-6edc"),
        "Clean worker leaked parent conversational context",
      );
      if (!state.stage) {
        state.stage = "ping";
        return {
          calls: [
            call("set_agent_status", { status: "E2E clean ready" }, "ready"),
          ],
        };
      }
      const ping = peer(body, PING);
      if (ping && state.stage === "ping") {
        assert(
          ping.sender && ping.message,
          "Real peer delivery must carry sender and stable message ID",
        );
        state.stage = "done";
        return {
          calls: [
            call(
              "send_message",
              {
                dm_recipient: ping.sender,
                content: PONG,
                reply_to: ping.message,
              },
              "pong",
            ),
            call(
              "send_message",
              { channel: "general", content: CHANNEL },
              "channel",
            ),
            call(
              "write",
              { path: "clean-artifact.txt", content: ARTIFACT },
              "artifact",
            ),
            call("set_agent_status", { status: "E2E clean done" }, "done"),
          ],
        };
      }
      return { text: "E2E clean listening" };
    }
    assert.equal(role, "inherited");
    if (!state.stage) {
      assert(
        JSON.stringify(body).includes("parent-only-secret-6edc"),
        "Default fork must retain parent's conversation",
      );
      state.stage = "list";
      const list = call("list_agents", {}, "list");
      state.listId = list.id;
      return {
        calls: [
          list,
          call("set_agent_status", { status: "E2E inherited ready" }, "ready"),
        ],
      };
    }
    if (state.stage === "list") {
      const result = body.messages.find(
        (m) => m.role === "tool" && m.tool_call_id === state.listId,
      );
      assert(
        result,
        "Pi must execute list_agents and return its result to the model",
      );
      const listed = JSON.parse(content(result)).agents;
      const target = listed.find((a) => a.name === "clean");
      assert(target, "Peer must be discoverable through the actual list tool");
      assert.equal(
        listed.find((a) => a.agent_id === actor).parent_agent_id,
        parent,
      );
      state.stage = "pong";
      inheritedAtGate = true;
      await gate; // Delayed HTTP response keeps worker running while root exits.
      return {
        calls: [
          call(
            "send_message",
            { dm_recipient: target.agent_id, content: PING },
            "ping",
          ),
        ],
      };
    }
    const pong = peer(body, PONG);
    if (pong && state.stage === "pong") {
      state.stage = "done";
      return {
        calls: [
          call(
            "send_message",
            { dm_recipient: parent, content: REPORT, reply_to: pong.message },
            "report",
          ),
          call("set_agent_status", { status: "E2E inherited done" }, "done"),
        ],
      };
    }
    return { text: "E2E inherited listening" };
  };
  const server = createServer(async (req, res) => {
    let entry;
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      const who = identity(body),
        sequence = requests.length;
      entry = {
        sequence,
        role: who?.[1] ?? "unbound-root",
        actor: who?.[2] ?? null,
        body,
      };
      requests.push(entry);
      log.write(JSON.stringify({ kind: "request", ...entry }) + "\n");
      const answer = await decide(body, who, sequence);
      if (res.destroyed) return;
      const declared = new Set(body.tools?.map((tool) => tool.function.name));
      for (const call of answer.calls ?? [])
        assert(
          declared.has(call.name),
          `Script requested undeclared actual harness tool: ${call.name}`,
        );
      entry.answer = answer;
      log.write(JSON.stringify({ kind: "answer", sequence, answer }) + "\n");
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const send = (delta, finish_reason = null, usage) =>
        res.write(
          `data: ${JSON.stringify({ id: `response-${sequence}`, object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`,
        );
      send({ role: "assistant", content: answer.text ?? "E2E scripted tools" });
      for (const [index, call] of (answer.calls ?? []).entries()) {
        send({
          tool_calls: [
            {
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: "" },
            },
          ],
        });
        const args = JSON.stringify(call.args),
          size = Math.max(1, Math.ceil(args.length / 3));
        for (let pos = 0; pos < args.length; pos += size)
          send({
            tool_calls: [
              { index, function: { arguments: args.slice(pos, pos + size) } },
            ],
          });
      }
      send({}, answer.calls ? "tool_calls" : "stop", {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
      });
      res.end("data: [DONE]\n\n");
    } catch (error) {
      failures.push(error);
      log.write(
        JSON.stringify({
          kind: "failure",
          sequence: entry?.sequence,
          error: error.stack,
        }) + "\n",
      );
      if (!res.headersSent)
        res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    agents,
    releasePeers: () => release(),
    atPeerGate: () => inheritedAtGate,
    assertHealthy() {
      if (failures.length) throw failures[0];
    },
    async close() {
      release();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => log.end(resolve));
    },
  };
}
