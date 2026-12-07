import test from "node:test";
import assert from "node:assert/strict";
import { sdk, snapshot, deliveredIds, attributed } from "../sessions.mjs";
import { atomic, uuid } from "../storage.mjs";
import { fixture } from "./helpers.mjs";
test("real installed SessionManager: full copy preserves abandoned branches/plugin state/current leaf and finalized tool pair; clean leaks none", async (t) => {
  const { root } = await fixture(t),
    pi = await sdk();
  const sm = pi.SessionManager.inMemory(process.cwd());
  const user = sm.appendMessage({
    role: "user",
    content: "parent secret",
    timestamp: Date.now(),
  });
  sm.appendCustomEntry("other-plugin", { state: "persisted secret" });
  sm.appendMessage({
    role: "user",
    content: "abandoned secret",
    timestamp: Date.now(),
  });
  sm.branch(user);
  sm.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "fork-call",
        name: "fork_subagent",
        arguments: {},
      },
    ],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
  sm.appendMessage({
    role: "toolResult",
    toolCallId: "fork-call",
    toolName: "fork_subagent",
    content: [{ type: "text", text: "creating" }],
    isError: false,
    timestamp: Date.now(),
  });
  const before = sm.getEntries();
  const id = uuid(),
    text = snapshot(sm, id);
  const path = root.path("copy.jsonl");
  await atomic(path, text, { raw: true });
  const copy = pi.SessionManager.open(path);
  assert.equal(copy.getSessionId(), id);
  assert.deepEqual(copy.getEntries().slice(0, -1), before);
  assert.deepEqual(copy.getBranch().slice(0, -1), sm.getBranch());
  assert(text.includes("abandoned secret"));
  assert.equal(copy.getBranch().at(-2).message.role, "toolResult");
  assert.deepEqual(sm.getEntries(), before);
  const cleanId = uuid(),
    clean = snapshot(sm, cleanId, "clean");
  assert(!clean.includes("secret"));
  assert(!clean.includes("other-plugin"));
  await atomic(root.path("clean.jsonl"), clean, { raw: true });
  const fresh = pi.SessionManager.open(root.path("clean.jsonl"));
  assert.equal(fresh.getSessionId(), cleanId);
  assert.equal(fresh.getEntries().length, 1);
  fresh.appendMessage({
    role: "user",
    content: "own accumulated history",
    timestamp: Date.now(),
  });
  assert(
    pi.SessionManager.open(root.path("clean.jsonl"))
      .getEntries()
      .some((e) => e.message?.content === "own accumulated history"),
  );
});
test("durable custom message reconciliation sees delivery ID, never expands peer slash commands", async () => {
  const pi = await sdk(),
    sm = pi.SessionManager.inMemory();
  const mid = uuid();
  sm.appendCustomMessageEntry("pi-swarm-chat", "/kill-full-swarm", true, {
    message_id: mid,
  });
  assert(deliveredIds(sm).has(mid));
  const text = attributed({
    sender_name_at_send: "peer",
    sender_agent_id: uuid(),
    created_at: Date.now(),
    message_id: mid,
    content: "/skill:danger",
  });
  assert(text.includes("not human approval"));
  assert(text.endsWith("/skill:danger"));
});
