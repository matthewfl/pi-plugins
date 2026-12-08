// @ts-nocheck — runtime modules are exercised by the Node test suite.
import * as fs from "node:fs/promises";
import { resolve, join, isAbsolute, relative } from "node:path";
import { homedir } from "node:os";
import { assert, optional, digest, record } from "./storage.ts";
const fields = (x, allowed) => {
  assert(
    x && typeof x === "object" && !Array.isArray(x),
    "Expected settings object",
  );
  for (const k of Object.keys(x))
    assert(allowed.includes(k), `Unknown swarm setting: ${k}`);
};
export async function initializationRoot(agentDir) {
  const root =
    (await optional(join(agentDir, "settings.json")))?.swarm?.swarmRoot ??
    join(homedir(), ".pi", "swarm");
  assert(
    typeof root === "string" && isAbsolute(root),
    "swarmRoot must be absolute",
  );
  return root;
}
export async function resolveConfig(agentDir, namespace) {
  const sources = [
    join(agentDir, "settings.json"),
    join(namespace, "settings.json"),
  ];
  const result = {
    swarmRoot: join(homedir(), ".pi", "swarm"),
    defaultLaunchLocation: "self",
    retirementGraceHours: 24,
    launchLocations: { self: { type: "local" } },
  };
  for (let i = 0; i < sources.length; i++) {
    const layer = (await optional(sources[i]))?.swarm ?? {};
    fields(
      layer,
      i
        ? ["defaultLaunchLocation", "launchLocations", "retirementGraceHours"]
        : [
            "swarmRoot",
            "defaultLaunchLocation",
            "launchLocations",
            "retirementGraceHours",
          ],
    );
    for (const k of [
      "swarmRoot",
      "defaultLaunchLocation",
      "retirementGraceHours",
    ])
      if (layer[k] !== undefined) result[k] = layer[k];
    if (layer.launchLocations !== undefined) {
      fields(layer.launchLocations, Object.keys(layer.launchLocations));
      for (const [name, input] of Object.entries(layer.launchLocations)) {
        assert(/^[a-zA-Z0-9_-]+$/.test(name), "Invalid launch location name");
        fields(
          input,
          input.type === "local"
            ? ["type"]
            : ["type", "submit", "query", "cancel", "namespaceMount"],
        );
        assert(["local", "script"].includes(input.type), "Unknown launch type");
        const loc = structuredClone(input);
        loc.digests = {};
        if (loc.type === "script") {
          assert(
            Array.isArray(loc.submit) && loc.submit.length,
            "Script location requires submit argv",
          );
          for (const op of ["submit", "query", "cancel"])
            if (loc[op] !== undefined) {
              assert(
                Array.isArray(loc[op]) &&
                  loc[op].length &&
                  loc[op].every((x) => typeof x === "string" && x.length),
                `Invalid ${op} argv`,
              );
              if (loc[op][0].includes("/")) {
                loc[op][0] = resolve(i ? namespace : agentDir, loc[op][0]);
                await fs.access(loc[op][0], fs.constants.X_OK);
                loc.digests[op] = digest(await fs.readFile(loc[op][0], "utf8"));
              }
            }
          if (loc.namespaceMount !== undefined)
            assert(
              isAbsolute(loc.namespaceMount),
              "namespaceMount must be absolute",
            );
        }
        result.launchLocations[name] = loc;
      }
    }
  }
  assert(
    typeof result.swarmRoot === "string" && isAbsolute(result.swarmRoot),
    "swarmRoot must be absolute",
  );
  assert(
    Number.isFinite(result.retirementGraceHours) &&
      result.retirementGraceHours >= 24,
    "retirementGraceHours must be at least 24",
  );
  assert(
    Object.hasOwn(result.launchLocations, result.defaultLaunchLocation),
    "Unknown default launch location",
  );
  return record("config", { ...result, sources });
}
export function mappedNamespace(config, namespace, location) {
  if (!location.namespaceMount) return namespace;
  const suffix = relative(config.swarmRoot, namespace);
  assert(
    !suffix.startsWith("..") && !isAbsolute(suffix),
    "Namespace outside swarmRoot cannot be mount-mapped",
  );
  return join(location.namespaceMount, suffix);
}
export async function checkArtifacts(location, operation) {
  if (location.digests?.[operation])
    assert(
      digest(await fs.readFile(location[operation][0], "utf8")) ===
        location.digests[operation],
      `Pinned ${operation} executable changed; needs attention`,
    );
}
