// @ts-nocheck — runtime modules are exercised by the Node test suite.
// Presentation only: the dashboard receives read-only snapshots/callbacks. It
// never starts agents, opens writable sessions, sends messages or clears latches.
export const channelMessageQuery = (query = "") =>
  /^msg:/i.test(query) ? query.slice(4).trim() : "";

// Shared by the command and live/isolated rendering checks, so message visibility
// is tested with the actual production data adapter rather than a reconstruction.
export async function loadSwarmDashboard(target, { channelQuery = "" } = {}) {
  const state = await target.state();
  const result = await target.agents({ limit: Number.MAX_SAFE_INTEGER });
  const controls = new Map(
    (await target.allStops(state)).map((c) => [c.request_id, c]),
  );
  for (const a of result.agents)
    for (const c of await target.controls(state, a.agent_id))
      controls.set(c.request_id, c);
  const search = await target.searchChannels({
    include_history: true,
    search_messages: channelQuery.replace(/^msg:/i, "").trim() || undefined,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const hits = new Set(
    (search.message_matches ?? []).map((m) => m.channel_name),
  );
  return {
    agents: result.agents,
    channels: search.channels.map((c) => ({
      ...c,
      search_match: hits.has(c.name),
      ...(/^msg:/i.test(channelQuery)
        ? {
            recent_messages: (search.message_matches ?? [])
              .filter((m) => m.channel_name === c.name)
              .slice(-3),
          }
        : {}),
    })),
    channel_query: channelQuery,
    root: state.root,
    latches: state.latches,
    controls: [...controls.values()],
  };
}
export async function loadSwarmChannelDetails(
  target,
  name,
  query = "",
  cursor = undefined,
) {
  const page = await target.readChannel({
    name,
    ...(typeof cursor === "number" ? { after_sequence: cursor } : { cursor }),
    limit: 100,
  });
  const content = channelMessageQuery(query).toLocaleLowerCase();
  return {
    ...page,
    messages: content
      ? page.messages.filter((m) =>
          m.content.toLocaleLowerCase().includes(content),
        )
      : page.messages,
  };
}

export function createSwarmDashboard(options, ui) {
  const {
    tui,
    theme,
    keys,
    done,
    load,
    loadDetails,
    namespace,
    initial,
    initialAgent,
    initialTab = "agents",
    loadChannelDetails,
    now = Date.now,
    timers = globalThis,
  } = options;
  const {
    Input,
    matchesKey,
    truncateToWidth: truncate,
    visibleWidth,
    wrapTextWithAnsi: wrap,
    stripTerminalSequences,
    replaceControlCharacters,
  } = ui;
  const clean = (value) =>
    replaceControlCharacters(stripTerminalSequences(String(value ?? "")));
  const color = (kind, text) => theme.fg(kind, text);
  const fit = (text, width) => truncate(text, Math.max(1, width));
  const pad = (text, width) => {
    const clipped = fit(text, width);
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  };
  const clock = (time) =>
    new Date(time).toLocaleTimeString([], { hour12: false });
  const age = (ms) =>
    ms == null
      ? "unknown"
      : ms < 1000
        ? "now"
        : ms < 60000
          ? `${Math.floor(ms / 1000)}s`
          : ms < 3600000
            ? `${Math.floor(ms / 60000)}m`
            : `${Math.floor(ms / 3600000)}h`;
  let tab = initialTab;
  let snapshot = initial,
    selectedId =
      initialAgent ??
      (initialTab === "channels"
        ? (initial.channels ?? [])
            .filter((c) => c.message_count > 0)
            .map((c) => `#${c.name}`)[0]
        : undefined),
    selectedIndex = 0,
    listOffset = 0,
    detailOffset = 0;
  let detailsMode = !!initialAgent,
    searching = false,
    focused = true,
    closed = false,
    error = "",
    updatedAt = now(),
    inFlight;
  let pageSize = 1,
    detailPageSize = 1,
    detailLength = 0;
  const input = new Input();
  const detailCache = new Map(),
    detailErrors = new Map(),
    detailPending = new Set();
  const requestRender = () => {
    if (!closed) tui.requestRender();
  };
  const all = () =>
    tab === "channels"
      ? (snapshot.channels ?? []).map((c) => ({
          ...c,
          channel: true,
          agent_id: `#${c.name}`,
          status_text: c.status,
          assignment: c.description,
          execution: `${c.members?.length ?? 0} members`,
          participation: "participating",
          launch_location: "",
          pending_messages: c.message_count ?? "—",
        }))
      : (snapshot.agents ?? []);
  const label = (id) => {
    const a = (snapshot.agents ?? []).find((a) => a.agent_id === id);
    return a ? `${clean(a.name)} · ${id.slice(0, 8)}` : id ? clean(id) : "—";
  };
  function filtered() {
    const terms = input
      .getValue()
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tab === "channels" && /^msg:/i.test(input.getValue()))
      return all().filter(
        (a) => a.search_match && snapshot.channel_query === input.getValue(),
      );
    return all().filter(
      (a) =>
        (a.channel &&
          a.search_match &&
          snapshot.channel_query === input.getValue()) ||
        terms.every((term) =>
          `${a.name} ${a.agent_id} ${a.status_text} ${a.assignment} ${a.execution} ${a.launch_location}`
            .toLocaleLowerCase()
            .includes(term),
        ),
    );
  }
  function selection() {
    const list = filtered();
    const found = list.findIndex((a) => a.agent_id === selectedId);
    selectedIndex =
      found >= 0
        ? found
        : Math.min(selectedIndex, Math.max(0, list.length - 1));
    selectedId = list[selectedIndex]?.agent_id;
    return list[selectedIndex];
  }
  function focusInput() {
    input.focused = focused && searching;
  }
  async function readDetails(force = false, more = false) {
    const a = selection();
    if (
      !a ||
      !(a.channel ? loadChannelDetails : loadDetails) ||
      detailPending.has(a.agent_id) ||
      (!force && detailCache.has(a.agent_id))
    )
      return;
    const id = a.agent_id;
    const query = input.getValue();
    detailPending.add(id);
    detailErrors.delete(id);
    requestRender();
    try {
      const previous = more ? detailCache.get(id) : undefined;
      const result = a.channel
        ? await loadChannelDetails(
            a.name,
            query,
            previous?.next_cursor ?? previous?.next_sequence ?? undefined,
          )
        : await loadDetails(id);
      if (!closed && (!a.channel || query === input.getValue()))
        detailCache.set(
          id,
          previous
            ? {
                ...result,
                messages: [...previous.messages, ...result.messages],
              }
            : result,
        );
    } catch (e) {
      if (!closed) detailErrors.set(id, clean(e.message));
    } finally {
      detailPending.delete(id);
      requestRender();
    }
  }
  function refresh() {
    if (closed) return Promise.resolve();
    if (inFlight) return inFlight;
    requestRender();
    inFlight = Promise.resolve()
      .then(() =>
        load({ channelQuery: tab === "channels" ? input.getValue() : "" }),
      )
      .then((result) => {
        if (closed) return;
        snapshot = result;
        updatedAt = now();
        error = "";
        selection();
        // Keep paginated channel history stable while metadata refreshes.
        // Ctrl+R explicitly reloads it; N advances the history cursor.
        if (detailsMode && (tab !== "channels" || !detailCache.has(selectedId)))
          void readDetails(true);
      })
      .catch((e) => {
        if (!closed) error = clean(e.message);
      })
      .finally(() => {
        inFlight = undefined;
        requestRender();
      });
    return inFlight;
  }
  const timer = timers.setInterval(() => void refresh(), 1000);
  function dispose() {
    if (closed) return;
    closed = true;
    timers.clearInterval(timer);
    input.focused = false;
  }
  function close() {
    if (closed) return;
    dispose();
    done(undefined);
  }
  function stateOf(a) {
    if (a.channel) return { text: a.execution, tone: "muted" };
    if (a.diagnostic?.state === "blocked" || a.error)
      return { text: "attention", tone: "error" };
    if (a.participation !== "participating")
      return { text: a.participation, tone: "muted" };
    const stopped =
      snapshot.latches?.includes(a.agent_id) ||
      (snapshot.controls ?? []).some(
        (c) =>
          c.targets?.includes(a.agent_id) ||
          (c.restart_set !== null && a.agent_id !== snapshot.root) ||
          (c.root_model && a.agent_id === snapshot.root),
      );
    if (stopped)
      return {
        text: ["exited", "sleeping", "failed"].includes(a.execution)
          ? "stopped"
          : "stopping",
        tone: "warning",
      };
    if (
      ["running", "idle"].includes(a.execution) &&
      (a.heartbeat_age_ms == null || a.heartbeat_age_ms > 15000)
    )
      return { text: `${a.execution}?`, tone: "warning" };
    return {
      text: a.execution,
      tone: ["failed", "unknown"].includes(a.execution)
        ? "error"
        : ["creating", "queued", "submitting", "needs_launch"].includes(
              a.execution,
            )
          ? "warning"
          : a.execution === "running"
            ? "success"
            : "muted",
    };
  }
  function detailLines(a, width, full) {
    if (!a)
      return [
        color(
          "muted",
          input.getValue()
            ? "No matches."
            : tab === "channels"
              ? "No channels to inspect."
              : "No agents to inspect.",
        ),
      ];
    const lines = [
      color(
        "accent",
        theme.bold(
          `${clean(a.name)}${a.agent_id === snapshot.root ? " · root controller" : ""}`,
        ),
      ),
    ];
    const paragraph = (text, tone = "text") => {
      for (const line of String(text ?? "").split(/\r?\n/))
        lines.push(...wrap(color(tone, clean(line)), Math.max(1, width)));
    };
    const field = (name, value, tone = "text") => {
      const key = `${name}: `;
      const parts = wrap(
        clean(value ?? "—"),
        Math.max(1, width - Math.min(12, key.length)),
      );
      lines.push(color("muted", key) + color(tone, parts[0] ?? ""));
      for (const rest of parts.slice(1))
        lines.push(" ".repeat(Math.min(12, key.length)) + color(tone, rest));
    };
    if (a.channel) {
      field("Channel", `#${a.name}`);
      field(
        "Messages",
        `${a.message_count ?? "—"} · ${a.members?.length ?? 0} members`,
      );
      const detail = full
        ? detailCache.get(a.agent_id)
        : { messages: a.recent_messages };
      lines.push(
        "",
        color(
          "muted",
          full
            ? "Channel history · sender / time / content"
            : "Recent messages · Enter full history",
        ),
      );
      if (full && detailErrors.has(a.agent_id))
        paragraph(detailErrors.get(a.agent_id), "error");
      else if (full && detailPending.has(a.agent_id))
        paragraph("Loading…", "muted");
      else if (!detail?.messages?.length)
        paragraph(
          full && channelMessageQuery(input.getValue())
            ? "No messages match this content search."
            : "No channel messages yet.",
          "muted",
        );
      else
        for (const m of detail.messages) {
          paragraph(
            `${m.sender_name_at_send || label(m.sender_agent_id)} · ${clock(m.created_at)} · #${a.name}`,
            "accent",
          );
          paragraph(m.content);
          lines.push("");
        }
      if (full && detail?.has_more)
        paragraph("N: load next page · msg:TEXT searches content", "muted");
      if (full) {
        lines.push("", color("muted", "Channel metadata"));
        paragraph(a.description || "No description yet.");
        field("Status", a.status || "—");
        field("Members", (a.members ?? []).map(label).join(", ") || "None");
        field("Updated by", label(a.updated_by));
      }
      return lines.map((line) => fit(line, width));
    }
    const state = stateOf(a);
    field("State", `${state.text} · ${a.participation}`, state.tone);
    paragraph(a.status_text || "No public work status.");
    lines.push("");
    field("Agent", a.agent_id);
    field("Parent", label(a.parent_agent_id));
    field("Context", a.context_mode);
    field("Location", a.launch_location);
    field("Owner", label(a.launch_owner_agent_id));
    field(
      "Job",
      a.job
        ? `${a.job.handle ?? "—"} · ${a.job.state ?? "unknown"}`
        : "No submitted job",
    );
    field(
      "Heartbeat",
      `${age(a.heartbeat_age_ms)}${a.heartbeat?.host ? ` · ${a.heartbeat.host}` : ""}`,
      state.text.endsWith("?") ? "warning" : "text",
    );
    field("Mailbox", `${a.pending_messages ?? 0} pending`);
    if (a.error || a.diagnostic?.error) {
      lines.push("");
      paragraph(`Attention: ${a.error ?? a.diagnostic.error}`, "error");
    }
    lines.push("", color("muted", "Assignment"));
    paragraph(
      a.assignment ||
        (a.agent_id === snapshot.root
          ? "Interactive root session. Fork subagents to delegate work."
          : "No assignment recorded."),
    );
    if (full) {
      const detail = detailCache.get(a.agent_id);
      lines.push("", color("muted", "Session / logs"));
      paragraph(
        detail?.session_path ??
          a.root_session_path ??
          `${namespace}/${a.session_ref}`,
      );
      if (detail?.log_path ?? a.launch_id)
        paragraph(
          detail?.log_path ?? `${namespace}/launches/${a.launch_id}/worker.log`,
        );
      field("Origin", label(a.forked_from_agent_id));
      field("Generation", a.generation ?? 0);
      field(
        "Build",
        a.handshake?.implementation_version ?? "No runtime handshake",
      );
      lines.push("", color("muted", "Recent received messages"));
      if (detailErrors.has(a.agent_id))
        paragraph(
          `Unable to read messages: ${detailErrors.get(a.agent_id)}`,
          "error",
        );
      else if (detailPending.has(a.agent_id)) paragraph("Loading…", "muted");
      else if (!detail?.recent_messages?.length)
        paragraph("No recent messages.", "muted");
      else
        for (const message of detail.recent_messages) {
          paragraph(message);
          lines.push("");
        }
    }
    return lines.map((line) => fit(line, width));
  }
  function listLines(width, height) {
    const list = filtered();
    selection();
    const capacity = Math.max(1, height - 2);
    pageSize = capacity;
    if (selectedIndex < listOffset) listOffset = selectedIndex;
    if (selectedIndex >= listOffset + capacity)
      listOffset = selectedIndex - capacity + 1;
    listOffset = Math.max(
      0,
      Math.min(listOffset, Math.max(0, list.length - capacity)),
    );
    const nameWidth =
      width < 40
        ? Math.max(3, width - 15)
        : Math.min(20, Math.max(12, Math.floor(width * 0.28)));
    const stateWidth = Math.min(12, Math.max(7, width - nameWidth - 4));
    const withStatus = width >= 42,
      withInbox = width >= 58;
    const row = (name, state, status = "", inbox = "") =>
      pad(name, nameWidth) +
      "  " +
      pad(state, stateWidth) +
      (withInbox ? "  " + pad(inbox, 3) : "") +
      (withStatus ? "  " + status : "");
    const rows = [
      color(
        "muted",
        fit(
          row(
            tab === "channels" ? "CHANNEL" : "AGENT",
            tab === "channels" ? "MEMBERS" : "STATE",
            tab === "channels" ? "STATUS" : "WORK STATUS",
            tab === "channels" ? "MSG" : "IN",
          ),
          width,
        ),
      ),
    ];
    if (!list.length)
      rows.push(
        color(
          "muted",
          fit(
            input.getValue()
              ? "No matches. Esc clears the filter."
              : tab === "channels"
                ? "No channels in this namespace."
                : "No agents in this namespace.",
            width,
          ),
        ),
      );
    for (const a of list.slice(listOffset, listOffset + capacity)) {
      const current = a.agent_id === selectedId,
        state = stateOf(a);
      const text = row(
        `${current ? "›" : " "} ${clean(a.name)}`,
        color(state.tone, state.text),
        clean(a.status_text),
        String(a.pending_messages ?? 0),
      );
      rows.push(
        current ? theme.bg("selectedBg", pad(text, width)) : fit(text, width),
      );
    }
    while (rows.length < height - 1) rows.push("");
    if (height >= 3)
      rows.push(
        color(
          "muted",
          fit(
            all().length === 1 &&
              all()[0].agent_id === snapshot.root &&
              !input.getValue()
              ? "No workers yet · fork_subagent starts one"
              : list.length
                ? `${selectedIndex + 1}/${list.length} selected · ${listOffset + 1}–${Math.min(listOffset + capacity, list.length)} visible`
                : "0 matches",
            width,
          ),
        ),
      );
    return rows.slice(0, height);
  }
  const component = {
    capturesViewportInput: true,
    get focused() {
      return focused;
    },
    set focused(value) {
      focused = value;
      focusInput();
    },
    refresh,
    render(width) {
      width = Math.max(1, width);
      const height = Math.max(
        1,
        Math.min(36, Math.floor((tui.terminal?.rows ?? 30) * 0.85)),
      );
      const a = selection(),
        list = filtered();
      const states = all().map(stateOf);
      const buckets = [
        ["running", (s) => s.text === "running"],
        ["idle", (s) => s.text === "idle"],
        [
          "queued",
          (s) =>
            [
              "queued",
              "creating",
              "submitting",
              "starting",
              "needs_launch",
            ].includes(s.text),
        ],
        [
          "stopped",
          (s) =>
            ["stopped", "stopping", "exited", "retired", "sleeping"].includes(
              s.text,
            ),
        ],
        ["stale", (s) => s.text.endsWith("?")],
        ["attention", (s) => s.tone === "error"],
      ];
      const counts =
        tab === "channels"
          ? `${all().length} channels · Enter opens history · msg:TEXT filters message content`
          : [
              `${all().length} agent${all().length === 1 ? "" : "s"}`,
              `${all().filter((a) => a.agent_id !== snapshot.root).length} workers`,
              ...buckets
                .map(([name, test]) => [name, states.filter(test).length])
                .filter(([, count]) => count)
                .map(([name, count]) => `${count} ${name}`),
            ].join(" · ");
      const escapeHint = input.getValue() ? "Esc clear filter" : "Esc close";
      const help = searching
        ? "Enter applies · Esc clears search"
        : detailsMode
          ? "Esc back · ↑↓ / PgUp PgDn scroll · Ctrl+R refresh"
          : width >= 105
            ? `↑↓ / PgUp PgDn select · Enter details · / search · Ctrl+R refresh · ${escapeHint}`
            : width >= 70
              ? `↑↓ select · Enter view · / search · Ctrl+R refresh · ${escapeHint}`
              : `${escapeHint} · ↑↓ move · Enter view · / find`;
      if (width < 10 || height < 5)
        return [
          "Swarm",
          a ? `${clean(a.name)} · ${stateOf(a).text}` : "No matches",
          help,
        ]
          .slice(0, height)
          .map((line) => fit(line, width));
      const inner = width - 4,
        rule = color("borderMuted", "─".repeat(inner));
      const controls = snapshot.controls ?? [];
      let banner;
      if (error)
        banner = color(
          "error",
          `Refresh failed: ${error} · showing last good snapshot`,
        );
      else if (controls.some((c) => c.restart_set !== null)) {
        const global = controls.filter((c) => c.restart_set !== null);
        const immediate = global.some((c) => c.mode === "immediate");
        const deadline = Math.min(
          ...global.filter((c) => c.deadline != null).map((c) => c.deadline),
        );
        banner = color(
          "warning",
          `WORKER STOP BARRIER · ${immediate ? "immediate" : `graceful until ${clock(deadline)}`} · explicit resume required`,
        );
      } else if (controls.length)
        banner = color(
          "warning",
          `${controls.length} targeted stop request${controls.length === 1 ? "" : "s"} · select an agent for its state`,
        );
      else
        banner = color(
          "muted",
          `${inFlight ? "Refreshing…" : "Live"} · updated ${clock(updatedAt)} · heartbeat age is observational`,
        );
      const query = searching
        ? input.render(Math.max(1, inner - 8))[0]
        : clean(input.getValue()) || color("dim", "press / or type to filter");
      const search = color("muted", "Search: ") + query;
      const tabs = color(
        "accent",
        tab === "channels"
          ? "Agents | [Channels] · Tab switches"
          : "[Agents] | Channels · Tab switches",
      );
      const header =
        height >= 14
          ? [color("accent", counts), tabs, banner, search, rule]
          : height >= 8
            ? [
                color("accent", counts),
                error || controls.length ? banner : search,
                rule,
              ]
            : [search];
      const bodyHeight = Math.max(0, height - header.length - 3);
      let body;
      if (detailsMode) {
        const lines = detailLines(a, inner, true);
        detailLength = lines.length;
        detailPageSize = Math.max(1, bodyHeight - 1);
        detailOffset = Math.max(
          0,
          Math.min(detailOffset, Math.max(0, lines.length - detailPageSize)),
        );
        body = lines.slice(detailOffset, detailOffset + detailPageSize);
        while (body.length < bodyHeight - 1) body.push("");
        if (bodyHeight)
          body.push(
            color(
              "muted",
              `${detailOffset + 1}–${Math.min(detailOffset + detailPageSize, lines.length)} of ${lines.length} lines`,
            ),
          );
      } else if (inner >= 106 && bodyHeight >= 4) {
        const left = Math.floor(inner * 0.55),
          right = inner - left - 3;
        const leftLines = listLines(left, bodyHeight),
          rightLines = detailLines(a, right, false);
        body = Array.from(
          { length: bodyHeight },
          (_, i) =>
            pad(leftLines[i] ?? "", left) +
            color("borderMuted", " │ ") +
            fit(rightLines[i] ?? "", right),
        );
      } else if (bodyHeight >= 8) {
        const listHeight = Math.min(
          Math.max(4, list.length + 2),
          Math.floor(bodyHeight * 0.6),
        );
        body = [
          ...listLines(inner, listHeight),
          rule,
          ...detailLines(a, inner, false).slice(0, bodyHeight - listHeight - 1),
        ];
      } else body = listLines(inner, bodyHeight);
      while (body.length < bodyHeight) body.push("");
      const title = fit(
        detailsMode
          ? ` ${tab === "channels" ? "Channel" : "Agent"} details · ${clean(a?.name ?? "no selection")} `
          : tab === "channels"
            ? " Swarm · Channels "
            : " Swarm · Agents ",
        width - 4,
      );
      const top =
        color("borderAccent", "╭─") +
        color("accent", theme.bold(title)) +
        color(
          "borderAccent",
          "─".repeat(Math.max(0, width - 3 - visibleWidth(title))),
        ) +
        color("borderAccent", "╮");
      const rows = [
        ...header,
        ...body.slice(0, bodyHeight),
        color("muted", help),
      ].map(
        (line) =>
          color("borderMuted", "│ ") +
          pad(line, inner) +
          color("borderMuted", " │"),
      );
      return [
        top,
        ...rows,
        color("borderMuted", "╰" + "─".repeat(width - 2) + "╯"),
      ]
        .slice(0, height)
        .map((line) => fit(line, width));
    },
    handleInput(data) {
      if (closed) return;
      const cancel = keys.matches(data, "tui.select.cancel"),
        enter = keys.matches(data, "tui.select.confirm");
      const up = keys.matches(data, "tui.select.up"),
        down = keys.matches(data, "tui.select.down");
      const pgUp = keys.matches(data, "tui.select.pageUp"),
        pgDown = keys.matches(data, "tui.select.pageDown");
      if (matchesKey(data, "tab")) {
        tab = tab === "agents" ? "channels" : "agents";
        detailsMode = false;
        searching = false;
        selectedId =
          tab === "channels"
            ? (snapshot.channels ?? [])
                .filter((c) => c.message_count > 0)
                .map((c) => `#${c.name}`)[0]
            : undefined;
        selectedIndex = listOffset = detailOffset = 0;
        input.setValue("");
        detailCache.clear();
        focusInput();
        selection();
        void refresh();
      } else if (matchesKey(data, "ctrl+r")) {
        void refresh();
        if (detailsMode) void readDetails(true);
      } else if (searching) {
        if (cancel) {
          input.setValue("");
          if (tab === "channels") detailCache.clear();
          searching = false;
        } else if (enter) {
          searching = false;
          if (tab === "channels") {
            detailCache.clear();
            void refresh();
          }
        } else if (up || down || pgUp || pgDown) {
          const list = filtered();
          selection();
          selectedIndex = Math.max(
            0,
            Math.min(
              list.length - 1,
              selectedIndex +
                (up ? -1 : down ? 1 : pgUp ? -pageSize : pageSize),
            ),
          );
          selectedId = list[selectedIndex]?.agent_id;
        } else {
          input.handleInput(data);
          selectedIndex = 0;
          selectedId = undefined;
          listOffset = 0;
        }
        focusInput();
        selection();
      } else if (cancel) {
        if (detailsMode) {
          detailsMode = false;
          detailOffset = 0;
        } else if (input.getValue()) {
          input.setValue("");
          if (tab === "channels") detailCache.clear();
          listOffset = 0;
          selection();
        } else {
          close();
          return;
        }
      } else if (enter && selection()) {
        detailsMode = true;
        detailOffset = 0;
        void readDetails();
      } else if (data === "/" || matchesKey(data, "ctrl+f")) {
        searching = true;
        detailsMode = false;
        focusInput();
      } else if (detailsMode && tab === "channels" && data === "n") {
        void readDetails(true, true);
      } else if (detailsMode) {
        detailOffset = Math.max(
          0,
          Math.min(
            Math.max(0, detailLength - detailPageSize),
            matchesKey(data, "home")
              ? 0
              : matchesKey(data, "end")
                ? detailLength
                : detailOffset +
                  (up
                    ? -1
                    : down
                      ? 1
                      : pgUp
                        ? -detailPageSize
                        : pgDown
                          ? detailPageSize
                          : 0),
          ),
        );
      } else if (
        up ||
        down ||
        pgUp ||
        pgDown ||
        matchesKey(data, "home") ||
        matchesKey(data, "end")
      ) {
        const list = filtered();
        selection();
        selectedIndex = Math.max(
          0,
          Math.min(
            list.length - 1,
            matchesKey(data, "home")
              ? 0
              : matchesKey(data, "end")
                ? list.length - 1
                : selectedIndex +
                  (up ? -1 : down ? 1 : pgUp ? -pageSize : pageSize),
          ),
        );
        selectedId = list[selectedIndex]?.agent_id;
      } else if (data && !/[\x00-\x1f\x7f-\x9f]/.test(data)) {
        searching = true;
        detailsMode = false;
        input.handleInput(data);
        selectedIndex = 0;
        selectedId = undefined;
        listOffset = 0;
        focusInput();
        selection();
      }
      requestRender();
    },
    invalidate() {
      input.invalidate();
    },
    dispose,
  };
  selection();
  if (detailsMode) void readDetails();
  return component;
}
