import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sdk } from "../sessions.ts";
import { json, uuid } from "../storage.ts";
import { Swarm } from "../core.ts";
import { until } from "./helpers.mjs";
// Load only inside a new SDK runtime, never the host interactive session.
test("isolated real SDK loads extension, schemas, commands and skill; init/reconnect preserve root", async (t) => {
  const pi = await sdk(),
    base = await fs.mkdtemp("/tmp/pi-swarm-sdk-");
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const agentDir = join(base, "agent");
  await fs.mkdir(agentDir);
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
  });
  const settings = pi.SettingsManager.inMemory({});
  const manager = pi.SessionManager.create(base, join(base, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "isolated setup",
    timestamp: Date.now(),
  });
  const path = fileURLToPath(new URL("../index.ts", import.meta.url));
  const loader = new pi.DefaultResourceLoader({
    cwd: base,
    agentDir,
    settingsManager: settings,
    additionalExtensionPaths: [path],
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await pi.createAgentSession({
    cwd: base,
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager: manager,
  });
  const errors = [];
  await session.bindExtensions({
    mode: "json",
    onError: (e) => errors.push(e),
  });
  try {
    const tools = session.getActiveToolNames();
    for (const name of [
      "init_swarm",
      "fork_subagent",
      "send_message",
      "stop_swarm",
      "restart_swarm",
      "end_agent",
      "read_channel",
    ])
      assert(tools.includes(name), name);
    await session.prompt(`/swarm init ${join(base, "namespace")}`);
    const n = await json(join(base, "namespace", "namespace.json"));
    assert.equal(n.root_session_id, manager.getSessionId());
    assert(manager.getEntries().some((e) => e.customType === "pi-swarm-root"));
    await session.prompt("/swarm config");
    await session.prompt("/swarm version");
    await session.prompt("/swarm agents");
    assert(
      loader.getSkills().skills.some((s) => s.name === "swarm-management"),
    );
    const registered = loader
      .getExtensions()
      .extensions.find((e) => e.tools.has("set_agent_status"))
      .tools.get("set_agent_status").definition;
    const report = await registered.execute(
      "isolated-truncation",
      { status: "x".repeat(60000) },
      undefined,
      undefined,
      session.extensionRunner.createContext(),
    );
    assert(report.content[0].text.includes("[Truncated."));
    assert.equal(report.structuredContent.status_text.length, 60000);
    assert.equal(report.details.status_text.length, 60000);
    await registered.execute(
      "restore-status",
      { status: "Root controller" },
      undefined,
      undefined,
      session.extensionRunner.createContext(),
    );
    const { visibleWidth } = await import(
      pathToFileURL(
        join(
          pi.getPackageDir(),
          "node_modules/@earendil-works/pi-tui/dist/index.js",
        ),
      ).href
    );
    let closed = false;
    const fakeCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        notify() {},
        async custom(factory, options) {
          assert.equal(options.overlay, true);
          const component = await factory(
            { terminal: { rows: 30 }, requestRender() {} },
            {
              fg: (_key, text) => text,
              bg: (_key, text) => text,
              bold: (text) => text,
            },
            {
              matches: (data, key) =>
                data === "escape" && key === "tui.select.cancel",
            },
            () => (closed = true),
          );
          try {
            for (const width of [1, 10, 40, 120])
              for (const line of component.render(width))
                assert(visibleWidth(line) <= width);
            component.handleInput("z");
            component.handleInput("\x7f");
            component.handleInput("escape"); // Leave search first.
            component.handleInput("escape"); // Then close the dashboard.
            assert(closed);
          } finally {
            component.dispose();
          }
        },
      },
    };
    await session.extensionRunner.getCommand("swarm").handler("", fakeCtx);
    assert(
      closed,
      "dashboard command must complete its UI assertions, not swallow them as notifications",
    );
    const extension = loader
      .getExtensions()
      .extensions.find((e) => e.tools.has("subscribe_to_channel"));
    const call = (name, args) =>
      extension.tools
        .get(name)
        .definition.execute(
          "ui-" + name,
          args,
          undefined,
          undefined,
          session.extensionRunner.createContext(),
        );
    await call("subscribe_to_channel", {
      name: "results",
      subscribe: true,
      description: "Integration reports",
    });
    await call("send_message", {
      channel: "results",
      content: "needle: tested result",
    });
    const inspector = new Swarm(join(base, "namespace"), n.root_agent_id);
    const membershipsBefore = (await inspector.state()).channels;
    let channelVerified = false;
    await session.extensionRunner.getCommand("swarm").handler("channels", {
      mode: "tui",
      hasUI: true,
      ui: {
        notify() {},
        async custom(factory) {
          const component = await factory(
            { terminal: { rows: 40 }, requestRender() {} },
            { fg: (_k, s) => s, bg: (_k, s) => s, bold: (s) => s },
            {
              matches: (data, key) =>
                data === "enter" && key === "tui.select.confirm",
            },
            () => {},
          );
          try {
            assert(component.render(140).join("\n").includes("[Channels]"));
            assert(
              component
                .render(140)
                .join("\n")
                .includes("needle: tested result"),
              "channel tab previews actual messages without Enter",
            );
            component.handleInput("results");
            component.handleInput("enter");
            await component.refresh();
            component.handleInput("enter");
            await until(
              () =>
                component
                  .render(140)
                  .join("\n")
                  .includes("needle: tested result"),
              2000,
            );
            channelVerified = true;
          } finally {
            component.dispose();
          }
        },
      },
    });
    assert(
      channelVerified,
      "channel history assertions must complete (command error notifications cannot count as success)",
    );
    assert.deepEqual(
      (await inspector.state()).channels,
      membershipsBefore,
      "operator channel browsing/search does not change subscriptions or channel metadata",
    );
    assert(!session.extensionRunner.getCommand("kill-full-swarm"));
    assert(!extension.tools.has("reload_swarm_config"));
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
  }
  // A fresh extension runtime resumes the exact original persisted root file.
  await loader.reload();
  const resumed = await pi.createAgentSession({
    cwd: base,
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager: pi.SessionManager.open(manager.getSessionFile()),
  });
  try {
    await resumed.session.bindExtensions({
      mode: "json",
      onError: (e) => errors.push(e),
    });
    await resumed.session.prompt(`/swarm init ${join(base, "namespace")}`);
    assert.equal(
      (await json(join(base, "namespace", "namespace.json"))).root_session_id,
      manager.getSessionId(),
    );
    assert.deepEqual(errors, []);
  } finally {
    await resumed.session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    resumed.session.dispose();
  }
});
