// @ts-nocheck — runtime modules are exercised by the Node test suite.
import { fs } from "./filesystem.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { Swarm } from "./core.ts";
import {
  atomic,
  json,
  optional,
  record,
  envelope,
  id,
  uuid,
  host,
  processScope,
  VERSION,
  CODE_EXTENSION,
  assert,
  inside,
  claim,
  recoverDeadClaim,
  outcomeRecord,
} from "./storage.ts";
import { mappedNamespace, checkArtifacts } from "./config.ts";
import { localRuntime } from "./pi-runtime.ts";
import { postNotice } from "./messaging.ts";
export function deadlineFor(
  controls,
  wallNow,
  monotonicNow,
  previous = Infinity,
) {
  return controls.reduce(
    (deadline, c) =>
      Math.min(
        deadline,
        monotonicNow +
          Math.max(
            0,
            (c.mode === "immediate" ? wallNow : c.deadline) - wallNow,
          ),
      ),
    previous,
  );
}
export const workerPath = fileURLToPath(
  new URL(
    CODE_EXTENSION === ".js" ? "./worker.mjs" : "./dist/worker.mjs",
    import.meta.url,
  ),
);
export function parseWorkerArgs(args) {
  const allowed = [
    "--swarm-node",
    "--swarm-dir",
    "--swarm-agent-id",
    "--swarm-launch-id",
  ];
  const values = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    assert(
      allowed.includes(k) && !Object.hasOwn(values, k),
      `Unknown/duplicate worker argument: ${k}`,
    );
    if (k === "--swarm-node") values[k] = true;
    else {
      assert(args[i + 1] && !args[i + 1].startsWith("--"), `Missing ${k}`);
      values[k] = args[++i];
    }
  }
  assert(
    allowed.every((k) => Object.hasOwn(values, k)),
    "All four swarm-node flags required",
  );
  assert(
    values["--swarm-dir"].startsWith("/"),
    "Absolute swarm directory required",
  );
  return {
    dir: values["--swarm-dir"],
    agent: id(values["--swarm-agent-id"]),
    launch: id(values["--swarm-launch-id"]),
  };
}
export function workerArgs(dir, agent, launch) {
  return [
    "--swarm-node",
    "--swarm-dir",
    dir,
    "--swarm-agent-id",
    id(agent),
    "--swarm-launch-id",
    id(launch),
  ];
}
export async function admit(swarm, launch) {
  const s = await swarm.state(),
    a = s.agents[swarm.actor];
  assert(a && a.agent_id !== s.root, "Not a worker");
  const r = envelope(
    await json(swarm.path("launches", id(launch), "request.json")),
    "launch",
    [
      "launch_id",
      "agent_id",
      "owner",
      "location",
      "config_revision",
      "epoch",
      "generation",
      "protocol_version",
      "implementation_version",
      "session_ref",
      "cwd",
      "model",
      "thinking",
      "worker_args",
      "supervision_protocol",
      "process_scope",
    ],
  );
  assert(
    r.launch_id === launch &&
      r.agent_id === swarm.actor &&
      a.launch_id === launch &&
      a.generation === r.generation &&
      r.epoch === s.epoch,
    "Stale/wrong launch or generation",
  );
  const outcome = await optional(
    swarm.path("launches", launch, "outcome.json"),
  );
  if (outcome) outcomeRecord(outcome, launch);
  assert(
    !outcome || !["exited", "failed", "canceled"].includes(outcome.state),
    "Launch already completed",
  );
  assert(
    ["submitting", "queued", "starting", "running", "idle"].includes(
      a.execution,
    ),
    "Launch not active",
  );
  assert(
    r.protocol_version === 1 && typeof r.implementation_version === "string",
    "Launch protocol mismatch: this node supports protocol 1",
  );
  assert(a.participation === "participating", "Retired worker");
  await swarm.ensureStart(s);
  await fs.access(inside(swarm.dir, r.session_ref));
  const cfg = envelope(
    await json(
      swarm.path("config", "revisions", `${id(r.config_revision)}.json`),
    ),
    "config",
  );
  assert(cfg.launchLocations[r.location], "Missing pinned launch location");
  return { s, a, r, cfg };
}
async function exec(argv, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(argv[0], [...argv.slice(1), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "",
      err = "";
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error("Adapter timeout; submission/cancellation unconfirmed"));
    }, 10000);
    p.stdout.on("data", (x) => {
      out += x;
      if (out.length > 1048576) p.kill("SIGKILL");
    });
    p.stderr.on("data", (x) => (err = (err + x).slice(-1048576)));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Adapter exit ${code}: ${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e);
      }
    });
  });
}
export async function serviceLaunches(swarm) {
  await swarm.refreshConfig();
  const before = await swarm.state();
  for (const a of Object.values(before.agents))
    if (
      a.agent_id !== before.root &&
      a.launch_owner_agent_id === swarm.actor &&
      a.execution === "exited" &&
      a.participation === "participating" &&
      !(await swarm.blocked(before, a.agent_id)) &&
      (await swarm.pending(a.agent_id)).length
    ) {
      await swarm.transaction(async (s) => {
        const current = s.agents[a.agent_id];
        if (
          current.execution === "exited" &&
          !(await swarm.blocked(s, a.agent_id))
        )
          current.execution = "needs_launch";
        return null;
      });
    }
  const initial = await swarm.state();
  for (const a of Object.values(initial.agents).filter(
    (a) =>
      a.agent_id !== initial.root && a.launch_owner_agent_id === swarm.actor,
  )) {
    const s = await swarm.state();
    if (
      (await swarm.blocked(s, a.agent_id)) ||
      a.participation !== "participating"
    )
      continue;
    if (a.execution !== "needs_launch") continue;
    try {
      await fs.access(swarm.path("agents", a.agent_id, "runtime", "owner"));
      continue;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (a.launch_host !== host) continue; // never reinterpret host-bound owner placement
    const aid = a.agent_id;
    let attempt;
    try {
      attempt = await swarm.transaction(async (s) => {
        const a = s.agents[aid];
        if (
          a.execution !== "needs_launch" ||
          (await swarm.blocked(s, a.agent_id))
        )
          return null;
        const cfg = await swarm.config(s),
          loc = cfg.launchLocations[a.launch_location];
        assert(loc, "Missing location");
        let local;
        if (loc.type === "local") {
          assert(a.launch_host === host, "self belongs to another host");
          await fs.access(workerPath, fs.constants.R_OK);
          local = await localRuntime({
            packageDir: swarm.piPackageDir,
            agentDir: swarm.configAgentDir,
          });
        }
        a.generation++;
        a.launch_id = uuid();
        a.execution = "submitting";
        const r = record("launch", {
          launch_id: a.launch_id,
          agent_id: a.agent_id,
          owner: swarm.actor,
          location: a.launch_location,
          config_revision: s.config_revision,
          epoch: s.epoch,
          generation: a.generation,
          protocol_version: 1,
          implementation_version: VERSION,
          session_ref: a.session_ref,
          cwd: a.cwd,
          model: a.model ?? null,
          thinking: a.thinking ?? "medium",
          supervision_protocol: 1,
          process_scope: processScope,
          worker_args: workerArgs(
            mappedNamespace(cfg, swarm.dir, loc),
            a.agent_id,
            a.launch_id,
          ),
        });
        await atomic(swarm.path("launches", a.launch_id, "request.json"), r, {
          exclusive: true,
        });
        return { r, loc, local };
      });
    } catch (e) {
      await atomic(
        swarm.path("agents", aid, "runtime", "launch-error.json"),
        record("launch_error", {
          agent_id: aid,
          error: e.message,
          observed_at: Date.now(),
        }),
      );
      for (const observer of new Set(
        [
          a.forked_from_agent_id,
          a.parent_agent_id,
          a.launch_owner_agent_id,
        ].filter(Boolean),
      ))
        await postNotice(swarm, {
          key: `launch-preflight:${aid}:${e.message}:${observer}`,
          agent_id: observer,
          content: `Subagent ${a.name} (${aid}) could not start: ${e.message}. Launch is not confirmed. Correct the runtime/adapter setup and retry.`,
          details: { agent_id: aid, phase: "launch preflight" },
        });
      continue;
    }
    if (!attempt) continue;
    const { r, loc, local } = attempt;
    // Durable submitting state means an interrupted submit is never blindly retried.
    let spawned = false;
    try {
      await swarm.ensureStart(await swarm.state(), r.agent_id);
      let outcome;
      if (loc.type === "local") {
        const log = await fs.open(
          swarm.path("launches", r.launch_id, "worker.log"),
          "a",
          0o600,
        );
        const p = spawn(local.node, [workerPath, ...r.worker_args], {
          detached: true,
          stdio: ["ignore", log.fd, log.fd],
          cwd: r.cwd,
          env: {
            ...process.env,
            PI_SWARM_SDK_DIR: local.package_dir,
            ...(swarm.configAgentDir
              ? { PI_CODING_AGENT_DIR: swarm.configAgentDir }
              : {}),
          },
        });
        await new Promise((resolve, reject) => {
          p.once("spawn", resolve);
          p.once("error", reject);
        });
        spawned = true;
        p.unref();
        await log.close();
        await fs.rm(swarm.path("agents", aid, "runtime", "launch-error.json"), {
          force: true,
        });
        outcome = record("outcome", {
          launch_id: r.launch_id,
          state: "queued",
          handle: String(p.pid),
          observed_at: Date.now(),
        });
      } else {
        await checkArtifacts(loc, "submit");
        const result = await exec(loc.submit, [
          "--request",
          swarm.path("launches", r.launch_id, "request.json"),
          "--",
          ...r.worker_args,
        ]);
        assert(
          result.launch_id === r.launch_id &&
            typeof result.handle === "string" &&
            result.state === "queued",
          "Malformed submit result",
        );
        outcome = record("outcome", { ...result, observed_at: Date.now() });
      }
      // Wrapper may already have recorded running/exited. Do not overwrite it.
      try {
        await atomic(
          swarm.path("launches", r.launch_id, "submission.json"),
          outcome,
          { exclusive: true },
        );
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      await swarm.transaction((s) => {
        const a = s.agents[r.agent_id];
        if (a.launch_id === r.launch_id && a.execution === "submitting")
          a.execution = "queued";
        return null;
      });
    } catch (e) {
      // Before a local subprocess exists there is no unknown scheduler job.
      if (loc.type === "local" && !spawned) {
        await atomic(
          swarm.path("launches", r.launch_id, "outcome.json"),
          record("outcome", {
            launch_id: r.launch_id,
            state: "failed",
            error: String(e),
            observed_at: Date.now(),
          }),
        );
      }
      await atomic(
        swarm.path("launches", r.launch_id, "submission.json"),
        record("outcome", {
          launch_id: r.launch_id,
          state: "unknown",
          error: String(e),
          observed_at: Date.now(),
        }),
      );
      await swarm.transaction((s) => {
        const a = s.agents[r.agent_id];
        if (a.launch_id === r.launch_id) {
          a.execution = "unknown";
          a.error = String(e);
        }
        return null;
      });
    }
  }
}
// Script cancellation is requested only by its recorded capable owner, pinned to
// the original adapter. Acceptance alone never releases a runtime claim.
export async function serviceStops(
  swarm,
  onError: (e: any, agent?: string) => void = (e) => {
    throw e;
  },
) {
  const s = await swarm.state();
  for (const a of Object.values(s.agents)) {
    if (
      a.agent_id === s.root ||
      a.launch_owner_agent_id !== swarm.actor ||
      a.launch_host !== host ||
      !a.launch_id
    )
      continue;
    try {
      const terminal = await optional(
        swarm.path("launches", a.launch_id, "outcome.json"),
      );
      if (
        terminal &&
        ["exited", "failed", "canceled"].includes(
          outcomeRecord(terminal, a.launch_id).state,
        )
      )
        continue;
      const controls = await swarm.controls(s, a.agent_id);
      if (!controls.length && a.participation === "participating") continue;
      if (
        controls.length &&
        !controls.some(
          (c) => c.mode === "immediate" || c.deadline <= Date.now(),
        )
      )
        continue;
      const r = await json(swarm.path("launches", a.launch_id, "request.json")),
        cfg = await json(
          swarm.path("config", "revisions", `${r.config_revision}.json`),
        ),
        loc = cfg.launchLocations[r.location];
      if (
        loc.type !== "script" ||
        !loc.cancel ||
        (await optional(swarm.path("launches", a.launch_id, "cancel.json")))
      )
        continue;
      const release = await claim(
        swarm.path("launches", a.launch_id, "cancel-lock"),
        { actor: swarm.actor },
        50,
      );
      try {
        if (await optional(swarm.path("launches", a.launch_id, "cancel.json")))
          continue;
        await checkArtifacts(loc, "cancel");
        const result = await exec(loc.cancel, [
          "--request",
          swarm.path("launches", a.launch_id, "request.json"),
        ]);
        await atomic(
          swarm.path("launches", a.launch_id, "cancel.json"),
          record("cancel", {
            result,
            observed_at: Date.now(),
            state: "unconfirmed",
          }),
        );
      } finally {
        await release();
      }
    } catch (e) {
      onError(e, a.agent_id);
    }
  }
}
export async function serviceJobs(
  swarm,
  onError: (e: any, agent?: string) => void = (e) => {
    throw e;
  },
) {
  const s = await swarm.state();
  for (const a of Object.values(s.agents)) {
    if (
      a.launch_owner_agent_id !== swarm.actor ||
      a.launch_host !== host ||
      !a.launch_id
    )
      continue;
    try {
      const prior = await optional(
        swarm.path("launches", a.launch_id, "outcome.json"),
      );
      if (prior) outcomeRecord(prior, a.launch_id);
      if (prior && ["exited", "failed", "canceled"].includes(prior.state))
        continue;
      const r = await json(swarm.path("launches", a.launch_id, "request.json")),
        cfg = await json(
          swarm.path("config", "revisions", `${r.config_revision}.json`),
        ),
        loc = cfg.launchLocations[r.location];
      if (loc.type === "local") {
        await reconcileLocalLaunch(swarm, a, r);
        continue;
      }
      if (!loc.query) continue;
      await checkArtifacts(loc, "query");
      const result = await exec(loc.query, [
        "--request",
        swarm.path("launches", a.launch_id, "request.json"),
      ]);
      assert(
        result.launch_id === a.launch_id &&
          [
            "queued",
            "running",
            "completed",
            "failed",
            "preempted",
            "canceled",
            "unknown",
          ].includes(result.state),
        "Malformed query result",
      );
      await atomic(
        swarm.path("launches", a.launch_id, "query.json"),
        record("query", { result, observed_at: Date.now() }),
      );
      if (
        ["completed", "failed", "preempted", "canceled"].includes(result.state)
      ) {
        try {
          await fs.access(swarm.path("agents", a.agent_id, "runtime", "owner"));
          continue;
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        await atomic(
          swarm.path("launches", a.launch_id, "outcome.json"),
          record("outcome", {
            launch_id: a.launch_id,
            state: "exited",
            scheduler_state: result.state,
            observed_at: Date.now(),
          }),
        );
      }
    } catch (e) {
      onError(e, a.agent_id);
    }
  }
}
export async function reconcileLocalLaunch(swarm, a, request) {
  if (
    request.supervision_protocol !== 1 ||
    a.launch_host !== host ||
    !processScope ||
    request.process_scope !== processScope
  )
    return false;
  const submission = await optional(
    swarm.path("launches", a.launch_id, "submission.json"),
  );
  const pid = Number(submission?.handle);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code !== "ESRCH") return false;
  }
  // This marker is durably published BEFORE spawning the Pi child. Never infer
  // that a session writer is gone merely from the supervisor PID disappearing.
  if (await optional(swarm.path("launches", a.launch_id, "admission.json")))
    return false;
  const ownerPath = swarm.path("agents", a.agent_id, "runtime", "owner");
  const owner = await optional(join(ownerPath, "owner.json"));
  if (
    owner &&
    !(await recoverDeadClaim(ownerPath, { pid, launch_id: a.launch_id }))
  )
    return false;
  try {
    await fs.access(ownerPath);
    return false;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  await atomic(
    swarm.path("launches", a.launch_id, "outcome.json"),
    record("outcome", {
      launch_id: a.launch_id,
      state: "failed",
      error: "Confirmed local supervisor exit before child admission",
      observed_at: Date.now(),
    }),
  );
  return true;
}
export async function claimRuntime(swarm, launch) {
  await admit(swarm, launch);
  const release = await claim(
    swarm.path("agents", swarm.actor, "runtime", "owner"),
    { actor: swarm.actor, launch_id: launch, implementation_version: VERSION },
    50,
  );
  try {
    await admit(swarm, launch);
    return release;
  } catch (e) {
    await release();
    throw e;
  }
}
