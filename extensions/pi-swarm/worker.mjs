#!/usr/bin/env node
import * as fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { Swarm } from "./core.ts";
import {
  parseWorkerArgs,
  admit,
  claimRuntime,
  deadlineFor,
} from "./runtime.ts";
import { sdk } from "./sessions.ts";
import { atomic, record, inside, VERSION } from "./storage.ts";
export async function supervise(
  args,
  { childCommand, interval = 250, killDelay = 500 } = {},
) {
  const { dir, agent, launch } = parseWorkerArgs(args),
    swarm = new Swarm(dir, agent);
  const release = await claimRuntime(swarm, launch);
  let child,
    timer,
    poll,
    ending = false,
    deadline = Infinity;
  const outcome = (state, extra = {}) =>
    atomic(
      swarm.path("launches", launch, "outcome.json"),
      record("outcome", {
        launch_id: launch,
        state,
        observed_at: Date.now(),
        ...extra,
      }),
    );
  try {
    await admit(swarm, launch);
    child = spawn(
      childCommand?.[0] ?? process.execPath,
      childCommand?.slice(1) ?? [fileURLToPath(import.meta.url), ...args],
      {
        detached: true,
        stdio: "inherit",
        env: { ...process.env, PI_SWARM_CHILD: launch },
      },
    );
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const kill = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
    };
    const stop = () => {
      if (ending) return;
      ending = true;
      kill("SIGTERM");
      timer = setTimeout(() => kill("SIGKILL"), killDelay);
    };
    const signalStop = () => stop();
    process.on("SIGTERM", signalStop);
    process.on("SIGINT", signalStop);
    poll = setInterval(async () => {
      try {
        const s = await swarm.state();
        const a = s.agents[agent];
        if (a.launch_id !== launch || a.participation !== "participating") {
          stop();
          return;
        }
        deadline = deadlineFor(
          await swarm.controls(s),
          Date.now(),
          performance.now(),
          deadline,
        );
        // Convert absolute wall time once; later skew/retries cannot extend it.
        if (performance.now() >= deadline) stop();
      } catch {
        stop();
      }
    }, interval);
    await outcome("running", {
      pid: child.pid,
      implementation_version: VERSION,
    });
    const result = await exited;
    clearInterval(poll);
    clearTimeout(timer);
    process.off("SIGTERM", signalStop);
    process.off("SIGINT", signalStop);
    // Kill residual contained descendants even if the Pi leader exited first.
    kill("SIGKILL");
    await outcome("exited", result);
    await swarm.transaction((s) => {
      const a = s.agents[agent];
      if (a.launch_id === launch)
        a.execution = result.code === 0 || result.signal ? "exited" : "failed";
      return null;
    });
    return result;
  } catch (e) {
    await outcome("failed", { error: String(e) });
    throw e;
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    await release();
  }
}
// A side-by-side worker release selects its own swarm extension while retaining
// all ordinary discovered plugins. Suppress only duplicate-swarm diagnostics;
// unrelated registration/load failures still block startup.
export function selectWorkerExtension(base, expected) {
  const copies = base.extensions.filter(
    (e) =>
      e.tools.has("init_swarm") &&
      e.tools.has("fork_subagent") &&
      e.tools.has("send_message") &&
      e.commands.has("swarm"),
  );
  const paths = new Set(copies.map((e) => e.path));
  const selected = copies.find(
    (e) => e.resolvedPath === expected || e.path === expected,
  );
  if (!selected) throw new Error("Worker's swarm extension was not loaded");
  return {
    ...base,
    extensions: base.extensions.filter(
      (e) => !paths.has(e.path) || e === selected,
    ),
    errors: base.errors.filter((e) => {
      const match = /^Tool "([^"]+)" conflicts with (.+)$/.exec(e.error);
      return !(
        paths.has(e.path) &&
        match &&
        paths.has(match[2]) &&
        selected.tools.has(match[1])
      );
    }),
  };
}
export async function runNode(args) {
  const { dir, agent, launch } = parseWorkerArgs(args),
    swarm = new Swarm(dir, agent);
  const { a, r } = await admit(swarm, launch);
  const pi = await sdk();
  // Headless sessions still load ordinary extensions, including renderers that
  // access Pi's exported theme during session_start. Match CLI initialization.
  const settingsManager = pi.SettingsManager.create(r.cwd, pi.getAgentDir());
  pi.initTheme(settingsManager.getTheme(), false);
  const extensionPath = fileURLToPath(new URL("./index.ts", import.meta.url));
  const resolvedExtensionPath = await fs.realpath(extensionPath);
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: r.cwd,
    agentDir: pi.getAgentDir(),
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    extensionsOverride: (base) =>
      selectWorkerExtension(base, resolvedExtensionPath),
    extensionFactories: [
      pi.createCodemodeExtension({ mode: "on" }),
      pi.createToolSearchExtension(),
      pi.createMcpExtension(),
    ],
  });
  await resourceLoader.reload();
  if (resourceLoader.getExtensions().errors.length)
    throw new Error(
      `Worker extension loading failed: ${JSON.stringify(resourceLoader.getExtensions().errors)}`,
    );
  const manager = pi.SessionManager.open(inside(dir, r.session_ref));
  if (manager.getSessionId() !== agent)
    throw new Error("Published Pi session identity mismatch");
  const { session } = await pi.createAgentSession({
    cwd: r.cwd,
    resourceLoader,
    settingsManager,
    sessionManager: manager,
    thinkingLevel: r.thinking,
  });
  let done,
    quitting = false;
  const finished = new Promise((resolve) => (done = resolve));
  const close = () => {
    quitting = true;
    session.clearQueue();
    void session.abort().finally(done);
  };
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
  try {
    if (r.model) {
      const m = session.modelRuntime.getModel(r.model.provider, r.model.id);
      if (!m) throw new Error("Configured parent model unavailable");
      await session.setModel(m);
    }
    const startupErrors = [];
    await session.bindExtensions({
      mode: "json",
      onError: (e) => startupErrors.push(e),
      shutdownHandler: async () => {
        quitting = true;
        session.clearQueue();
        await session.abort();
        done();
      },
      abortHandler: () => {
        session.clearQueue();
        void session.abort();
      },
    });
    if (startupErrors.length)
      throw new Error(
        `Worker extension bootstrap failed: ${JSON.stringify(startupErrors)}`,
      );
    if (quitting) return;
    const boot = manager
      .getEntries()
      .some(
        (e) =>
          e.type === "custom_message" &&
          e.customType === "pi-swarm-assignment" &&
          e.details?.agent_id === agent,
      );
    if (boot) {
      const resumed = manager
        .getEntries()
        .some(
          (e) =>
            e.type === "custom_message" &&
            e.customType === "pi-swarm-resumed" &&
            e.details?.launch_id === launch,
        );
      if (!resumed) {
        await admit(swarm, launch);
        await session.sendCustomMessage(
          {
            customType: "pi-swarm-resumed",
            content: `Swarm runtime resumed. Your agent identity and conversation are retained. Current parent: ${a.parent_agent_id}. Launch generation: ${r.generation}. Review pending messages and incomplete work; do not repeat completed assignments. Load the swarm-agent skill for collaboration guidance.`,
            display: true,
            details: { launch_id: launch, generation: r.generation },
          },
          { triggerTurn: false },
        );
      }
    }
    if (!boot) {
      await admit(swarm, launch);
      await session.sendCustomMessage(
        {
          customType: "pi-swarm-assignment",
          content: `Your assignment:\n${a.assignment}\nLoad the swarm-agent skill. Report results to your current parent using send_message. Then idle for messages.`,
          display: true,
          details: { agent_id: agent },
        },
        { triggerTurn: true },
      );
    }
    await finished;
  } finally {
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
  }
}
function isMain() {
  // npm installs bin commands as symlinks; argv[1] keeps that symlink path.
  try {
    return (
      !!process.argv[1] &&
      realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
}
if (isMain()) {
  const args = process.argv.slice(2);
  (process.env.PI_SWARM_CHILD ? runNode(args) : supervise(args)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
