import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig, mappedNamespace, checkArtifacts } from "../config.mjs";
import { atomic } from "../storage.mjs";
import { fixture } from "./helpers.mjs";
test("two-layer precedence, whole location replacement, literal args, pinned executable", async (t) => {
  const { base, dir, agentDir } = await fixture(t);
  const script = join(dir, "launchers", "v1", "launch.sh");
  await atomic(script, "#!/bin/sh\nexit 0\n", { raw: true });
  await fs.chmod(script, 0o700);
  await atomic(join(agentDir, "settings.json"), {
    unrelated: true,
    swarm: {
      swarmRoot: base,
      launchLocations: {
        cluster: {
          type: "script",
          submit: [script, "submit"],
          cancel: [script, "cancel"],
        },
      },
    },
  });
  await atomic(join(dir, "settings.json"), {
    swarm: {
      defaultLaunchLocation: "cluster",
      launchLocations: {
        cluster: {
          type: "script",
          submit: ["./launchers/v1/launch.sh", "literal $*"],
          namespaceMount: "/other mount",
        },
      },
    },
  });
  const cfg = await resolveConfig(agentDir, dir);
  assert.equal(cfg.launchLocations.cluster.submit[0], script);
  assert.equal(cfg.launchLocations.cluster.submit[1], "literal $*");
  assert.equal(cfg.launchLocations.cluster.cancel, undefined);
  assert.equal(
    mappedNamespace(cfg, dir, cfg.launchLocations.cluster),
    join("/other mount", "shared with spaces", "namespace"),
  );
  await checkArtifacts(cfg.launchLocations.cluster, "submit");
  await fs.appendFile(script, "# changed");
  await assert.rejects(
    checkArtifacts(cfg.launchLocations.cluster, "submit"),
    /changed/,
  );
  assert.equal(
    JSON.parse(await fs.readFile(join(agentDir, "settings.json"), "utf8"))
      .unrelated,
    true,
  );
});
test("invalid config never approved, local relocation and unsafe mount mapping rejected", async (t) => {
  const { dir, agentDir, root } = await fixture(t);
  const before = (await root.state()).config_revision;
  await atomic(join(dir, "settings.json"), {
    swarm: { swarmRoot: "/elsewhere" },
  });
  await assert.rejects(root.reloadConfig(agentDir), /Unknown/);
  assert.equal((await root.state()).config_revision, before);
  await atomic(join(dir, "settings.json"), {
    swarm: { defaultLaunchLocation: "missing" },
  });
  await assert.rejects(resolveConfig(agentDir, dir), /Unknown default/);
  assert.throws(
    () =>
      mappedNamespace({ swarmRoot: "/outside" }, dir, {
        namespaceMount: "/other",
      }),
    /outside/,
  );
});
