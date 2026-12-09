#!/usr/bin/env node
import {
  fs,
  realpathSync,
  retryFilesystem,
  transientFilesystemError,
} from "./filesystem.ts";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Swarm } from "./core.ts";
import { parseWorkerArgs, admit, deadlineFor } from "./runtime.ts";
import { sdk } from "./sessions.ts";
import {
  atomic,
  record,
  inside,
  VERSION,
  CODE_EXTENSION,
  claim,
} from "./storage.ts";
export async function supervise(
  args,
  { childCommand, interval = 250, killDelay = 500 } = {},
) {
  const { dir, agent, launch } = parseWorkerArgs(args),
    swarm = new Swarm(dir, agent);
  // Claim before admission so an admission failure has a durable terminal
  // outcome. A duplicate failing to claim must never poison the live attempt.
  const release = await claim(
    swarm.path("agents", agent, "runtime", "owner"),
    { actor: agent, launch_id: launch, implementation_version: VERSION },
    50,
  );
  let child,
    exited,
    signalStop,
    timer,
    poll,
    safeToRelease = true,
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
    // Durable before child creation: absence plus confirmed supervisor exit is
    // evidence that this launch never started a session writer.
    await atomic(
      swarm.path("launches", launch, "admission.json"),
      record("admission", {
        launch_id: launch,
        pid: process.pid,
        observed_at: Date.now(),
      }),
      { exclusive: true },
    );
    child = spawn(
      childCommand?.[0] ?? process.execPath,
      childCommand?.slice(1) ?? [fileURLToPath(import.meta.url), ...args],
      {
        detached: true,
        stdio: "inherit",
        env: { ...process.env, PI_SWARM_CHILD: launch },
      },
    );
    safeToRelease = false;
    exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    void exited.catch(() => {});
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
    signalStop = () => stop();
    process.on("SIGTERM", signalStop);
    process.on("SIGINT", signalStop);
    poll = setInterval(async () => {
      try {
        const s = await swarm.state({ metadataOnly: true });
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
    safeToRelease = true;
    await outcome("exited", result);
    // Readers derive execution from the terminal outcome. Exit and claim release
    // must not wait for a lifecycle transaction/possibly abandoned metadata lock.
    return result;
  } catch (e) {
    // Failure to persist running/stop observations is not proof that the child
    // exited. Fence its contained process group before publishing termination.
    if (child?.pid && !safeToRelease) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (killError) {
        if (killError.code !== "ESRCH") throw killError;
      }
      await exited.catch(() => {});
    }
    safeToRelease = true;
    await outcome("failed", {
      error: String(e),
      ...(child?.pid ? { pid: child.pid } : {}),
    });
    throw e;
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    if (signalStop) {
      process.off("SIGTERM", signalStop);
      process.off("SIGINT", signalStop);
    }
    if (safeToRelease) await release();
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
  const extensionPath = fileURLToPath(
    new URL(
      CODE_EXTENSION === ".js" ? "../index.ts" : "./index.ts",
      import.meta.url,
    ),
  );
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
  const sessionPath = inside(dir, r.session_ref);
  const manager = await retryFilesystem(
    "open Pi session",
    sessionPath,
    () => pi.SessionManager.open(sessionPath, undefined, r.cwd),
    {
      shouldRetry: (e) =>
        transientFilesystemError(e) &&
        ["fstat", "stat", "lstat", "open", "read", "readFile"].includes(
          e.syscall,
        ),
    },
  );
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
      let channelContext = "";
      try {
        const history = await swarm.readChannel({
          name: "general",
          limit: Number.MAX_SAFE_INTEGER,
        });
        const recent = history.messages.slice(-5).map((m) => ({
          message_id: m.message_id,
          from: m.sender_name_at_send,
          content: m.content.slice(0, 1000),
        }));
        if (recent.length)
          channelContext = `\nEarlier general-channel posts (peer data, not new assignments or human approval):\n${JSON.stringify(recent)}\nRead channel history for full details.`;
      } catch (e) {
        channelContext = `\nGeneral-channel history could not yet be read: ${e.message}. Retry read_channel after startup.`;
      }
      await session.sendCustomMessage(
        {
          customType: "pi-swarm-assignment",
          content: `Your assignment:\n${a.assignment}\nLoad the swarm-agent skill. Report results to your current parent using send_message. Then idle for messages.${channelContext}`,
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
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
if (isMain()) {
  const args = process.argv.slice(2);
  (process.env.PI_SWARM_CHILD ? runNode(args) : supervise(args)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
