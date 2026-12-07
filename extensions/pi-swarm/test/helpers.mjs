import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Swarm } from "../core.mjs";
import { resolveConfig } from "../config.mjs";
import { uuid, atomic, VERSION } from "../storage.mjs";
export async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), "pi-swarm-test-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const dir = join(base, "shared with spaces", "namespace"),
    agentDir = join(base, "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const actor = uuid(),
    config = await resolveConfig(agentDir, dir);
  const root = await Swarm.init({
    dir,
    actor,
    config,
    sessionId: uuid(),
    sessionPath: join(base, "root.jsonl"),
    cwd: base,
  });
  return { base, dir, agentDir, root, actor };
}
export async function child(root, input = {}, call = uuid()) {
  const a = await root.fork(
    { instructions_for_new_agent: "Test assignment", ...input },
    call,
  );
  await root.publishSession(
    a.agent_id,
    JSON.stringify({
      type: "session",
      version: 3,
      id: a.agent_id,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    }) + "\n",
  );
  return new Swarm(root.dir, a.agent_id);
}
export async function launch(root, node, execution = "queued") {
  const launch = uuid();
  await root.transaction(async (s) => {
    const a = s.agents[node.actor];
    a.generation++;
    a.launch_id = launch;
    a.execution = execution;
    await atomic(root.path("launches", launch, "request.json"), {
      version: 1,
      kind: "launch",
      launch_id: launch,
      agent_id: node.actor,
      owner: root.actor,
      location: "self",
      config_revision: s.config_revision,
      epoch: s.epoch,
      generation: a.generation,
      protocol_version: 1,
      implementation_version: VERSION,
      session_ref: a.session_ref,
      cwd: a.cwd,
      model: null,
      thinking: "off",
      worker_args: [],
    });
    return null;
  });
  return launch;
}
export async function until(fn, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const x = await fn();
    if (x) return x;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out");
}
