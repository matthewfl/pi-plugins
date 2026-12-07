import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sdk } from "../sessions.ts";
import { createSwarmDashboard } from "../dashboard.ts";
const pi = await sdk();
const ui = await import(
  pathToFileURL(
    join(
      pi.getPackageDir(),
      "node_modules/@earendil-works/pi-tui/dist/index.js",
    ),
  ).href
);
const themes = await import(
  pathToFileURL(
    join(pi.getPackageDir(), "dist/modes/interactive/theme/theme.js"),
  ).href
);
const theme = themes.loadThemeFromPath(
  join(pi.getPackageDir(), "dist/modes/interactive/theme/dark.json"),
);
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function agent(n, extra = {}) {
  return {
    agent_id: id(n),
    name: n === 0 ? "root" : `worker-${n}`,
    parent_agent_id: n === 0 ? null : id(0),
    forked_from_agent_id: n === 0 ? null : id(0),
    launch_owner_agent_id: id(0),
    context_mode: "inherit",
    participation: "participating",
    execution: n === 0 ? "running" : "idle",
    status_text: n === 0 ? "Root controller" : `Reviewing task ${n}`,
    assignment: `Assignment ${n}: inspect files and send a report.`,
    launch_location: "self",
    generation: n === 0 ? 0 : 1,
    launch_id: n === 0 ? null : id(n + 100),
    session_ref: `agents/${id(n)}/session.jsonl`,
    heartbeat_age_ms: 500,
    pending_messages: 0,
    handshake: { implementation_version: "test-build" },
    ...extra,
  };
}
function setup(options = {}) {
  let renders = 0,
    done = 0,
    clears = 0,
    tick;
  const tui = {
    terminal: { rows: options.rows ?? 32 },
    requestRender() {
      renders++;
    },
  };
  const initial = options.initial ?? {
    agents: [agent(0), agent(1)],
    root: id(0),
    controls: [],
    latches: [],
  };
  const component = createSwarmDashboard(
    {
      tui,
      theme,
      keys: options.keys ?? new ui.KeybindingsManager(ui.TUI_KEYBINDINGS),
      done() {
        done++;
      },
      initial,
      namespace: "/shared/pi/my swarm",
      load: options.load ?? (async () => initial),
      loadDetails: options.loadDetails,
      initialAgent: options.initialAgent,
      initialTab: options.initialTab,
      loadChannelDetails: options.loadChannelDetails,
      now: () => 1700000000000,
      timers: {
        setInterval(fn) {
          tick = fn;
          return 42;
        },
        clearInterval(value) {
          assert.equal(value, 42);
          clears++;
        },
      },
    },
    ui,
  );
  component.focused = true;
  return {
    component,
    tui,
    plain: (width = 100) =>
      component.render(width).map(ui.stripTerminalSequences).join("\n"),
    get renders() {
      return renders;
    },
    get done() {
      return done;
    },
    get clears() {
      return clears;
    },
    tick: () => tick(),
  };
}
const down = "\x1b[B",
  up = "\x1b[A",
  enter = "\r",
  escape = "\x1b",
  pgDown = "\x1b[6~",
  pgUp = "\x1b[5~",
  end = "\x1b[F",
  home = "\x1b[H";
test("dashboard uses real theme/width utilities and stays bounded at tiny/narrow/wide sizes, heights, emoji and controls", () => {
  const state = {
    root: id(0),
    controls: [],
    agents: [
      agent(0),
      agent(1, {
        name: "审阅 🐝",
        status_text:
          "Long task\nwith ESC \x1b[2J and bell \x07 text " + "x".repeat(200),
      }),
    ],
  };
  const h = setup({ initial: state });
  try {
    for (const rows of [1, 4, 8, 12, 24, 48]) {
      h.tui.terminal.rows = rows;
      for (const width of [1, 8, 10, 24, 40, 80, 120, 160]) {
        const lines = h.component.render(width);
        assert(
          lines.length <= Math.max(1, Math.min(36, Math.floor(rows * 0.85))),
        );
        for (const line of lines) {
          assert(ui.visibleWidth(line) <= width, `${rows}x${width}: ${line}`);
          assert(!line.includes("\x1b[2J"));
          assert(!line.includes("\x07"));
          assert(!line.includes("\n"));
        }
      }
    }
    h.tui.terminal.rows = 32;
    assert(h.plain(150).includes("Root controller"));
    assert(h.plain(150).includes("Parent:"));
  } finally {
    h.component.dispose();
  }
});
test("root-only and empty/filter-empty states are useful rather than raw JSON", () => {
  const h = setup({
    initial: { agents: [agent(0)], root: id(0), controls: [] },
  });
  try {
    assert(h.plain(100).includes("No workers yet"));
    assert(h.plain(100).includes("fork_subagent"));
    h.component.handleInput("/");
    h.component.handleInput("missing");
    assert(h.plain().includes("No matches"));
    h.component.handleInput(escape);
    assert(h.plain().includes("Root controller"));
    h.component.handleInput(escape);
    assert.equal(h.done, 1);
    assert.equal(h.clears, 1);
  } finally {
    h.component.dispose();
  }
  const empty = setup({ initial: { agents: [], root: id(0), controls: [] } });
  try {
    empty.component.handleInput(down);
    empty.component.handleInput(enter);
    assert(empty.plain().includes("No agents"));
    assert(!empty.plain().includes("NaN"));
  } finally {
    empty.component.dispose();
  }
});
test("selection, page movement, scrolling and refresh preserve agent identity as ordering changes", async () => {
  let current = {
    root: id(0),
    controls: [],
    agents: Array.from({ length: 40 }, (_, n) => agent(n)),
  };
  const h = setup({ rows: 24, initial: current, load: async () => current });
  try {
    h.component.render(90);
    h.component.handleInput(end);
    assert(h.plain(90).includes("worker-39"));
    h.component.handleInput(pgUp);
    assert(h.plain(90).includes("selected"));
    h.component.handleInput(home);
    h.component.handleInput(down);
    h.component.handleInput(enter);
    assert(h.plain(100).includes("Agent details · worker-1"));
    h.component.handleInput(escape);
    current = { ...current, agents: [agent(99), ...current.agents] };
    await h.component.refresh();
    h.component.handleInput(enter);
    assert(h.plain(100).includes("Agent details · worker-1"));
    h.component.handleInput(escape);
    current = { ...current, agents: [agent(0)] };
    await h.component.refresh();
    h.component.handleInput(enter);
    assert(h.plain(100).includes("Agent details · root"));
  } finally {
    h.component.dispose();
  }
});
test("search uses the real Input for unicode/paste/editing and applies/closes without losing selection", () => {
  const h = setup({
    initial: {
      root: id(0),
      controls: [],
      agents: [
        agent(0),
        agent(1, { name: "审阅 🐝", status_text: "parser review" }),
      ],
    },
  });
  try {
    h.component.handleInput("/");
    h.component.handleInput("审阅");
    assert(h.plain().includes("1/1 selected"));
    assert(!h.plain().includes("2/2"));
    h.component.handleInput(enter);
    h.component.handleInput(enter);
    assert(h.plain().includes("Agent details · 审阅"));
    h.component.handleInput(escape);
    h.component.handleInput(escape);
    assert(h.plain().includes("2 agents"));
    h.component.handleInput("/");
    h.component.handleInput("worker");
    h.component.handleInput("\x7f");
    h.component.handleInput(escape);
    assert.equal(h.done, 0);
    h.component.handleInput(escape);
    assert.equal(h.done, 1);
  } finally {
    h.component.dispose();
  }
});
test("details wrap assignment/messages and scroll in the panel, with Esc returning instead of a JSON notification", async () => {
  const h = setup({
    rows: 20,
    loadDetails: async () => ({
      session_path: "/shared/session.jsonl",
      log_path: "/shared/worker.log",
      recent_messages: [
        "From peer\n" +
          Array.from({ length: 30 }, (_, n) => `report line ${n}`).join("\n"),
      ],
    }),
  });
  try {
    h.component.handleInput(down);
    h.component.handleInput(enter);
    await new Promise((r) => setImmediate(r));
    assert(h.plain(70).includes("Agent details"));
    h.component.handleInput(end);
    assert(h.plain(70).includes("report line 29"));
    h.component.handleInput(pgUp);
    h.component.handleInput(home);
    assert(h.plain(70).includes("State:"));
    h.component.handleInput(escape);
    assert(!h.plain(70).includes("Agent details ·"));
    assert.equal(h.done, 0);
  } finally {
    h.component.dispose();
  }
});
test("refresh is serialized; failure shows last good data and successful recovery clears the error", async () => {
  let resolve,
    loads = 0;
  let load = () => new Promise((r) => (resolve = r));
  const h = setup({
    load: () => {
      loads++;
      return load();
    },
  });
  try {
    const first = h.component.refresh(),
      second = h.component.refresh();
    assert.equal(first, second);
    await Promise.resolve();
    assert.equal(loads, 1);
    resolve({ agents: [agent(0), agent(2)], root: id(0), controls: [] });
    await first;
    assert(h.plain(150).includes("worker-2"));
    load = async () => {
      throw new Error("mount unavailable");
    };
    await h.component.refresh();
    assert(h.plain(150).includes("Refresh failed"));
    assert(h.plain(150).includes("worker-2"));
    load = async () => ({ agents: [agent(0)], root: id(0), controls: [] });
    await h.component.refresh();
    assert(!h.plain(150).includes("Refresh failed"));
    assert(h.plain(150).includes("No workers yet"));
  } finally {
    h.component.dispose();
  }
});
test("stop barriers, target stops, stale observations and diagnostics are clearly distinguished", () => {
  const controls = [
    {
      restart_set: [],
      targets: [id(1)],
      root_model: false,
      mode: "graceful",
      deadline: 1700000180000,
    },
  ];
  const h = setup({
    initial: { root: id(0), controls, agents: [agent(0), agent(1)] },
  });
  try {
    assert(h.plain(150).includes("WORKER STOP BARRIER"));
    assert(h.plain(150).includes("stopping"));
    assert(h.plain(150).includes("graceful"));
  } finally {
    h.component.dispose();
  }
  const single = setup({
    initial: {
      root: id(0),
      controls: [{ restart_set: null, targets: [id(1)], mode: "immediate" }],
      agents: [
        agent(0, { heartbeat_age_ms: 90000 }),
        agent(1, { execution: "exited" }),
        agent(2, { diagnostic: { state: "blocked", error: "malformed chat" } }),
      ],
    },
  });
  try {
    assert(single.plain(150).includes("targeted stop"));
    assert(single.plain(150).includes("stopped"));
    assert(single.plain(150).includes("running?"));
    assert(single.plain(150).includes("attention"));
  } finally {
    single.component.dispose();
  }
});
test("closing/disposal cancel timers and in-flight refresh/detail reads never render after close", async () => {
  let resolve, resolveDetails;
  const h = setup({
    load: () => new Promise((r) => (resolve = r)),
    loadDetails: () => new Promise((r) => (resolveDetails = r)),
  });
  const pending = h.component.refresh();
  await Promise.resolve();
  h.component.handleInput(enter);
  const before = h.renders;
  h.component.dispose();
  h.component.dispose();
  assert.equal(h.clears, 1);
  resolve({ root: id(0), agents: [], controls: [] });
  resolveDetails({ recent_messages: ["late"] });
  await pending;
  await new Promise((r) => setImmediate(r));
  assert.equal(h.renders, before);
  h.component.handleInput(escape);
  assert.equal(h.done, 0);
  await h.component.refresh();
});
test("configured navigation works and Input focus/cursor follows the dashboard focus", () => {
  const keys = new ui.KeybindingsManager(ui.TUI_KEYBINDINGS, {
    "tui.select.down": ["ctrl+n"],
  });
  const h = setup({ keys });
  try {
    h.component.handleInput("\x0e");
    h.component.handleInput(enter);
    assert(h.plain(100).includes("Agent details · worker-1"));
    h.component.handleInput(escape);
    h.component.handleInput("/");
    assert(h.component.render(100).join("\n").includes(ui.CURSOR_MARKER));
    h.component.focused = false;
    assert(!h.component.render(100).join("\n").includes(ui.CURSOR_MARKER));
    h.component.focused = true;
    h.component.handleInput("worker");
    h.component.handleInput(enter);
    assert(h.plain(100).includes("Esc clear filter"));
    h.component.handleInput(escape);
    assert(h.plain(80).includes("Esc close"));
  } finally {
    h.component.dispose();
  }
});
test("detail read failures are visible and manual refresh recovers without closing the screen", async () => {
  let fail = true;
  const h = setup({
    loadDetails: async () => {
      if (fail) throw new Error("session share offline");
      return { recent_messages: ["Recovered peer report"] };
    },
  });
  try {
    h.component.handleInput(enter);
    await new Promise((r) => setImmediate(r));
    h.component.render(100);
    h.component.handleInput(end);
    assert(h.plain(100).includes("session share offline"));
    fail = false;
    await h.component.refresh();
    await new Promise((r) => setImmediate(r));
    h.component.render(100);
    h.component.handleInput(end);
    assert(h.plain(100).includes("Recovered peer report"));
    assert(!h.plain(100).includes("Unable to read"));
    assert.equal(h.done, 0);
  } finally {
    h.component.dispose();
  }
});

test("channel tab selects populated room and previews attributed messages/count without opening details", () => {
  const messages = [
    {
      sender_name_at_send: "Alice",
      created_at: 1700000000000,
      content: "alpha visible",
    },
    {
      sender_name_at_send: "Bob",
      created_at: 1700000000001,
      content: "beta visible",
    },
  ];
  const h = setup({
    initialTab: "channels",
    initial: {
      agents: [agent(0)],
      root: id(0),
      channels: [
        {
          name: "general",
          message_count: 0,
          members: [id(0)],
          recent_messages: [],
        },
        {
          name: "parser-room",
          message_count: 2,
          members: [id(0)],
          recent_messages: messages,
        },
      ],
    },
  });
  try {
    for (const width of [70, 140]) {
      const text = h.plain(width);
      assert(text.includes("alpha visible"));
      assert(text.includes("beta visible"));
      assert(text.includes("Alice"));
      assert(text.includes("Bob"));
      assert(text.includes("Messages: 2"));
    }
  } finally {
    h.component.dispose();
  }
});

test("channels switch, metadata and message search, attributed history paging and bounded rendering", async () => {
  const initial = {
    agents: [agent(0), agent(1)],
    root: id(0),
    channels: [
      {
        name: "general",
        description: "Everyone",
        status: "Coordination",
        members: [id(0), id(1)],
      },
      {
        name: "results",
        description: "Review outcomes",
        status: "Ready",
        members: [id(1)],
      },
    ],
  };
  const queries = [],
    pages = [];
  const h = setup({
    initial,
    load: async ({ channelQuery }) => {
      queries.push(channelQuery);
      return {
        ...initial,
        channel_query: channelQuery,
        channels: initial.channels.map((c) => ({
          ...c,
          search_match: c.name === "results" && channelQuery === "needle",
        })),
      };
    },
    loadChannelDetails: async (name, query, after) => {
      pages.push({ name, query, after });
      return {
        messages: [
          {
            sender_name_at_send: "reviewer 🐝",
            created_at: 1700000000000,
            content: after ? "second needle result" : "first needle result",
          },
        ],
        next_sequence: after ? 20 : 10,
        has_more: !after,
      };
    },
  });
  try {
    h.component.handleInput("\t");
    await h.component.refresh();
    assert(h.plain(140).includes("[Channels]"));
    assert(h.plain(140).includes("general"));
    for (const rows of [4, 12, 32])
      for (const width of [1, 8, 24, 80, 160]) {
        h.tui.terminal.rows = rows;
        for (const line of h.component.render(width))
          assert(ui.visibleWidth(line) <= width);
      }
    h.tui.terminal.rows = 32;
    h.component.handleInput("needle");
    assert(h.plain().includes("No matches"));
    h.component.handleInput(enter);
    await h.component.refresh();
    assert(queries.includes("needle"));
    assert(h.plain().includes("results"));
    h.component.handleInput(enter);
    await new Promise((r) => setImmediate(r));
    h.component.render(120);
    h.component.handleInput(end);
    assert(h.plain(120).includes("reviewer 🐝"));
    assert(h.plain(120).includes("first needle result"));
    h.component.handleInput("n");
    await new Promise((r) => setImmediate(r));
    h.component.render(120);
    h.component.handleInput(end);
    assert(h.plain(120).includes("second needle result"));
    assert.equal(pages[1].after, 10);
    await h.component.refresh();
    await new Promise((r) => setImmediate(r));
    assert(
      h.plain(120).includes("second needle result"),
      "automatic metadata refresh retains browsed history pages",
    );
    assert.equal(pages.length, 2);
    h.component.handleInput("\t");
    await h.component.refresh();
    assert(h.plain(140).includes("[Agents]"));
    assert(h.plain(140).includes("Root controller"));
  } finally {
    h.component.dispose();
  }
});

test("channel details recover from read errors and ignore late reads after close", async () => {
  let fail = true,
    resolveRead;
  const initial = {
    agents: [agent(0)],
    root: id(0),
    channels: [{ name: "general", members: [id(0)] }],
  };
  const h = setup({
    initial,
    initialTab: "channels",
    loadChannelDetails: async () => {
      if (fail) throw Error("history unavailable");
      return new Promise((r) => (resolveRead = r));
    },
  });
  h.component.handleInput(enter);
  await new Promise((r) => setImmediate(r));
  assert(h.plain().includes("history unavailable"));
  fail = false;
  await h.component.refresh();
  await new Promise((r) => setImmediate(r));
  h.component.dispose();
  const before = h.renders;
  resolveRead({ messages: [{ content: "late" }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.renders, before);
  assert.equal(h.clears, 1);
});
