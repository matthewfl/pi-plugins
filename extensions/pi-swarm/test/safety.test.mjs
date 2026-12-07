import test from "node:test";
import assert from "node:assert/strict";
import { fixture, child, launch } from "./helpers.mjs";
import { atomic, json, uuid } from "../storage.mjs";
import { admit } from "../runtime.mjs";

test("late lock-independent stop publication cannot be lost behind a concurrent restart epoch transition", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const first = await root.stop();
  const intent = await json(
    root.path("shutdown", `${first.operation_id}.json`),
  );
  await root.restart();
  const next = await launch(root, b);
  await admit(b, next);
  // Simulate another stopper reading the old epoch before restart, then being
  // delayed before atomic publication until after the new HEAD becomes visible.
  const late = { ...intent, request_id: uuid(), issued_at: Date.now() };
  await atomic(root.path("shutdown", `${late.request_id}.json`), late, {
    exclusive: true,
  });
  assert.equal(await b.blocked(await b.state()), true);
  await assert.rejects(admit(b, next), /stopped/);
  await assert.rejects(
    root.fork({ instructions_for_new_agent: "must not launch" }),
    /barrier/,
  );
});
test("unknown outcome versions cannot certify old jobs stopped for restart", async (t) => {
  const { root } = await fixture(t),
    b = await child(root),
    l = await launch(root, b);
  await root.stop();
  await atomic(root.path("launches", l, "outcome.json"), {
    version: 99,
    kind: "outcome",
    launch_id: l,
    state: "exited",
  });
  await assert.rejects(root.restart(), /Unsupported/);
});
test("missing session retains target latch when releasing full barrier; no fresh session fallback", async (t) => {
  const { root } = await fixture(t),
    b = await child(root);
  const fs = await import("node:fs/promises");
  await fs.rm(root.path("agents", b.actor, "session.jsonl"));
  await root.stop();
  const r = await root.restart();
  assert.equal(r.outcomes[0].state, "missing_session");
  assert.equal(await b.blocked(await b.state()), true);
  await root.send({ dm_recipient: b.actor, content: "still missing" });
  assert.equal(await b.blocked(await b.state()), true);
});
