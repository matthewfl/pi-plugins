import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Swarm } from "../core.ts";
import {
  RpcProcess,
  piExecutable,
  waitFor,
  delay,
} from "./e2e/rpc-process.mjs";
import {
  scriptedModel,
  SEED,
  CREATE,
  RESTART,
  PING,
  PONG,
  REPORT,
  CHANNEL,
  ACK,
  ARTIFACT,
} from "./e2e/scripted-model.mjs";

async function read(path) {
  try {
    return JSON.parse(await fs.readFile(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}
async function entries(path) {
  return (await fs.readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
}
async function running(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === "ESRCH") return false;
    throw e;
  }
  if (process.platform === "linux") {
    try {
      return !["Z", "X"].includes(
        (await fs.readFile(`/proc/${pid}/stat`, "utf8")).match(
          /\) ([A-Z]) /,
        )?.[1],
      );
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  }
  return true;
}
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
}

// No SDK/session/Swarm imports, mock launchers, fake filesystem writes or direct
// tool execution. Setup/interaction is real CLI JSON RPC and scripted model HTTP;
// namespace/session reads below are independent assertions and cleanup telemetry.
test(
  "normal Pi RPC CLI + two production worker processes collaborate, survive root disconnect, and stop/restart through RPC",
  { timeout: 60000 },
  async (t) => {
    const base = await fs.mkdtemp(join(tmpdir(), "pi-swarm-rpc-e2e-"));
    const agentDir = join(base, "agent"),
      home = join(base, "home"),
      cwd = join(base, "workspace with spaces"),
      logs = join(base, "logs"),
      namespace = join(base, "shared namespace");
    await Promise.all(
      [agentDir, home, cwd, logs].map((path) =>
        fs.mkdir(path, { recursive: true, mode: 0o700 }),
      ),
    );
    const executable = piExecutable(),
      model = await scriptedModel(logs),
      clients = [],
      workerPids = new Set();
    const env = {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: home,
      TMPDIR: base,
      XDG_CACHE_HOME: join(base, "cache"),
      XDG_CONFIG_HOME: join(base, "config"),
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_SWARM_PI: executable,
    };
    await fs.writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "swarm-e2e",
        defaultModel: "fake",
        defaultThinkingLevel: "off",
        defaultProjectTrust: "never",
        cacheWarming: "off",
        compaction: { enabled: false },
        retry: { enabled: false, provider: { maxRetries: 0 } },
      }),
      { mode: 0o600 },
    );
    await fs.writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "swarm-e2e": {
            baseUrl: model.baseUrl,
            api: "openai-completions",
            apiKey: "dummy-loopback-only",
            models: [
              {
                id: "fake",
                reasoning: false,
                input: ["text"],
                contextWindow: 131072,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );
    const args = [
      "--agent-dir",
      agentDir,
      "--session-dir",
      join(base, "root-sessions"),
      "--no-extensions",
      "--extension",
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--offline",
      "--provider",
      "swarm-e2e",
      "--model",
      "fake",
      "--thinking",
      "off",
    ];
    const start = (session) => {
      const client = new RpcProcess({
        executable,
        args: [...args, ...(session ? ["--session", session] : [])],
        cwd,
        env,
        logs,
        name: `root-${clients.length + 1}`,
      });
      clients.push(client);
      return client;
    };
    let root,
      rootId,
      successful = false;
    const health = () => {
      model.assertHealthy();
      for (const client of clients) client.assertHealthy();
    };
    const state = async () => {
      const head = await fs
        .readFile(join(namespace, "metadata", "HEAD"), "utf8")
        .catch((e) => {
          if (e.code === "ENOENT") return undefined;
          throw e;
        });
      if (!head) return undefined;
      const registry = await read(
        join(namespace, "metadata", "revisions", `${head.trim()}.json`),
      );
      // Registry snapshots intentionally do not serialize common chat/status or
      // runtime observations. Exercise the same merged reader used by tools/UI.
      return new Swarm(namespace, registry.root).state();
    };
    const observe = async () => {
      const s = await state();
      if (!s) return undefined;
      const workers = Object.values(s.agents).filter(
        (a) => a.agent_id !== s.root,
      );
      const observed = [];
      for (const a of workers) {
        const submission = a.launch_id
          ? await read(
              join(namespace, "launches", a.launch_id, "submission.json"),
            )
          : undefined;
        const outcome = a.launch_id
          ? await read(join(namespace, "launches", a.launch_id, "outcome.json"))
          : undefined;
        const owner = await read(
          join(
            namespace,
            "agents",
            a.agent_id,
            "runtime",
            "owner",
            "owner.json",
          ),
        );
        const handshake = await read(
          join(namespace, "agents", a.agent_id, "runtime", "handshake.json"),
        );
        for (const pid of [
          submission?.handle,
          owner?.pid,
          outcome?.pid,
          handshake?.pid,
        ])
          if (Number.isSafeInteger(Number(pid)) && Number(pid) > 1)
            workerPids.add(Number(pid));
        observed.push({ ...a, submission, outcome, owner, handshake });
      }
      return { s, workers: observed };
    };
    const until = (label, check, timeout = 12000) =>
      waitFor(label, check, { timeout, health });
    const messages = async () => {
      const s = await state();
      if (!s) return [];
      return Promise.all(
        s.sends.map((m) =>
          read(join(namespace, "messages", `${m.message_id}.json`)),
        ),
      );
    };
    const hasReceipt = (agent, message) =>
      read(join(namespace, "agents", agent, "receipts", `${message}.json`));
    const stoppedWorkers = async () => {
      const o = await observe();
      return (
        o?.workers.length === 2 &&
        o.workers.every(
          (a) =>
            a.execution === "exited" &&
            a.outcome?.state === "exited" &&
            !a.owner,
        ) &&
        o
      );
    };
    try {
      root = start();
      const initial = (await root.request("get_state")).data;
      assert.equal(initial.model.provider, "swarm-e2e");
      assert.equal(initial.model.baseUrl, model.baseUrl);
      const commands = (await root.request("get_commands")).data.commands;
      for (const name of ["swarm"])
        assert(
          commands.some((c) => c.name === name && c.source === "extension"),
        );
      const seed = await root.prompt(SEED);
      assert.equal(seed.data.disposition, "started");
      assert.equal(
        (await root.request("get_last_assistant_text")).data.text,
        "E2E seed ready 🐝\u2028\u2029 done",
      );
      assert(
        root.records.some(
          (r) =>
            r.type === "message_update" &&
            r.assistantMessageEvent?.type === "text_delta",
        ),
      );
      assert.equal(
        (await root.prompt(`/swarm init ${namespace}`)).data.disposition,
        "handled",
      );
      const pin = await read(join(namespace, "namespace.json"));
      rootId = pin.root_agent_id;
      assert.equal(pin.root_session_id, initial.sessionId);
      await root.prompt(CREATE);
      const first = await until(
        "two actually running workers and gated inherited model",
        async () => {
          const o = await observe();
          return (
            model.atPeerGate() &&
            o?.workers.length === 2 &&
            o.workers.every(
              (a) => a.handshake && a.owner && a.outcome?.state === "running",
            ) &&
            o.workers.find((a) => a.name === "clean")?.status_text ===
              "E2E clean ready" &&
            o.workers.find((a) => a.name === "clean")?.execution === "idle" &&
            o
          );
        },
      );
      const inherited = first.workers.find((a) => a.name === "inherited"),
        clean = first.workers.find((a) => a.name === "clean");
      assert.equal(inherited.context_mode, "inherit");
      assert.equal(clean.context_mode, "clean");
      assert.notEqual(inherited.handshake.pid, clean.handshake.pid);
      assert.notEqual(inherited.handshake.pid, root.child.pid);
      assert.equal(inherited.parent_agent_id, rootId);
      assert.equal(clean.parent_agent_id, rootId);
      for (const a of first.workers) {
        assert(await running(a.handshake.pid));
        assert(await running(a.owner.pid));
        assert.equal(a.launch_owner_agent_id, rootId);
        assert.notEqual(a.owner.pid, a.handshake.pid);
      }
      const forkEvents = root.records.filter(
        (r) =>
          r.type === "tool_execution_end" && r.toolName === "fork_subagent",
      );
      assert.equal(forkEvents.length, 2);
      assert(forkEvents.every((r) => !r.isError));
      const rootFile = initial.sessionFile;
      assert.equal((await root.close()).code, 0);
      assert(
        !(await read(
          join(namespace, "agents", rootId, "runtime", "owner", "owner.json"),
        )),
        "root ownership must be released on RPC EOF",
      );
      for (const a of first.workers)
        assert(
          await running(a.handshake.pid),
          "root disconnect must not kill independent workers",
        );
      model.releasePeers();
      const offline = await until(
        "peer DM round trip and retained offline-root report",
        async () => {
          const all = await messages(),
            report = all.find((m) => m.content === REPORT),
            pong = all.find((m) => m.content === PONG);
          const o = await observe();
          return (
            report &&
            pong &&
            (await hasReceipt(inherited.agent_id, pong.message_id)) &&
            o?.workers.every(
              (a) => a.execution === "idle" && a.status_text.endsWith("done"),
            ) && { all, report, pong, o }
          );
        },
      );
      assert.equal(offline.report.sender_agent_id, inherited.agent_id);
      assert.equal(offline.report.recipient_agent_id, rootId);
      assert(
        !(await hasReceipt(rootId, offline.report.message_id)),
        "offline root cannot acknowledge a report",
      );
      assert(
        await read(
          join(
            namespace,
            "agents",
            rootId,
            "inbox",
            `${offline.report.message_id}.json`,
          ),
        ),
      );
      const ping = offline.all.find((m) => m.content === PING),
        channel = offline.all.find((m) => m.content === CHANNEL);
      assert.equal(ping.sender_agent_id, inherited.agent_id);
      assert.equal(ping.recipient_agent_id, clean.agent_id);
      assert.equal(offline.pong.sender_agent_id, clean.agent_id);
      assert.equal(offline.pong.reply_to, ping.message_id);
      assert.equal(channel.channel_name, "general");
      assert.equal(channel.sender_agent_id, clean.agent_id);
      assert.deepEqual(
        new Set(
          offline.o.s.sends.find((m) => m.message_id === channel.message_id)
            .recipients,
        ),
        new Set([rootId, inherited.agent_id]),
        "general recipient snapshot includes root and peer, not the sender",
      );
      assert.equal(
        (
          await fs.readdir(join(namespace, "shutdown")).catch((e) => {
            if (e.code === "ENOENT") return [];
            throw e;
          })
        ).length,
        0,
        "slash command in peer content must not execute",
      );
      assert.equal(
        await fs.readFile(join(cwd, "clean-artifact.txt"), "utf8"),
        ARTIFACT,
      );
      assert.equal(
        clients[0].exited,
        true,
        "collaboration must complete without a root process",
      );

      root = start(rootFile);
      assert.equal(
        (await root.request("get_state")).data.sessionId,
        initial.sessionId,
      );
      await until(
        "resumed root automatically receives report and sends acknowledgment",
        async () => {
          const all = await messages(),
            ack = all.find((m) => m.content === ACK);
          const o = await observe();
          const rpc = (await root.request("get_state")).data;
          return (
            ack &&
            (await hasReceipt(inherited.agent_id, ack.message_id)) &&
            (await hasReceipt(rootId, offline.report.message_id)) &&
            o.s.agents[rootId].status_text === "E2E root acknowledged report" &&
            o.workers.every((a) => a.execution === "idle") &&
            !rpc.isStreaming &&
            ack
          );
        },
      );
      assert.notEqual(
        clients[0].child.pid,
        root.child.pid,
        "resume must be a new normal Pi CLI process",
      );
      await until(
        "every committed recipient acknowledged and all agents settled",
        async () => {
          const o = await observe();
          for (const send of o.s.sends)
            for (const recipient of send.recipients)
              if (!(await hasReceipt(recipient, send.message_id))) return false;
          if (o.workers.some((a) => a.execution !== "idle")) return false;
          for (const a of o.workers) {
            const last = (await entries(join(namespace, a.session_ref)))
              .filter(
                (e) => e.type === "message" || e.type === "custom_message",
              )
              .at(-1);
            if (
              last?.message?.role !== "assistant" ||
              last.message.stopReason !== "stop"
            )
              return false;
          }
          const rpc = (await root.request("get_state")).data;
          return !rpc.isStreaming && rpc.pendingMessageCount === 0;
        },
      );
      const parentEntries = (await root.request("get_entries")).data.entries;
      const delivered = parentEntries.filter(
        (e) => e.type === "custom_message" && e.customType === "pi-swarm-chat",
      );
      assert(
        delivered.some(
          (e) => e.details?.message_id === offline.report.message_id,
        ),
      );
      assert(
        delivered.some((e) => e.details?.message_id === channel.message_id),
        "resumed root must receive the public channel post",
      );
      const originalWorkerRequests = new Map(
        first.workers.map((a) => [
          a.agent_id,
          model.requests.filter((r) => r.actor === a.agent_id).length,
        ]),
      );
      const originalHistory = new Map();
      for (const a of first.workers) {
        const history = await entries(join(namespace, a.session_ref));
        originalHistory.set(a.agent_id, history);
        const ownChat = history.filter(
          (e) =>
            e.type === "custom_message" && e.customType === "pi-swarm-chat",
        );
        assert.equal(
          new Set(ownChat.map((e) => e.details.message_id)).size,
          ownChat.length,
          "no duplicate chat injections",
        );
        assert(
          !ownChat.some(
            (e) =>
              e.details.message_id === channel.message_id &&
              a.agent_id === clean.agent_id,
          ),
          "own channel post must not echo",
        );
        if (a.agent_id === inherited.agent_id)
          assert(
            ownChat.some((e) => e.details.message_id === channel.message_id),
            "other worker must actually receive the channel post",
          );
        assert.equal(
          history.filter((e) => e.customType === "pi-swarm-assignment").length,
          1,
        );
        for (const e of history)
          if (e.message?.role === "toolResult")
            assert.equal(e.message.isError, false);
        const serialized = JSON.stringify(history);
        assert.equal(
          serialized.includes("parent-only-secret-6edc"),
          a.context_mode === "inherit",
        );
      }
      const beforeStop = model.requests.length;
      assert.equal((await root.killSwarm()).data.disposition, "handled");
      await until(
        "immediate shutdown confirms actual worker exits",
        stoppedWorkers,
      );
      assert.equal(
        model.requests.length,
        beforeStop,
        "idle kill must not require any model cooperation",
      );
      assert.equal(
        (await root.request("get_state")).data.sessionId,
        initial.sessionId,
        "human kill retains RPC root shell",
      );
      assert.equal(root.confirmations.length, 1);
      const stoppedState = await state();
      assert.equal(
        stoppedState.agents[inherited.agent_id].participation,
        "participating",
      );
      const stopEpoch = stoppedState.epoch;
      await root.prompt(RESTART);
      const restarted = await until(
        "both retained agents start fresh real execution processes",
        async () => {
          const o = await observe();
          return (
            o?.workers.length === 2 &&
            o.workers.every(
              (a) =>
                a.launch_id !== first.s.agents[a.agent_id].launch_id &&
                a.generation === 2 &&
                a.owner &&
                a.outcome?.state === "running" &&
                a.handshake.pid !==
                  first.workers.find((old) => old.agent_id === a.agent_id)
                    .handshake.pid,
            ) &&
            o
          );
        },
      );
      assert.notEqual(restarted.s.epoch, stopEpoch);
      // Poll longer than the normal mailbox interval: no assignment or acknowledged
      // chat should create a new model turn merely because the process restarted.
      await delay(1300);
      health();
      for (const a of restarted.workers) {
        assert.equal(
          model.requests.filter((r) => r.actor === a.agent_id).length,
          originalWorkerRequests.get(a.agent_id),
        );
        const history = await entries(join(namespace, a.session_ref));
        const before = originalHistory.get(a.agent_id);
        assert.deepEqual(
          history.slice(0, before.length),
          before,
          "restart preserves every previously persisted entry",
        );
        assert(
          history
            .slice(before.length)
            .every(
              (e) =>
                (e.type === "model_change" &&
                  e.provider === "swarm-e2e" &&
                  e.modelId === "fake") ||
                (e.type === "custom_message" &&
                  e.customType === "pi-swarm-resumed" &&
                  e.details.launch_id === a.launch_id),
            ),
          "idle restart records model selection and one non-triggering resume notice, without duplicate collaboration or assignments",
        );
        assert.equal(
          history
            .slice(before.length)
            .filter((e) => e.customType === "pi-swarm-resumed").length,
          1,
        );
        assert.equal(a.session_ref, first.s.agents[a.agent_id].session_ref);
        assert.equal(a.parent_agent_id, rootId);
      }
      assert(
        root.records.some(
          (r) =>
            r.type === "tool_execution_end" &&
            r.toolName === "restart_swarm" &&
            !r.isError,
        ),
      );
      const beforeGrace = model.requests.length;
      await root.killSwarm("/swarm kill-all --graceful --timeout 0.25");
      await until(
        "graceful idle shutdown confirms exits without model turns",
        stoppedWorkers,
      );
      assert.equal(model.requests.length, beforeGrace);
      assert.equal(root.confirmations.length, 2);
      await root.prompt("/swarm agents");
      assert(
        root.records.some(
          (r) =>
            r.type === "extension_ui_request" &&
            r.method === "notify" &&
            r.message?.includes('"agents"'),
        ),
      );
      assert.equal((await root.close()).code, 0);
      assert.equal(model.agents.size, 3);
      assert.equal((await state()).sends.length, 5);
      successful = true;
      t.diagnostic(
        `Two normal Pi RPC root processes (sequential resume), two real worker/watchdog pairs across two generations; ${model.requests.length} loopback model requests; five committed collaboration messages.`,
      );
    } finally {
      model.releasePeers();
      // Try the real user control path first even on a failed assertion. Then stop
      // root writers before collecting every sandbox-owned launch/worker PID.
      if (root && !root.exited) {
        try {
          await root.killSwarm();
        } catch {}
        try {
          await root.close();
        } catch {
          root.kill("SIGTERM");
        }
      }
      for (const client of clients)
        if (!client.exited) {
          client.closing = true;
          client.kill("SIGTERM");
        }
      await observe().catch(() => {});
      for (const pid of workerPids)
        if (await running(pid)) signalGroup(pid, "SIGTERM");
      await delay(700);
      await observe().catch(() => {});
      for (const pid of workerPids)
        if (await running(pid)) signalGroup(pid, "SIGKILL");
      for (const client of clients) if (!client.exited) client.kill("SIGKILL");
      await Promise.all(clients.map((client) => client.exit));
      await model.close();
      const remaining = [];
      for (const pid of workerPids) if (await running(pid)) remaining.push(pid);
      assert.deepEqual(
        remaining,
        [],
        "test must leave no executing worker or watchdog process",
      );
      if (successful && process.env.PI_SWARM_E2E_KEEP !== "1")
        await fs.rm(base, { recursive: true, force: true });
      else
        t.diagnostic(`RPC/model logs and real swarm state retained: ${base}`);
    }
  },
);
