// @ts-nocheck — runtime modules are exercised by the Node test suite.
import { fs } from "./filesystem.ts";
import { join, resolve } from "node:path";
import {
  atomic,
  json,
  optional,
  files,
  claim,
  envelope,
  record,
  uuid,
  id,
  assert,
  VERSION,
  host,
  digest,
  inside,
  outcomeRecord,
} from "./storage.ts";
import { resolveConfig } from "./config.ts";
export const channelName = (x) => {
  assert(
    typeof x === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(x),
    "Channel names: lowercase letters, digits, _ or -",
  );
  return x;
};
export class Swarm {
  constructor(dir, actor) {
    this.dir = resolve(dir);
    this.actor = id(actor);
  }
  path(...parts) {
    return join(this.dir, ...parts);
  }
  async pin() {
    const n = envelope(await json(this.path("namespace.json")), "namespace", [
      "protocol_version",
      "implementation_version",
      "root_agent_id",
      "root_session_id",
      "run_epoch",
      "upgrade_state",
      "chat_transport",
    ]);
    assert(
      n.protocol_version === 1 && typeof n.implementation_version === "string",
      "Swarm protocol/release mismatch: this node supports protocol 1",
    );
    assert(
      n.upgrade_state === "ready",
      `Swarm maintenance gate: ${n.upgrade_state}`,
    );
    assert(
      n.chat_transport === undefined || n.chat_transport === "append-v1",
      "Unsupported chat transport",
    );
    return n;
  }
  async upgradeTransport() {
    const n = await this.pin();
    const s = await this.state({ metadataOnly: true });
    this.root(s);
    if (n.chat_transport === "append-v1") return;
    for (const a of Object.values(s.agents)) {
      if (a.agent_id === s.root) continue;
      try {
        await fs.access(this.path("agents", a.agent_id, "runtime", "owner"));
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      throw new Error(
        "Stop and reconcile existing workers before activating append-v1 messaging; retained sessions need no namespace reset",
      );
    }
    await atomic(this.path("namespace.json"), {
      ...n,
      chat_transport: "append-v1",
    });
  }
  async state({ metadataOnly = false } = {}) {
    await this.pin();
    const head = (
      await fs.readFile(this.path("metadata", "HEAD"), "utf8")
    ).trim();
    id(head);
    const s = envelope(
      await json(this.path("metadata", "revisions", `${head}.json`)),
      "metadata",
      [
        "revision",
        "sequence",
        "epoch",
        "root",
        "agents",
        "channels",
        "sends",
        "operations",
        "config_revision",
        "restart_set",
        "latches",
        "released_controls",
        "released_shutdowns",
      ],
    );
    assert(
      s.revision === head &&
        Number.isSafeInteger(s.sequence) &&
        s.sequence >= 0 &&
        s.agents &&
        s.channels &&
        Array.isArray(s.sends) &&
        s.operations &&
        Array.isArray(s.latches) &&
        Array.isArray(s.released_controls) &&
        Array.isArray(s.released_shutdowns),
      "Malformed metadata",
    );
    id(s.epoch);
    id(s.root);
    assert(s.agents[s.root], "Missing root");
    for (const [key, a] of Object.entries(s.agents)) {
      assert(
        id(key) === a.agent_id &&
          ["participating", "retiring", "retired", "deleted"].includes(
            a.participation,
          ) &&
          [
            "creating",
            "needs_launch",
            "submitting",
            "queued",
            "starting",
            "running",
            "idle",
            "sleeping",
            "exited",
            "failed",
            "unknown",
          ].includes(a.execution) &&
          ["inherit", "clean"].includes(a.context_mode),
        "Unknown agent lifecycle/context enum",
      );
      assert(
        typeof a.status_text === "string" &&
          typeof a.assignment === "string" &&
          Number.isSafeInteger(a.generation),
        "Malformed agent",
      );
      inside(this.dir, a.session_ref);
    }
    for (const m of s.sends) {
      envelope(m, "send", [
        "operation_id",
        "message_id",
        "sequence",
        "recipients",
      ]);
      id(m.message_id);
      id(m.operation_id);
      assert(
        Number.isSafeInteger(m.sequence) && Array.isArray(m.recipients),
        "Malformed send",
      );
      for (const a of m.recipients)
        assert(s.agents[id(a)], "Unknown recipient");
    }
    if (metadataOnly) return s;
    // Immutable send commits and per-agent status are independent of metadata HEAD.
    // A crashed lifecycle writer cannot prevent mailbox progress.
    const commits = new Map();
    const orderedFiles = (await files(this.path("send-order"))).sort(
      (a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)),
    );
    for (const file of orderedFiles) {
      const c = envelope(
        await json(this.path("send-order", file)),
        "send_commit",
        [
          "manifest",
          "fingerprint",
          "retirements",
          "dm_recipient",
          "created_at",
        ],
      );
      const m = envelope(c.manifest, "send", [
        "operation_id",
        "message_id",
        "sequence",
        "recipients",
      ]);
      id(m.message_id);
      id(m.operation_id);
      assert(
        file === `${m.sequence}.json` &&
          Number.isSafeInteger(m.sequence) &&
          Array.isArray(m.recipients),
        "Malformed send commit",
      );
      for (const recipient of m.recipients)
        assert(s.agents[id(recipient)], "Unknown recipient");
      const prior = commits.get(m.message_id);
      if (prior) {
        assert(prior.fingerprint === c.fingerprint, "Conflicting send commits");
        continue;
      }
      commits.set(m.message_id, c);
      const existing = s.sends.findIndex((x) => x.message_id === m.message_id);
      if (existing < 0) s.sends.push(m);
      else s.sends[existing] = m;
    }
    s.sends.sort(
      (a, b) =>
        a.sequence - b.sequence || a.message_id.localeCompare(b.message_id),
    );
    Object.defineProperty(s, "sendCommits", { value: commits });
    for (const a of Object.values(s.agents)) {
      const status = await optional(
        this.path("agents", a.agent_id, "status.json"),
      );
      if (status) {
        envelope(status, "status", ["agent_id", "text", "updated_at"]);
        assert(
          status.agent_id === a.agent_id && typeof status.text === "string",
          "Malformed status",
        );
        a.status_text = status.text;
        a.status_updated_at = status.updated_at;
      }
      const activity = await optional(
        this.path("agents", a.agent_id, "runtime", "heartbeat.json"),
      );
      if (
        ["queued", "starting", "running", "idle"].includes(a.execution) &&
        activity &&
        (activity.launch_id ?? null) === (a.launch_id ?? null) &&
        ["idle", "running"].includes(activity.execution)
      )
        a.execution = activity.execution;
      if (a.launch_id) {
        const outcome = await optional(
          this.path("launches", a.launch_id, "outcome.json"),
        );
        if (outcome) {
          outcomeRecord(outcome, a.launch_id);
          if (
            a.execution !== "needs_launch" &&
            ["exited", "failed", "canceled"].includes(outcome.state)
          )
            a.execution =
              outcome.state === "failed" || (outcome.code && !outcome.signal)
                ? "failed"
                : "exited";
        }
      }
      for (const m of s.sends.filter((x) =>
        x.recipients.includes(a.agent_id),
      )) {
        const c = commits.get(m.message_id);
        if (!c) continue;
        if (c.dm_recipient) {
          a.last_dm_at = Math.max(a.last_dm_at ?? 0, c.created_at);
          if (
            a.participation === "retired" &&
            !(a.retired_dm_ids ?? []).includes(m.message_id) &&
            !(await this.blocked(s, a.agent_id))
          ) {
            a.participation = "participating";
            if (!s.channels.general.members.includes(a.agent_id))
              s.channels.general.members.push(a.agent_id);
          }
        } else if (a.retired_at && c.retirements[a.agent_id] !== a.retired_at) {
          a.suppressed_deliveries ??= [];
          if (!a.suppressed_deliveries.includes(m.message_id))
            a.suppressed_deliveries.push(m.message_id);
        }
      }
    }
    return s;
  }
  async transaction(fn, { operation, input } = {}) {
    await this.pin();
    const release = await claim(
      this.path("metadata", "lock"),
      {
        actor: this.actor,
      },
      2000,
      { recoverDeadLocal: true },
    );
    try {
      const s = await this.state();
      const key = operation ? digest(`${this.actor}:${operation}`) : undefined;
      if (key && s.operations[key]) {
        assert(
          s.operations[key].fingerprint === digest(input),
          "Operation ID reused with different input",
        );
        return s.operations[key].result;
      }
      assert(
        s.agents[this.actor] &&
          s.agents[this.actor].participation !== "deleted",
        "Unbound actor",
      );
      const result = await fn(s);
      if (key) s.operations[key] = { fingerprint: digest(input), result };
      await this.pin();
      s.sequence = Math.max(s.sequence, ...s.sends.map((x) => x.sequence)) + 1;
      s.revision = uuid();
      await atomic(
        this.path("metadata", "revisions", `${s.revision}.json`),
        s,
        { exclusive: true },
      );
      await atomic(this.path("metadata", "HEAD"), s.revision + "\n", {
        raw: true,
      });
      return result;
    } finally {
      await release();
    }
  }
  static async init({
    dir,
    actor = uuid(),
    sessionId,
    sessionPath,
    cwd,
    config,
  }) {
    dir = resolve(dir);
    id(actor);
    assert(
      typeof sessionId === "string" && typeof sessionPath === "string",
      "Persistent root session required",
    );
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const release = await claim(join(dir, ".init-lock"), { actor });
    try {
      const existing = await optional(join(dir, "namespace.json"));
      if (existing) {
        assert(
          existing.root_session_id === sessionId &&
            existing.root_agent_id === actor,
          "Namespace belongs to another root",
        );
        const swarm = new Swarm(dir, actor);
        await swarm.state();
        return swarm;
      }
      assert(
        !(await optional(join(dir, "metadata", "HEAD"))),
        "Partially initialized namespace requires inspection",
      );
      const epoch = uuid(),
        revision = uuid(),
        configId = uuid();
      const a = {
        agent_id: actor,
        name: "root",
        assignment: "",
        parent_agent_id: null,
        forked_from_agent_id: null,
        context_mode: "clean",
        status_text: "Root controller",
        status_updated_at: Date.now(),
        participation: "participating",
        execution: "running",
        session_ref: "agents/" + actor + "/session.jsonl",
        root_session_path: sessionPath,
        cwd,
        generation: 0,
        launch_location: "self",
        launch_owner_agent_id: actor,
        launch_host: host,
        launch_id: null,
      };
      const s = record("metadata", {
        revision,
        sequence: 0,
        epoch,
        root: actor,
        agents: { [actor]: a },
        channels: {
          general: {
            name: "general",
            description: "All participants",
            status: "",
            members: [actor],
          },
        },
        sends: [],
        operations: {},
        config_revision: configId,
        restart_set: [],
        latches: [],
        released_controls: [],
        released_shutdowns: [],
      });
      await atomic(
        join(dir, "config", "revisions", `${configId}.json`),
        config,
        { exclusive: true },
      );
      await atomic(join(dir, "metadata", "revisions", `${revision}.json`), s, {
        exclusive: true,
      });
      await atomic(join(dir, "metadata", "HEAD"), revision + "\n", {
        raw: true,
      });
      for (const folder of ["inbox", "receipts", "control", "runtime"])
        await fs.mkdir(join(dir, "agents", actor, folder), { recursive: true });
      try {
        await atomic(
          join(dir, "settings.json"),
          { swarm: {} },
          { exclusive: true },
        );
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      await atomic(
        join(dir, "namespace.json"),
        record("namespace", {
          protocol_version: 1,
          implementation_version: VERSION,
          root_agent_id: actor,
          root_session_id: sessionId,
          run_epoch: epoch,
          upgrade_state: "ready",
          chat_transport: "append-v1",
        }),
        { exclusive: true },
      );
      return new Swarm(dir, actor);
    } finally {
      await release();
    }
  }
  root(s) {
    assert(this.actor === s.root, "Root authority required");
  }
  active(s) {
    assert(
      s.agents[this.actor]?.participation === "participating",
      "Agent is retired",
    );
  }
  controlRecord(c, s) {
    envelope(c, "control", [
      "request_id",
      "issuer",
      "epoch",
      "targets",
      "root_model",
      "mode",
      "issued_at",
      "deadline",
      "reason",
      "restart_set",
    ]);
    id(c.request_id);
    id(c.epoch);
    id(c.issuer);
    assert(
      c.issuer === s.root &&
        ["immediate", "graceful"].includes(c.mode) &&
        Array.isArray(c.targets) &&
        typeof c.root_model === "boolean" &&
        typeof c.reason === "string" &&
        (c.restart_set === null || Array.isArray(c.restart_set)) &&
        Number.isFinite(c.issued_at) &&
        (c.mode === "immediate"
          ? c.deadline === null
          : Number.isFinite(c.deadline) && c.deadline >= c.issued_at),
      "Malformed stop control",
    );
    for (const target of [...c.targets, ...(c.restart_set ?? [])]) {
      id(target);
      assert(target !== s.root, "Root process cannot be a worker kill target");
    }
    return c;
  }
  async controls(s = undefined, agent = this.actor) {
    s ??= await this.state({ metadataOnly: true });
    const result = [];
    for (const file of await files(this.path("shutdown"))) {
      const c = this.controlRecord(await json(this.path("shutdown", file)), s);
      if (
        !s.released_shutdowns.includes(c.request_id) &&
        !s.released_controls.includes(`${c.request_id}:${agent}`) &&
        ((c.restart_set !== null && agent !== s.root) ||
          c.targets.includes(agent) ||
          (c.root_model && agent === s.root))
      )
        result.push(c);
    }
    return result;
  }
  async blocked(s, agent = this.actor) {
    return (
      s.latches.includes(agent) || (await this.controls(s, agent)).length > 0
    );
  }
  async ensureStart(s, agent = this.actor) {
    assert(
      !(await this.blocked(s, agent)),
      "Agent/swarm is stopped; explicit restart required",
    );
  }
  async reloadConfig(agentDir) {
    const s = await this.state();
    this.root(s);
    const cfg = await resolveConfig(agentDir, this.dir);
    if (digest(cfg) === digest(await this.config(s)))
      return { config_revision: s.config_revision, ...cfg };
    const key = uuid();
    await atomic(this.path("config", "revisions", `${key}.json`), cfg, {
      exclusive: true,
    });
    return this.transaction((s) => {
      this.root(s);
      s.config_revision = key;
      return { config_revision: key, ...cfg };
    });
  }
  async refreshConfig() {
    // Only the submission/root process reads host-global preferences. Workers
    // consume its published snapshot; accepted launches keep their original one.
    if (this.configAgentDir) return this.reloadConfig(this.configAgentDir);
  }
  async config(s = undefined) {
    s ??= await this.state();
    return envelope(
      await json(
        this.path("config", "revisions", `${id(s.config_revision)}.json`),
      ),
      "config",
    );
  }
  async fork(input, operation) {
    await this.refreshConfig();
    const mode = input.context ?? "inherit";
    assert(["inherit", "clean"].includes(mode), "Unknown context mode");
    assert(
      typeof input.instructions_for_new_agent === "string" &&
        input.instructions_for_new_agent.trim(),
      "Assignment required",
    );
    return this.transaction(
      async (s) => {
        this.active(s);
        await this.ensureStart(
          s,
          this.actor === s.root ? undefined : this.actor,
        );
        // A worker-only barrier must also block root forks.
        assert(
          !(await this.controls(s)).length && !(await this.allStops(s)).length,
          "Swarm stop barrier active",
        );
        const cfg = await this.config(s),
          location = input.launch_location ?? cfg.defaultLaunchLocation;
        assert(
          Object.hasOwn(cfg.launchLocations, location),
          "Unknown launch location",
        );
        const agent = uuid();
        s.agents[agent] = {
          agent_id: agent,
          name: input.name ?? agent.slice(0, 8),
          assignment: input.instructions_for_new_agent,
          context_mode: mode,
          parent_agent_id: this.actor,
          forked_from_agent_id: this.actor,
          participation: "participating",
          execution: "creating",
          status_text:
            input.initial_status ??
            input.instructions_for_new_agent.slice(0, 160),
          status_updated_at: Date.now(),
          session_ref: `agents/${agent}/session.jsonl`,
          cwd: input.cwd ?? s.agents[this.actor].cwd,
          model: input.model ?? null,
          thinking: input.thinking ?? "medium",
          launch_location: location,
          launch_owner_agent_id: s.root,
          launch_host: s.agents[s.root].launch_host,
          generation: 0,
          launch_id: null,
        };
        s.channels.general.members.push(agent);
        return structuredClone(s.agents[agent]);
      },
      { operation, input },
    );
  }
  async allStops(s) {
    // authoritative worker barriers, including an empty swarm
    const result = [];
    for (const file of await files(this.path("shutdown"))) {
      const c = this.controlRecord(await json(this.path("shutdown", file)), s);
      if (
        !s.released_shutdowns.includes(c.request_id) &&
        c.restart_set !== null
      )
        result.push(c);
    }
    return result;
  }
  async publishSession(agent, text) {
    const s = await this.state(),
      a = s.agents[id(agent)];
    assert(a && a.forked_from_agent_id === this.actor, "Not fork creator");
    const parsed = text
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert(
      parsed[0].type === "session" && parsed[0].id === agent,
      "Session identity mismatch",
    );
    for (const f of ["inbox", "receipts", "control", "runtime"])
      await fs.mkdir(this.path("agents", agent, f), { recursive: true });
    const path = inside(this.dir, a.session_ref);
    try {
      await atomic(path, text, { raw: true, exclusive: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      assert(
        (await fs.readFile(path, "utf8")) === text,
        "Published session conflict",
      );
    }
    return this.transaction(async (s) => {
      const a = s.agents[agent];
      assert(a.execution === "creating", "Creation already finalized");
      a.execution = "needs_launch";
      if ((await this.allStops(s)).length)
        s.latches = [...new Set([...s.latches, agent])];
      return a;
    });
  }
  async status(status) {
    assert(typeof status === "string", "Expected status text");
    const s = await this.state(),
      a = s.agents[this.actor];
    assert(a && a.participation !== "deleted", "Unbound actor");
    const updated_at = Date.now();
    await atomic(
      this.path("agents", this.actor, "status.json"),
      record("status", { agent_id: this.actor, text: status, updated_at }),
    );
    return { ...a, status_text: status, status_updated_at: updated_at };
  }
  async agents(query = {}) {
    const s = await this.state();
    let agents = Object.values(s.agents);
    for (const k of ["participation", "execution", "parent_agent_id"])
      if (query[k]) agents = agents.filter((a) => a[k] === query[k]);
    const statusTerms = (query.keywords_in_status ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const terms = `${query.search_term ?? ""}`
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    agents = agents.filter(
      (a) =>
        statusTerms.every((t) => a.status_text.toLowerCase().includes(t)) &&
        terms.every((t) =>
          `${a.name} ${a.agent_id} ${a.status_text} ${a.assignment}`
            .toLowerCase()
            .includes(t),
        ),
    );
    const offset = Number(query.cursor ?? 0),
      limit = query.limit ?? 50;
    assert(
      Number.isSafeInteger(offset) &&
        offset >= 0 &&
        Number.isSafeInteger(limit) &&
        limit > 0,
      "Invalid pagination",
    );
    const observed = [];
    for (const a of agents.slice(offset, offset + limit)) {
      const heartbeat = await optional(
        this.path("agents", a.agent_id, "runtime", "heartbeat.json"),
      );
      const outcome = a.launch_id
        ? await optional(this.path("launches", a.launch_id, "outcome.json"))
        : undefined;
      const submission = a.launch_id
        ? await optional(this.path("launches", a.launch_id, "submission.json"))
        : undefined;
      const diagnostic = await optional(
        this.path("agents", a.agent_id, "runtime", "diagnostic.json"),
      );
      const handshake = await optional(
        this.path("agents", a.agent_id, "runtime", "handshake.json"),
      );
      const receipts = new Set(
        (await files(this.path("agents", a.agent_id, "receipts"))).map((x) =>
          x.slice(0, -5),
        ),
      );
      observed.push({
        ...a,
        handshake,
        heartbeat,
        heartbeat_age_ms: heartbeat
          ? Math.max(0, Date.now() - heartbeat.observed_at)
          : null,
        job: outcome ?? submission ?? null,
        pending_messages: s.sends.filter(
          (x) =>
            x.recipients.includes(a.agent_id) &&
            !receipts.has(x.message_id) &&
            !a.suppressed_deliveries?.includes(x.message_id),
        ).length,
        diagnostic: diagnostic ?? null,
      });
    }
    return {
      agents: observed,
      ...(offset + limit < agents.length
        ? { next_cursor: String(offset + limit) }
        : {}),
    };
  }
  async subscribe({ name, subscribe, description }) {
    channelName(name);
    assert(typeof subscribe === "boolean", "subscribe must be boolean");
    assert(name !== "general" || subscribe, "general is mandatory");
    return this.transaction((s) => {
      this.active(s);
      const created = !Object.hasOwn(s.channels, name);
      if (created) {
        assert(subscribe, "Unknown channel");
        s.channels[name] = {
          name,
          description: description ?? "",
          status: "",
          members: [],
        };
      }
      const c = s.channels[name];
      c.members = c.members.filter((x) => x !== this.actor);
      if (subscribe) c.members.push(this.actor);
      return {
        name,
        subscribed: subscribe,
        created,
        effective_revision: s.sequence + 1,
      };
    });
  }
  async channelStatus({ name, status, description }) {
    channelName(name);
    return this.transaction((s) => {
      this.active(s);
      const c = s.channels[name];
      assert(c, "Unknown channel");
      if (status !== undefined) c.status = status;
      if (description !== undefined) c.description = description;
      c.updated_by = this.actor;
      c.updated_at = Date.now();
      return c;
    });
  }
  async send(input, operation) {
    assert(
      !!input.dm_recipient !== !!input.channel,
      "Exactly one DM/channel destination required",
    );
    assert(
      typeof input.content === "string" && input.content.length,
      "Message content required",
    );
    const s = await this.state();
    this.active(s);
    assert(
      (await this.pin()).chat_transport === "append-v1",
      "Root must activate append-v1 messaging before sending",
    );
    // Preserve idempotency of sends accepted by earlier metadata-based releases.
    const legacy =
      operation && s.operations[digest(`${this.actor}:${operation}`)];
    if (legacy) {
      assert(
        legacy.fingerprint === digest(input),
        "Operation ID reused with different input",
      );
      return legacy.result;
    }
    const hash = digest(`${this.actor}:${operation ?? uuid()}`);
    const op = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const mid = op;
    const fingerprint = digest({ actor: this.actor, input });
    let commit = s.sendCommits.get(mid);
    if (!commit) {
      let recipients;
      if (input.dm_recipient) {
        const a = s.agents[id(input.dm_recipient)];
        assert(a && a.participation !== "deleted", "Unknown/deleted recipient");
        recipients = [a.agent_id];
      } else {
        const c = s.channels[channelName(input.channel)];
        assert(c, "Unknown channel; subscribe to create it");
        recipients = c.members.filter(
          (a) =>
            a !== this.actor && s.agents[a].participation === "participating",
        );
      }
      const messagePath = this.path("messages", `${mid}.json`);
      const prepared = record("chat", {
        message_id: mid,
        operation_id: op,
        sender_agent_id: this.actor,
        sender_name_at_send: s.agents[this.actor].name,
        created_at: Date.now(),
        content: input.content,
        ...(input.dm_recipient
          ? { recipient_agent_id: input.dm_recipient }
          : { channel_name: input.channel }),
        ...(input.reply_to ? { reply_to: id(input.reply_to) } : {}),
      });
      try {
        await atomic(messagePath, prepared, { exclusive: true });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      const actual = this.validateMessage(await json(messagePath));
      assert(
        actual.sender_agent_id === this.actor &&
          actual.content === input.content &&
          actual.recipient_agent_id === input.dm_recipient &&
          actual.channel_name === input.channel &&
          actual.reply_to === input.reply_to,
        "Operation ID reused with different input",
      );
      // Each exclusive immutable order record IS the acceptance commit, not a
      // held lock or a reservation requiring a second publication. Concurrent
      // identical retries coalesce to the first accepted record for this ID.
      const reservations = (await files(this.path("send-order")))
        .map((f) => Number(f.slice(0, -5)))
        .filter(Number.isSafeInteger);
      let sequence =
        Math.max(0, ...s.sends.map((x) => x.sequence), ...reservations) + 1;
      for (;;) {
        assert(Number.isSafeInteger(sequence), "Send sequence exhausted");
        try {
          const manifest = record("send", {
            operation_id: op,
            message_id: mid,
            sequence,
            recipients,
          });
          commit = record("send_commit", {
            manifest,
            fingerprint,
            dm_recipient: input.dm_recipient ?? null,
            created_at: actual.created_at,
            retirements: Object.fromEntries(
              recipients.map((a) => [a, s.agents[a].retired_at ?? null]),
            ),
          });
          await this.pin();
          await atomic(this.path("send-order", `${sequence}.json`), commit, {
            exclusive: true,
          });
          break;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          sequence++;
        }
      }
      commit = (await this.state()).sendCommits.get(mid);
    }
    assert(
      commit.fingerprint === fingerprint,
      "Operation ID reused with different input",
    );
    await this.repair();
    return {
      message_id: mid,
      accepted: true,
      recipient_count: commit.manifest.recipients.length,
    };
  }
  validateMessage(m) {
    envelope(m, "chat", [
      "message_id",
      "operation_id",
      "sender_agent_id",
      "sender_name_at_send",
      "created_at",
      "content",
      "recipient_agent_id",
      "channel_name",
      "reply_to",
    ]);
    id(m.message_id);
    id(m.operation_id);
    id(m.sender_agent_id);
    assert(
      typeof m.sender_name_at_send === "string" &&
        typeof m.content === "string" &&
        Number.isFinite(m.created_at),
      "Malformed chat",
    );
    assert(
      !!m.recipient_agent_id !== !!m.channel_name,
      "Malformed chat target",
    );
    if (m.recipient_agent_id) id(m.recipient_agent_id);
    if (m.channel_name) channelName(m.channel_name);
    return m;
  }
  async repair() {
    const s = await this.state();
    for (const m of s.sends) {
      envelope(m, "send", [
        "operation_id",
        "message_id",
        "sequence",
        "recipients",
      ]);
      for (const a of m.recipients) {
        id(a);
        if (s.agents[a].suppressed_deliveries?.includes(m.message_id)) continue;
        if (
          await optional(
            this.path("agents", a, "receipts", `${id(m.message_id)}.json`),
          )
        )
          continue;
        const p = this.path("agents", a, "inbox", `${m.message_id}.json`);
        try {
          await atomic(p, m, { exclusive: true });
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
      }
    }
  }
  async receiptFor(mid, agent = this.actor) {
    const r = await optional(
      this.path("agents", id(agent), "receipts", `${id(mid)}.json`),
    );
    if (r) {
      envelope(r, "receipt", [
        "message_id",
        "agent_id",
        "received_at",
        "suppressed",
      ]);
      assert(
        r.message_id === mid &&
          r.agent_id === agent &&
          Number.isFinite(r.received_at) &&
          typeof r.suppressed === "boolean",
        "Invalid receipt binding/payload",
      );
    }
    return r;
  }
  async pending(agent = this.actor) {
    const s = await this.state(),
      result = [];
    for (const send of s.sends
      .filter((x) => x.recipients.includes(agent))
      .sort((a, b) => a.sequence - b.sequence)) {
      if (s.agents[agent].suppressed_deliveries?.includes(send.message_id))
        continue;
      if (await this.receiptFor(send.message_id, agent)) continue;
      const m = this.validateMessage(
        await json(this.path("messages", `${send.message_id}.json`)),
      );
      assert(
        m.message_id === send.message_id &&
          m.operation_id === send.operation_id,
        "Manifest mismatch",
      );
      result.push(m);
    }
    return result;
  }
  async receipt(mid, suppressed = false) {
    id(mid);
    await this.pin();
    await atomic(
      this.path("agents", this.actor, "receipts", `${mid}.json`),
      record("receipt", {
        message_id: mid,
        agent_id: this.actor,
        received_at: Date.now(),
        suppressed,
      }),
    );
  }
  async readChannel({ name, after_sequence = 0, limit = 50 }) {
    channelName(name);
    const s = await this.state();
    assert(s.channels[name], "Unknown channel");
    const matches = [];
    for (const send of s.sends.filter((x) => x.sequence > after_sequence)) {
      const m = this.validateMessage(
        await json(this.path("messages", `${send.message_id}.json`)),
      );
      if (m.channel_name === name)
        matches.push({ ...m, sequence: send.sequence });
    }
    const messages = matches.slice(0, limit);
    return {
      messages,
      next_sequence: messages.at(-1)?.sequence ?? after_sequence,
      has_more: matches.length > limit,
    };
  }
  async searchChannels(q = {}) {
    const s = await this.state();
    const term = (q.search_term ?? "").toLowerCase();
    const messages =
      q.search_messages || q.include_history
        ? await Promise.all(
            s.sends.map(async (x) => ({
              ...this.validateMessage(
                await json(this.path("messages", `${x.message_id}.json`)),
              ),
              sequence: x.sequence,
            })),
          )
        : [];
    const channels = Object.values(s.channels)
      .filter((c) =>
        `${c.name} ${c.description} ${c.status}`.toLowerCase().includes(term),
      )
      .map((c) => {
        if (!q.include_history) return c;
        const history = messages.filter((m) => m.channel_name === c.name);
        return {
          ...c,
          message_count: history.length,
          recent_messages: history.slice(-3),
        };
      });
    const offset = Number(q.cursor ?? 0),
      limit = q.limit ?? 50;
    return {
      channels: channels.slice(offset, offset + limit),
      ...(offset + limit < channels.length
        ? { next_cursor: String(offset + limit) }
        : {}),
      ...(q.search_messages
        ? {
            message_matches: messages
              .filter(
                (m) =>
                  m.channel_name &&
                  m.content
                    .toLowerCase()
                    .includes(q.search_messages.toLowerCase()),
              )
              .slice(0, limit),
          }
        : {}),
    };
  }
  async retire(agent, reason, operation) {
    id(agent);
    assert(agent !== this.actor, "Self-retirement unsupported");
    const result = await this.transaction(
      async (s) => {
        const a = s.agents[agent];
        assert(a, "Unknown agent");
        assert(
          agent !== s.root &&
            (this.actor === s.root || a.parent_agent_id === this.actor),
          "Only parent/root may retire",
        );
        // Recheck committed DMs while serialized with send acceptance.
        for (const send of s.sends.filter((x) =>
          x.recipients.includes(agent),
        )) {
          const m = this.validateMessage(
            await json(this.path("messages", `${send.message_id}.json`)),
          );
          if (m.recipient_agent_id)
            assert(
              await this.receiptFor(m.message_id, agent),
              "Unread DMs defer retirement",
            );
          else if (m.channel_name) {
            a.suppressed_deliveries ??= [];
            if (!a.suppressed_deliveries.includes(m.message_id))
              a.suppressed_deliveries.push(m.message_id);
          }
        }
        a.retired_dm_ids = s.sends
          .filter((x) => x.recipients.includes(agent))
          .map((x) => x.message_id);
        a.participation = "retired";
        a.retired_at = Date.now();
        a.cleanup_after =
          Math.max(a.retired_at, a.last_dm_at ?? 0) +
          (await this.config(s)).retirementGraceHours * 3600000;
        a.reason = reason ?? "";
        for (const c of Object.values(s.channels))
          c.members = c.members.filter((x) => x !== agent);
        for (const child of Object.values(s.agents))
          if (child.parent_agent_id === agent)
            child.parent_agent_id = a.parent_agent_id ?? s.root;
        return a;
      },
      { operation, input: { agent, reason: reason ?? null } },
    );
    return result;
  }
  async stop(
    {
      mode = "immediate",
      timeout_seconds = 180,
      reason = "",
      targets,
      root_model = false,
    } = {},
    operation,
  ) {
    assert(
      ["immediate", "graceful"].includes(mode) &&
        Number.isFinite(timeout_seconds) &&
        timeout_seconds >= 0,
      "Invalid stop mode/timeout",
    );
    const s = await this.state({ metadataOnly: true });
    this.root(s);
    const selected =
      targets ?? Object.keys(s.agents).filter((a) => a !== s.root);
    for (const a of selected)
      assert(s.agents[id(a)] && a !== s.root, "Invalid worker stop target");
    const key = digest(`${this.actor}:${operation}`);
    const rid = operation
      ? `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`
      : uuid();
    const issued_at = Date.now();
    const control = record("control", {
      request_id: rid,
      issuer: s.root,
      epoch: s.epoch,
      targets: selected,
      root_model,
      mode,
      issued_at,
      deadline: mode === "graceful" ? issued_at + timeout_seconds * 1000 : null,
      reason,
      restart_set: targets
        ? null
        : selected.filter((a) => s.agents[a].participation === "participating"),
    });
    try {
      await atomic(this.path("shutdown", `${rid}.json`), control, {
        exclusive: true,
      });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    return {
      operation_id: rid,
      state: "stopping",
      target_count: selected.length,
    };
  }
  async restart(agent_ids, operation) {
    return this.transaction(
      async (s) => {
        this.root(s);
        const stops = await this.allStops(s);
        const eligible = Object.values(s.agents).filter(
          (a) => a.agent_id !== s.root && a.participation === "participating",
        );
        const saved = stops.flatMap((c) => c.restart_set ?? []);
        const selected =
          agent_ids ?? (saved.length ? saved : eligible.map((a) => a.agent_id));
        const check = stops.length
          ? Object.keys(s.agents).filter((a) => a !== s.root)
          : selected;
        const unknown = [];
        for (const aid of check) {
          const a = s.agents[aid];
          if (!a) continue;
          try {
            await fs.access(this.path("agents", aid, "runtime", "owner"));
            if (stops.length || (await this.blocked(s, aid))) unknown.push(aid);
            continue;
          } catch (e) {
            if (e.code !== "ENOENT") throw e;
          }
          if (a.launch_id) {
            const outcome = await optional(
              this.path("launches", a.launch_id, "outcome.json"),
            );
            if (outcome) outcomeRecord(outcome, a.launch_id);
            if (
              !outcome ||
              !["exited", "failed", "canceled"].includes(outcome.state)
            )
              unknown.push(aid);
          }
        }
        if (unknown.length)
          return { state: "reconciling", blocked_agents: unknown };
        if (stops.length) {
          // Release only markers actually reconciled, never every marker from an
          // old epoch. A lock-independent stop published during this commit must
          // remain authoritative even if its issuer observed the previous epoch.
          s.released_shutdowns.push(...stops.map((c) => c.request_id));
          s.epoch = uuid();
          s.latches = Object.keys(s.agents).filter(
            (a) => a !== s.root && !selected.includes(a),
          );
        }
        const outcomes = [];
        for (const aid of selected) {
          const a = s.agents[aid];
          if (!a || a.participation !== "participating" || aid === s.root) {
            outcomes.push({ agent_id: aid, state: "ineligible" });
            continue;
          }
          try {
            await fs.access(inside(this.dir, a.session_ref));
          } catch {
            if (!s.latches.includes(aid)) s.latches.push(aid);
            outcomes.push({ agent_id: aid, state: "missing_session" });
            continue;
          }
          try {
            await fs.access(this.path("agents", aid, "runtime", "owner"));
            outcomes.push({ agent_id: aid, state: "already_running" });
            continue;
          } catch (e) {
            if (e.code !== "ENOENT") throw e;
          }
          for (const c of await this.controls(s, aid))
            s.released_controls.push(`${c.request_id}:${aid}`);
          s.latches = s.latches.filter((x) => x !== aid);
          a.execution = "needs_launch";
          a.launch_id = null;
          outcomes.push({ agent_id: aid, state: "needs_launch" });
        }
        return { operation_id: uuid(), state: "reconciling", outcomes };
      },
      { operation, input: { agent_ids: agent_ids ?? null } },
    );
  }
}
