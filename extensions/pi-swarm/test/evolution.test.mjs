import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fixture, child, launch } from "./helpers.mjs";
import { atomic, json, VERSION } from "../storage.ts";
import { admit, serviceLaunches, workerArgs } from "../runtime.ts";
import { sdk } from "../sessions.ts";
import { supervise, selectWorkerExtension } from "../worker.mjs";

test("worker selects its own swarm release while preserving ordinary plugins and unrelated diagnostics", () => {
  const make = (path) => ({
    path,
    resolvedPath: path,
    tools: new Map(
      ["init_swarm", "fork_subagent", "send_message"].map((n) => [n, {}]),
    ),
    commands: new Map([["swarm", {}]]),
  });
  const old = make("/old/index.ts"),
    chosen = make("/new/index.ts"),
    ordinary = { path: "/normal.ts", tools: new Map(), commands: new Map() };
  const errors = [
    {
      path: chosen.path,
      error: 'Tool "init_swarm" conflicts with /old/index.ts',
    },
    {
      path: ordinary.path,
      error: 'Tool "init_swarm" conflicts with /new/index.ts',
    },
    { path: old.path, error: "Failed to load required dependency" },
  ];
  const result = selectWorkerExtension(
    { extensions: [old, chosen, ordinary], errors },
    chosen.path,
  );
  assert.deepEqual(result.extensions, [chosen, ordinary]);
  assert.deepEqual(result.errors, errors.slice(1));
});

test("compatible different source builds exchange messages and preserve namespace, sessions and launches", async (t) => {
  const { root, base } = await fixture(t);
  const peer = await child(root);
  const launchId = await launch(root, peer);
  const bundle = join(base, "new-build");
  await fs.mkdir(bundle);
  for (const name of [
    "storage.ts",
    "filesystem.ts",
    "pi-runtime.ts",
    "messaging.ts",
    "config.ts",
    "core.ts",
    "sessions.ts",
    "runtime.ts",
    "dashboard.ts",
    "index.ts",
    "worker.mjs",
  ])
    await fs.copyFile(
      fileURLToPath(new URL("../" + name, import.meta.url)),
      join(bundle, name),
    );
  await fs.writeFile(join(bundle, "package.json"), '{"type":"module"}');
  await fs.appendFile(
    join(bundle, "dashboard.ts"),
    "\n// compatible build edit\n",
  );
  const fresh = await import(pathToFileURL(join(bundle, "core.ts")));
  const newStorage = await import(pathToFileURL(join(bundle, "storage.ts")));
  const newRuntime = await import(pathToFileURL(join(bundle, "runtime.ts")));
  assert.notEqual(VERSION, newStorage.VERSION);
  const newPeer = new fresh.Swarm(root.dir, peer.actor);
  const original = await root.pin();
  await Promise.all([
    root.status("old build root"),
    newPeer.status("new build peer"),
  ]);
  const sent = await root.send(
    { dm_recipient: peer.actor, content: "compatible delivery" },
    "mixed-send",
  );
  assert.equal((await newPeer.pending())[0].message_id, sent.message_id);
  await newPeer.receipt(sent.message_id);
  await newPeer.send(
    { channel: "general", content: "new release reply" },
    "mixed-reply",
  );
  assert.equal(
    (await root.readChannel({ name: "general" })).messages[0].content,
    "new release reply",
  );
  await newRuntime.admit(newPeer, launchId);
  await admit(peer, launchId);
  assert.deepEqual(await root.pin(), original);
  assert.equal((await root.state()).agents[peer.actor].launch_id, launchId);
  await fs.access(root.path("agents", peer.actor, "session.jsonl"));
  const requestPath = root.path("launches", launchId, "request.json");
  const request = await json(requestPath);
  await atomic(requestPath, { ...request, protocol_version: 2 });
  await assert.rejects(
    newRuntime.admit(newPeer, launchId),
    /protocol mismatch/,
  );
});

test("root reads config automatically for future forks, keeps accepted snapshots and rejects invalid edits", async (t) => {
  const { root, agentDir } = await fixture(t);
  root.configAgentDir = agentDir;
  const first = await child(root);
  const launchId = await launch(root, first);
  const old = await json(root.path("launches", launchId, "request.json"));
  const settings = root.path("settings.json");
  await atomic(settings, {
    swarm: {
      defaultLaunchLocation: "desktop",
      launchLocations: { desktop: { type: "local" } },
    },
  });
  const next = await root.fork(
    { instructions_for_new_agent: "automatically configured" },
    "new-settings",
  );
  assert.equal(next.launch_location, "desktop");
  assert.notEqual((await root.state()).config_revision, old.config_revision);
  assert.equal(
    (await json(root.path("launches", launchId, "request.json")))
      .config_revision,
    old.config_revision,
  );
  const revision = (await root.state()).config_revision;
  await root.refreshConfig();
  assert.equal(
    (await root.state()).config_revision,
    revision,
    "unchanged settings do not churn revisions",
  );
  await atomic(settings, { swarm: { defaultLaunchLocation: "missing" } });
  await assert.rejects(
    root.fork({ instructions_for_new_agent: "invalid" }),
    /Unknown default/,
  );
  assert.equal((await root.state()).config_revision, revision);
  await root.stop();
  assert.equal(
    (await first.controls()).length,
    1,
    "invalid launch settings do not obstruct stop controls",
  );
});

test("nonzero worker bootstrap exit is visible as failed and pending chat does not create a restart loop", async (t) => {
  const { root } = await fixture(t);
  const peer = await child(root);
  const attempt = await launch(root, peer);
  await root.send(
    { dm_recipient: peer.actor, content: "pending work" },
    "pending-before-failure",
  );
  const result = await supervise(workerArgs(root.dir, peer.actor, attempt), {
    childCommand: [process.execPath, "-e", "process.exit(1)"],
  });
  assert.equal(result.code, 1);
  assert.equal((await root.state()).agents[peer.actor].execution, "failed");
  await serviceLaunches(root);
  assert.equal((await root.state()).agents[peer.actor].launch_id, attempt);
});

test("worker-registered init_swarm rejects setup before touching its supplied session", async (t) => {
  const { base, agentDir } = await fixture(t);
  const pi = await sdk();
  const prior = process.env.PI_SWARM_CHILD;
  process.env.PI_SWARM_CHILD = "worker-test";
  try {
    const loader = new pi.DefaultResourceLoader({
      cwd: base,
      agentDir,
      settingsManager: pi.SettingsManager.inMemory({}),
      additionalExtensionPaths: [
        fileURLToPath(new URL("../index.ts", import.meta.url)),
      ],
      noContextFiles: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const extension = loader
      .getExtensions()
      .extensions.find((e) => e.tools.has("init_swarm"));
    assert(!extension.tools.has("reload_swarm_config"));
    assert(!extension.commands.has("kill-full-swarm"));
    await assert.rejects(
      extension.tools
        .get("init_swarm")
        .definition.execute("worker-init", {}, undefined, undefined, {}),
      /Workers cannot initialize/,
    );
  } finally {
    if (prior === undefined) delete process.env.PI_SWARM_CHILD;
    else process.env.PI_SWARM_CHILD = prior;
  }
});
