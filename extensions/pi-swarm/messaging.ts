// @ts-nocheck
import { fs } from "./filesystem.ts";
import {
  atomic,
  optional,
  json,
  files,
  record,
  envelope,
  id,
  digest,
  assert,
  uuid,
} from "./storage.ts";
export const channelName = (name) => {
  assert(
    typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name),
    "Channel names: lowercase letters, digits, _ or -",
  );
  return name;
};
const operationId = (key) => {
  const h = digest(key);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const stamps = new Map();
const byTime = (a, b) =>
  a.chat.created_at - b.chat.created_at ||
  a.chat.message_id.localeCompare(b.chat.message_id);
export async function ensureChannel(swarm, name, description = "") {
  channelName(name);
  const path = swarm.path("channels", name, "channel.json");
  try {
    await atomic(
      path,
      record("channel", {
        name,
        description,
        status: "",
        created_by: swarm.actor,
        created_at: Date.now(),
      }),
      { exclusive: true },
    );
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return path;
}
export async function channelNames(swarm) {
  let names;
  try {
    names = await fs.readdir(swarm.path("channels"));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return names.filter((n) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(n));
}
function validate(swarm, c, path) {
  envelope(c, "mailbox_message", [
    "chat",
    "recipients",
    "retirements",
    "fingerprint",
  ]);
  swarm.validateMessage(c.chat);
  assert(
    Array.isArray(c.recipients) &&
      c.recipients.every((a) => id(a)) &&
      c.retirements &&
      typeof c.fingerprint === "string",
    `Malformed mailbox acceptance: ${path}`,
  );
  assert(
    path.endsWith(`/${c.chat.message_id}.json`),
    `Mailbox filename mismatch: ${path}`,
  );
  return c;
}
async function records(swarm, directory) {
  const result = [];
  for (const file of await files(directory)) {
    const path = `${directory}/${file}`;
    try {
      result.push(validate(swarm, await json(path), path));
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
  }
  return result.sort(byTime);
}
export async function mergeMailboxState(swarm, s, commits) {
  const found = [];
  for (const name of await channelNames(swarm)) {
    const meta = await optional(swarm.path("channels", name, "channel.json"));
    if (meta) {
      envelope(meta, "channel");
      assert(meta.name === name, "Channel directory/name mismatch");
    }
    s.channels[name] ??= {
      name,
      description: meta?.description ?? "",
      status: meta?.status ?? "",
      members: [],
    };
    const messages = await records(
      swarm,
      swarm.path("channels", name, "messages"),
    );
    assert(
      messages.every((c) => c.chat.channel_name === name),
      "Message in wrong channel directory",
    );
    found.push(...messages);
  }
  for (const agent of Object.keys(s.agents)) {
    const messages = await records(
      swarm,
      swarm.path("agents", agent, "mailbox"),
    );
    assert(
      messages.every((c) => c.chat.recipient_agent_id === agent),
      "DM in wrong agent mailbox",
    );
    found.push(...messages);
  }
  for (const c of found) {
    const mid = c.chat.message_id;
    const prior = commits.get(mid);
    if (prior?.chat)
      assert(
        prior.fingerprint === c.fingerprint,
        "Conflicting message ID/operation content",
      );
    const manifest = record("send", {
      message_id: mid,
      operation_id: c.chat.operation_id,
      recipients: c.recipients,
      sequence: 0,
    });
    commits.set(mid, {
      ...c,
      manifest,
      dm_recipient: c.chat.recipient_agent_id ?? null,
      created_at: c.chat.created_at,
    });
    const existing = s.sends.findIndex((x) => x.message_id === mid);
    if (existing < 0) s.sends.push(manifest);
    else s.sends[existing] = manifest;
  }
  // Sequence is now only a presentation ordinal, never a file allocation or
  // durable cursor. Discovery/receipts are ID-based and rescan all unseen IDs.
  s.sends.sort(
    (a, b) =>
      (commits.get(a.message_id)?.created_at ?? 0) -
        (commits.get(b.message_id)?.created_at ?? 0) ||
      a.message_id.localeCompare(b.message_id),
  );
  s.sends.forEach((m, i) => (m.sequence = i + 1));
}
export function canonicalPath(swarm, chat) {
  return chat.channel_name
    ? swarm.path(
        "channels",
        channelName(chat.channel_name),
        "messages",
        `${id(chat.message_id)}.json`,
      )
    : swarm.path(
        "agents",
        id(chat.recipient_agent_id),
        "mailbox",
        `${id(chat.message_id)}.json`,
      );
}
export async function migrateMailboxes(swarm, s) {
  for (const name of Object.keys(s.channels))
    await ensureChannel(swarm, name, s.channels[name].description);
  for (const m of s.sends) {
    const prior = s.sendCommits.get(m.message_id);
    const chat =
      prior?.chat ??
      swarm.validateMessage(
        await json(swarm.path("messages", `${m.message_id}.json`)),
      );
    const c = record("mailbox_message", {
      chat,
      recipients: m.recipients,
      retirements:
        prior?.retirements ??
        Object.fromEntries(
          m.recipients.map((a) => [a, s.agents[a]?.retired_at ?? null]),
        ),
      fingerprint: prior?.fingerprint ?? digest(chat),
    });
    try {
      await atomic(canonicalPath(swarm, chat), c, { exclusive: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}
export async function chatFor(swarm, send, s) {
  const c = s?.sendCommits?.get(send.message_id);
  return swarm.validateMessage(
    c?.chat ?? (await json(swarm.path("messages", `${send.message_id}.json`))),
  );
}
async function delivery(swarm, s, recipients, mid) {
  const observations = [];
  for (const aid of recipients) {
    const a = s.agents[aid];
    let state = "queued",
      warning;
    if (await swarm.receiptFor(mid, aid)) state = "entered_history";
    else if (!a) {
      state = "recipient_not_visible";
      warning = "Recipient registry has not synchronized yet.";
    } else if (await swarm.blocked(s, aid)) {
      state = "stopped";
      warning = "Recipient is stopped; explicit restart is required.";
    } else if (a.execution === "failed") {
      state = "failed_recipient";
      warning =
        "Recipient's last launch failed; fix its startup error and restart it.";
    } else if (a.execution === "unknown") {
      state = "unconfirmed_execution";
      warning =
        "Recipient execution is unknown; reconcile its old job before restarting.";
    } else if (a.execution === "exited") {
      state = "wake_pending";
      warning =
        "Recipient has exited; its launch owner must process the wake-up.";
    } else {
      const owner = await optional(
        swarm.path("agents", aid, "runtime", "owner", "owner.json"),
      );
      if (!owner) {
        state = aid === s.root ? "root_offline" : "launch_pending";
        warning =
          "No runtime ownership is visible. Message is retained, not confirmed delivered.";
      }
    }
    observations.push({
      agent_id: aid,
      state,
      ...(warning ? { warning } : {}),
    });
  }
  return observations;
}
export async function sendChat(swarm, input, operation) {
  assert(
    !!input.dm_recipient !== !!input.channel,
    "Exactly one DM/channel destination required",
  );
  assert(
    typeof input.content === "string" && input.content.length,
    "Message content required",
  );
  let stage = "validate destination",
    accepted = false,
    commit,
    mid;
  try {
    const s = await swarm.state();
    swarm.active(s);
    assert(
      (await swarm.pin()).chat_transport === "mailbox-v2",
      "Root must activate mailbox-v2 messaging before sending",
    );
    const legacy =
      operation && s.operations[digest(`${swarm.actor}:${operation}`)];
    if (legacy) {
      assert(
        legacy.fingerprint === digest(input),
        "Operation ID reused with different input",
      );
      return legacy.result;
    }
    const op = operationId(`${swarm.actor}:${operation ?? uuid()}`);
    mid = op;
    const fingerprint = digest({ actor: swarm.actor, input });
    commit = s.sendCommits.get(mid);
    if (!commit) {
      let recipients;
      if (input.dm_recipient) {
        const a = s.agents[id(input.dm_recipient)];
        assert(a && a.participation !== "deleted", "Unknown/deleted recipient");
        recipients = [a.agent_id];
      } else {
        channelName(input.channel);
        stage = "create/find channel";
        await ensureChannel(swarm, input.channel);
        recipients = (s.channels[input.channel]?.members ?? []).filter(
          (a) =>
            a !== swarm.actor && s.agents[a]?.participation === "participating",
        );
      }
      const key = `${swarm.dir}:${swarm.actor}`,
        stamp = Math.max(Date.now(), (stamps.get(key) ?? 0) + 1);
      stamps.set(key, stamp);
      const chat = record("chat", {
        message_id: mid,
        operation_id: op,
        sender_agent_id: swarm.actor,
        sender_name_at_send: s.agents[swarm.actor].name,
        created_at: stamp,
        content: input.content,
        ...(input.dm_recipient
          ? { recipient_agent_id: input.dm_recipient }
          : { channel_name: input.channel }),
        ...(input.reply_to ? { reply_to: id(input.reply_to) } : {}),
      });
      stage = "prepare message";
      const cache = swarm.path("messages", `${mid}.json`);
      try {
        await atomic(cache, chat, { exclusive: true });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      const actual = swarm.validateMessage(await json(cache));
      assert(
        actual.sender_agent_id === swarm.actor &&
          actual.content === input.content &&
          actual.recipient_agent_id === input.dm_recipient &&
          actual.channel_name === input.channel &&
          actual.reply_to === input.reply_to,
        "Operation ID reused with different input",
      );
      commit = record("mailbox_message", {
        chat: actual,
        recipients,
        retirements: Object.fromEntries(
          recipients.map((a) => [a, s.agents[a].retired_at ?? null]),
        ),
        fingerprint,
      });
      stage = "publish acceptance";
      await swarm.pin();
      const path = canonicalPath(swarm, actual);
      try {
        await atomic(path, commit, { exclusive: true });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        commit = validate(swarm, await json(path), path);
      }
    }
    assert(
      commit.fingerprint === fingerprint,
      "Operation ID reused with different input",
    );
    accepted = true;
    const recipients = commit.recipients ?? commit.manifest.recipients;
    const warnings = [];
    stage = "repair mailbox fan-out";
    try {
      await swarm.repair();
    } catch (e) {
      warnings.push(
        `Message accepted but mailbox repair is pending: ${e.message}`,
      );
    }
    const observations = await delivery(swarm, s, recipients, mid);
    warnings.push(
      ...observations
        .filter((x) => x.warning)
        .map((x) => `${x.agent_id}: ${x.warning}`),
    );
    if (input.channel && !recipients.length)
      warnings.push(
        `Channel ${input.channel} has no other visible subscribers. Post is saved in channel history; new subscribers receive recent history when joining.`,
      );
    return {
      message_id: mid,
      accepted: true,
      destination: input.channel
        ? { channel: input.channel }
        : { agent_id: input.dm_recipient },
      recipient_count: recipients.length,
      delivery: observations,
      history_retained: true,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (e) {
    if (accepted)
      return {
        message_id: mid,
        accepted: true,
        delivery_unconfirmed: true,
        warnings: [
          `Message accepted, but delivery checks failed during ${stage}: ${e.message}`,
        ],
      };
    const error = new Error(
      `Send to ${input.channel ? `channel ${input.channel}` : `agent ${input.dm_recipient}`} failed during ${stage}${mid ? ` (message ${mid})` : ""}: ${e.message}${e.publicationUncertain ? "; acceptance is uncertain: reconcile this message ID before creating a new send" : ""}`,
      { cause: e },
    );
    error.message_id = mid;
    error.acceptance_uncertain = !!e.publicationUncertain;
    error.code = e.code;
    throw error;
  }
}
export async function channelPage(
  swarm,
  { name, cursor, after_sequence = 0, limit = 50 },
) {
  channelName(name);
  await swarm.pin();
  assert(Number.isSafeInteger(limit) && limit > 0, "Invalid channel page size");
  const meta = await optional(swarm.path("channels", name, "channel.json"));
  const all = await records(swarm, swarm.path("channels", name, "messages"));
  assert(
    all.every((c) => c.chat.channel_name === name),
    "Message in wrong channel directory",
  );
  assert(meta || all.length, "Unknown channel");
  const seen = new Set();
  if (cursor) {
    const c = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    assert(
      c.version === 1 && c.name === name && Array.isArray(c.seen),
      "Invalid channel cursor",
    );
    for (const mid of c.seen) seen.add(id(mid));
  } else if (after_sequence) {
    for (const c of all.slice(0, after_sequence)) seen.add(c.chat.message_id);
  }
  const unread = all.filter((c) => !seen.has(c.chat.message_id)),
    page = unread.slice(0, limit);
  for (const c of page) seen.add(c.chat.message_id);
  return {
    messages: page.map((c) => ({ ...c.chat })),
    next_cursor: Buffer.from(
      JSON.stringify({ version: 1, name, seen: [...seen] }),
    ).toString("base64url"),
    has_more: unread.length > page.length,
    ...(after_sequence
      ? {
          warnings: [
            "after_sequence is deprecated; use next_cursor to discover late-synchronized posts.",
          ],
        }
      : {}),
  };
}
export async function postNotice(
  swarm,
  { key, agent_id = swarm.actor, content, details = {} },
) {
  const event_id = operationId(key);
  try {
    await atomic(
      swarm.path("agents", id(agent_id), "events", `${event_id}.json`),
      record("notice", {
        event_id,
        agent_id,
        content,
        details,
        created_at: Date.now(),
      }),
      { exclusive: true },
    );
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return event_id;
}
export async function notices(swarm) {
  const result = [];
  for (const file of await files(swarm.path("agents", swarm.actor, "events"))) {
    const n = envelope(
      await json(swarm.path("agents", swarm.actor, "events", file)),
      "notice",
    );
    assert(
      n.agent_id === swarm.actor &&
        file === `${id(n.event_id)}.json` &&
        typeof n.content === "string",
      "Malformed swarm notice",
    );
    if (
      !(await optional(
        swarm.path("agents", swarm.actor, "event-receipts", file),
      ))
    )
      result.push(n);
  }
  return result.sort(
    (a, b) =>
      a.created_at - b.created_at || a.event_id.localeCompare(b.event_id),
  );
}
export async function feedback(swarm) {
  const s = await swarm.state();
  for (const a of Object.values(s.agents)) {
    if (a.agent_id === s.root || !a.launch_id) continue;
    if (
      ![
        a.parent_agent_id,
        a.forked_from_agent_id,
        a.launch_owner_agent_id,
      ].includes(swarm.actor)
    )
      continue;
    const outcome = await optional(
      swarm.path("launches", a.launch_id, "outcome.json"),
    );
    const failed =
      outcome &&
      (outcome.state === "failed" || (outcome.code && !outcome.signal));
    if (failed)
      await postNotice(swarm, {
        key: `launch-failed:${a.launch_id}:${swarm.actor}`,
        content: `Subagent ${a.name} (${a.agent_id}) launch failed: ${outcome.error ?? `exit code ${outcome.code}`}. Launch ${a.launch_id}. Inspect ${swarm.path("launches", a.launch_id, "worker.log")}; fix startup and explicitly restart the retained agent.`,
        details: {
          agent_id: a.agent_id,
          launch_id: a.launch_id,
          phase: "launch",
          outcome,
        },
      });
  }
  for (const send of s.sends) {
    const c = s.sendCommits.get(send.message_id);
    if (!c?.chat || c.chat.sender_agent_id !== swarm.actor) continue;
    const observations = await delivery(
      swarm,
      s,
      send.recipients,
      send.message_id,
    );
    for (const item of observations.filter((x) =>
      ["failed_recipient", "stopped", "unconfirmed_execution"].includes(
        x.state,
      ),
    ))
      await postNotice(swarm, {
        key: `delivery:${send.message_id}:${item.agent_id}:${item.state}`,
        content: `Message ${send.message_id} is retained but not confirmed delivered to ${item.agent_id}: ${item.warning}`,
        details: { message_id: send.message_id, ...item },
      });
  }
}
