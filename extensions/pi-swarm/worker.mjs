#!/usr/bin/env node
import * as fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { Swarm } from "./core.mjs";
import {
  parseWorkerArgs,
  admit,
  claimRuntime,
  deadlineFor,
} from "./runtime.mjs";
import { sdk } from "./sessions.mjs";
import { atomic, record, inside, VERSION } from "./storage.mjs";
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
      if (a.launch_id === launch) a.execution = "exited";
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
export async function runNode(args) {
  const { dir, agent, launch } = parseWorkerArgs(args),
    swarm = new Swarm(dir, agent);
  const { a, r } = await admit(swarm, launch);
  const pi = await sdk();
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: r.cwd,
    agentDir: pi.getAgentDir(),
    additionalExtensionPaths: [
      fileURLToPath(new URL("./index.ts", import.meta.url)),
    ],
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
          e.type === "custom_message" && e.customType === "pi-swarm-assignment",
      );
    if (!boot) {
      await admit(swarm, launch);
      await session.sendCustomMessage(
        {
          customType: "pi-swarm-assignment",
          content: `Your assignment:\n${a.assignment}\nReport results to your current parent using send_message. Then idle for messages.`,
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
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const args = process.argv.slice(2);
  (process.env.PI_SWARM_CHILD ? runNode(args) : supervise(args)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
