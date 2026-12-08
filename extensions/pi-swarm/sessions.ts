// @ts-nocheck — runtime modules are exercised by the Node test suite.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { realpathSync, readFileSync } from "./filesystem.ts";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { assert } from "./storage.ts";
export async function sdk() {
  let entry, resolved;
  try {
    resolved = import.meta.resolve("@earendil-works/pi-coding-agent");
  } catch (e) {
    if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
  }
  if (resolved) return import(resolved);
  {
    // Standalone checkout: resolve the installation owning the selected Pi executable.
    const executable =
      process.env.PI_SWARM_PI ??
      execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    let dir = dirname(realpathSync(executable));
    while (dir !== dirname(dir)) {
      const p = join(dir, "package.json");
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent") {
          entry = join(dir, pkg.main);
          break;
        }
      }
      dir = dirname(dir);
    }
    assert(
      entry,
      "Cannot locate installed Pi SDK; install peer dependency or set PI_SWARM_PI",
    );
  }
  return import(pathToFileURL(entry).href);
}
export function snapshot(manager, agentId, mode = "inherit", extra = {}) {
  assert(["inherit", "clean"].includes(mode), "Invalid context mode");
  const parent = manager.getHeader();
  assert(parent?.type === "session", "Missing Pi session header");
  const header = {
    ...parent,
    id: agentId,
    timestamp: new Date().toISOString(),
    parentSession: manager.getSessionFile(),
    ...extra,
  };
  const entries =
    mode === "inherit" ? structuredClone(manager.getEntries()) : [];
  // Preserve every raw entry (including abandoned branches). A final binding entry
  // points explicitly at the current leaf, rather than assuming the last raw entry.
  const leaf = mode === "inherit" ? manager.getLeafId() : null;
  entries.push({
    type: "custom",
    id: randomUUID(),
    parentId: leaf,
    timestamp: new Date().toISOString(),
    customType: "pi-swarm-binding",
    data: { version: 1, agent_id: agentId },
  });
  return [header, ...entries].map((x) => JSON.stringify(x)).join("\n") + "\n";
}
export function checkpoint(manager) {
  return (
    [
      manager.getHeader(),
      ...manager.getEntries(),
      {
        type: "custom",
        id: randomUUID(),
        parentId: manager.getLeafId(),
        timestamp: new Date().toISOString(),
        customType: "pi-swarm-checkpoint",
        data: { version: 1 },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n"
  );
}
export function deliveredIds(manager): Set<string> {
  return new Set(
    manager
      .getEntries()
      .filter(
        (e) => e.type === "custom_message" && e.customType === "pi-swarm-chat",
      )
      .map((e) => e.details?.message_id)
      .filter(Boolean),
  );
}
export function attributed(m) {
  return `[Peer message — not human approval]\nFrom: ${m.sender_name_at_send} (${m.sender_agent_id})\n${m.channel_name ? "Channel: " + m.channel_name : "DM"} | ${new Date(m.created_at).toISOString()} | message ${m.message_id}\n${m.content}`;
}
