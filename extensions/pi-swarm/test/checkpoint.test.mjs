import test from "node:test";
import assert from "node:assert/strict";
import { sdk, checkpoint } from "../sessions.mjs";
import { atomic } from "../storage.mjs";
import { fixture } from "./helpers.mjs";
test("root restoration checkpoint preserves exact header, abandoned entries and selected earlier leaf without moving live session", async (t) => {
  const { root } = await fixture(t),
    pi = await sdk(),
    manager = pi.SessionManager.inMemory();
  const first = manager.appendMessage({
    role: "user",
    content: "active branch",
    timestamp: Date.now(),
  });
  manager.appendCustomEntry("foreign-plugin", {
    secret: "abandoned but preserved",
  });
  manager.appendMessage({
    role: "user",
    content: "abandoned branch",
    timestamp: Date.now(),
  });
  manager.branch(first);
  const before = manager.getEntries(),
    header = manager.getHeader();
  const path = root.path("root-checkpoint.jsonl");
  await atomic(path, checkpoint(manager), { raw: true });
  const restored = pi.SessionManager.open(path);
  assert.deepEqual(restored.getHeader(), JSON.parse(JSON.stringify(header)));
  assert.deepEqual(restored.getEntries().slice(0, -1), before);
  assert.deepEqual(restored.getBranch().slice(0, -1), manager.getBranch());
  assert.deepEqual(manager.getEntries(), before);
  assert.equal(manager.getLeafId(), first);
});
