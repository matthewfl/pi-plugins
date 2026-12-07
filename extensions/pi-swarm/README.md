# Pi swarm (initial implementation)

Persistent subagents communicating through a shared filesystem. No broker, SQLite, RPC chat pipe, resource budget, or workspace manager.

## Install / start

Install this directory as a Pi package, or test the extension with `pi -e /absolute/path/to/pi-swarm/index.ts`. Requires Node >=22.19 and a compatible Pi SDK (isolated tests use Pi **1.8.0**). The worker resolves the installed peer SDK, falling back to the installation owning `pi` on PATH (`PI_SWARM_PI` can select that executable).

Load `/skill:swarm-management`, then `/swarm init /shared/pi/swarm/my-namespace` or call `init_swarm`. Initialization does **not** launch anything. If a newly opened root has not persisted a normal conversation yet, send a normal prompt first; init refuses to bind a nonexistent authoritative session. The initial default is detached, host-bound `self` workers. Ask the model to call `fork_subagent` with an assignment; `context` defaults to `inherit`, or use `clean` for an unbiased review. Publication happens after the completed `turn_end` boundary commits, at the next `turn_start` or `agent_settled`, preserving sibling tool results and other plugins' boundary entries. A failed/interrupted creation remains visibly `creating`, not silently reconstructed.

Tools: `init_swarm`, `reload_swarm_config`, `fork_subagent`, `list_agents`, `search_agents`, `set_agent_status`, `send_message`, `subscribe_to_channel`, `set_channel_status`, `search_channels`, `read_channel`, `end_agent`, `stop_swarm`, `restart_swarm`.

Commands:

- `/swarm` or `/swarm agents`: live, searchable dashboard overlay (non-TUI: structured notification).
- `/swarm inspect ID`, `/swarm version`, `/swarm config`, `/swarm config reload`.
- `/swarm stop ID [--graceful] [--timeout 180]`: confirmed user action, target stop latch, no retirement.
- `/kill-full-swarm [--graceful] [--timeout 180]`: confirmed user action; stops root model/autowake but keeps shell. Root `stop_swarm` targets workers only.
- `/swarm resume`, `/swarm restart-all`: explicit root-authorized restart after old executions are confirmed stopped. Tool `restart_swarm({agent_ids:[...]})` supports subsets. Omitted workers remain latched.

### Dashboard navigation

The dashboard uses a compact agent/state/mailbox/work table and a selected-agent pane. Wide terminals show these side by side; narrower ones stack the summary, and very small terminals use a compact layout. Heartbeat age and `running?`/`idle?` distinguish stale or missing observations from confirmed state. Full-swarm barriers, targeted stops, failed refreshes and per-agent diagnostics remain visible without claiming remote processes are dead.

- **Up/Down, PageUp/PageDown, Home/End:** move through agents; selection follows agent identity across live refreshes.
- **`/`, Ctrl+F, or typing:** search names, IDs, work status, assignments, execution state and location. Pi's Input handles Unicode/editing. Enter applies the filter; Esc clears it without closing the dashboard.
- **Enter:** open full, wrapped agent details with parent/origin, location/owner, job/heartbeat/mailbox, assignment, session/log paths and recent received messages. Up/Down and page keys scroll; Esc returns to the list instead of dumping raw JSON into chat. `/swarm inspect ID` opens this view directly in TUI mode.
- **Ctrl+R:** refresh immediately. Polling is serialized; failures retain the last good snapshot and recovery clears the error.
- **Esc:** return from details, clear an active search/filter, or close the panel. Closing the UI does not stop agents or change lifecycle state. Management actions remain explicit tools/commands, not implicit selection side effects.

The dashboard is read-only. It does not launch a model, open a second writable session, send messages or change stop latches. It uses Pi's current theme and configurable selection keybindings, fits the available terminal cells/height, and releases its timer when closed.

**Development reload note:** dashboard/runtime edits change the exact source-build pin, including `dashboard.ts`. An already initialized namespace stays bound to its previous build. Do not bypass that safety check by silently rewriting `namespace.json` or reload expecting an automatic upgrade. Validate the new build in an isolated namespace first; existing swarms require the explicit stopped-cluster upgrade workflow, or a separately approved new test namespace. UI code changes alone do not modify existing swarm data. Reloadable modules use `.ts` so Pi's loader refreshes their entire dependency graph. Native ESM dependencies can retain stale exports within a running process; an isolated CLI reload regression verifies that edits produce a fresh build pin and release the previous root owner. The standalone `worker.mjs` entry point remains `.mjs` because each worker starts a fresh process.

`end_agent` is parent/root-only recoverable retirement: unread committed DMs defer it; descendants are reparented, origin preserved. DMs revive retired agents only without stop barriers. All agents participate in `general` except retired agents. Own channel posts do not echo. Cleanup deadlines are recorded (>=24h); **automatic destructive collection is deliberately not implemented**.

## Storage / guarantees

Immutable metadata snapshots are committed under an atomic `mkdir` lock with one atomic HEAD publication. Canonical attributed messages and recipient manifests precede the commit; any live process repairs inbox fanout. Recipient ordering comes from committed sequences, not filenames. Temporary files are invisible; publication uses fsync, rename, and hard links for create-only records. Watchers are hints: startup and one-second periodic scans provide delivery/reconciliation.

Receipts follow persisted custom Pi messages. Restart scans raw session delivery IDs to reconcile append-before-receipt crashes. At-least-once receipt semantics do **not** imply exactly-once tool effects. Malformed ordered chat stays on disk, gets no successful receipt, and blocks dependent chat; valid kill controls use an independent path. Runtime diagnostics appear under `agents/ID/runtime/diagnostic.json`.

Only one namespace claim may own a worker session. Root also takes a claim. Locks/claims are **never stolen based on heartbeat age**. Crashed wrappers, SIGKILLed roots, unknown scheduler submissions, and stale locks require manual verified fencing/recovery. Missing receipts, queued jobs and stale observations are not proof of failure or permission to launch duplicates.

The namespace pins protocol 1 and an exact `0.1.0+SOURCE_HASH` build derived from shipped runtime sources. The committed metadata epoch is authoritative; `namespace.json` retains its initialization epoch seed, while `/swarm version` shows the current epoch and actual node handshakes. Workers recheck pins/maintenance/epoch/launch generation before admission and ordinary commits. No migrations, rolling upgrades or silent version coercion. Use immutable installations.

### Root persistence and restoration

The interactive root keeps its **original authoritative Pi session path**; the plugin never moves a live session manager's file. A full namespace checkpoint is written on init, turn starts and agent-settled boundaries. Root binding is persisted in its original session; resume **that exact file**, not `--continue` or a child checkpoint. Workers do not write root's checkpoint or launch another root.

For recovery when the original root session is lost: stop/fence every previous root writer first; back up the namespace; restore the checkpoint to the **recorded original path**, then explicitly resume that file. Checkpoints are completed-turn checkpoints, not synchronous replication of an active turn. Original path and root credentials must remain available on the submission host. This is an explicit root-side restoration strategy, **not** a portable root migration API. On cluster deployments, preferably start the root's original session on shared durable storage.

## Launch configuration

Plugin defaults < `~/.pi/agent/settings.json` (actual Pi agent directory) < `<namespace>/settings.json`, each under `swarm`. The plugin only reads global settings, preserving unrelated fields. Namespace cannot override `swarmRoot`. Each named location replaces the whole same-named global location.

```json
{
  "swarm": {
    "swarmRoot": "/shared/pi/swarm",
    "defaultLaunchLocation": "self",
    "launchLocations": {
      "self": { "type": "local" },
      "cluster": {
        "type": "script",
        "submit": ["/site/swarm-adapter", "submit"],
        "query": ["/site/swarm-adapter", "query"],
        "cancel": ["/site/swarm-adapter", "cancel"],
        "namespaceMount": "/compute/shared/pi/swarm"
      }
    }
  }
}
```

Root approves changes with `reload_swarm_config`; remote workers use the approved revision, never their host's personal swarm settings. Per-swarm files omit `swarmRoot`. Relative argv[0] containing `/` resolves from the defining settings directory; bare names use PATH. All remaining arguments stay literal. Interpreter script arguments must be absolute. Entry-point digests pin file-backed adapter commands; PATH tools, interpreters, dependencies and environments remain deployment-managed. Use immutable executable bundles.

Launch owners are conservatively the root in this initial release, including local launches. Child-created forks and offline-worker DMs commit durable `needs_launch` metadata; root's background scanner coalesces/reconciles those records without a model turn. Root offline means **submission waits**; existing detached workers continue. `self` stays bound to root's host. There is no automatic capable-owner delegation or cross-host placement migration.

### Worker entry point (important)

The actual executable is **`pi-swarm-node`**, or `node /absolute/path/to/pi-swarm/worker.mjs`:

```sh
pi-swarm-node --swarm-node \
  --swarm-dir '/compute/shared/pi/swarm/my namespace' \
  --swarm-agent-id UUID --swarm-launch-id UUID
```

All four flags are mandatory and exclusive; unknown/session-selection/prompt flags fail. These are **not Pi core CLI flags**: `pi --swarm-node` is not implemented. A cluster wrapper must execute this worker entry point, not ordinary `pi`. No `--continue`/fresh-session fallback. Destination mount translation is generated by the root; a namespace outside configured `swarmRoot` cannot be mount-mapped ambiguously.

Script invocation:

```
submitExecutable prefixArgs... --request SUBMISSION_HOST_REQUEST.json -- WORKER_ARGS...
queryExecutable  prefixArgs... --request SUBMISSION_HOST_REQUEST.json
cancelExecutable prefixArgs... --request SUBMISSION_HOST_REQUEST.json
```

Submit consumes `--request`, forwards **only** argv after `--`, and emits only:
`{"launch_id":"UUID","handle":"job-id","state":"queued"}` on stdout. Diagnostics go to stderr. Query returns `{ "launch_id":"UUID", "state":"queued|running|completed|failed|preempted|canceled|unknown", "handle":"optional" }`. Cancel returns JSON and remains **unconfirmed** until terminal query or wrapper exit. Query terminal status must mean the entire contained job is no longer capable of writing. An existing ownership claim still blocks restart; scheduler evidence is not automatically used to delete it.

Submit is attempted once per approved launch; interruption/ambiguous acceptance is shown as unknown, never blind-resubmitted. A query adapter should discover by **launch ID**, even if no submission handle was persisted. Without query/cancel, queued/unknown remote jobs may need manual scheduler reconciliation. The initial UI reports observations; it does not provide a dangerous “assume dead” button. Inspect logs and immutable requests under `launches/ID/`.

## Shutdown / recovery limits

A lock-independent durable shutdown marker inhibits forks, launches, autowake and DM revival. Restart releases only the exact markers it reconciled, so a stop published during an epoch transition remains effective. Restart reconciles every old epoch worker before releasing a full barrier. New attempts keep agent/session IDs and get fresh launch IDs/generations; subset omissions stay latched. A late old job fails admission. Stopping does not retire/reparent or delete agents.

Every local/cluster worker has a **separate wrapper watchdog process**. It can TERM/KILL its Pi child process group even when the Pi event loop is stuck. Graceful mode sends wrap-up context and targets the original deadline (default 180s), or exits early when idle/settled. Root can also request cancellation through pinned cluster adapters. Escaped subprocesses, partitioned filesystems, suspended wrappers and unavailable schedulers cannot be claimed killed; a scheduler/container must contain the full job. Cancellation acceptance alone is not exit confirmation.

Initial limitations:

- Single-user trusted POSIX-like filesystem only; hardlink, rename, mkdir and fsync semantics must be tested on the **real shared mount**. Local tests do not establish NFS correctness, crash durability, security or clock synchronization.
- No auto lock/ownership stealing, automatic destructive cleanup, idle suspension, delegated launch owners, full creation-journal replay, or general migration/upgrade controller. Keep retained state for manual recovery. A restart blocked on unknown old jobs requires another explicit restart call after reconciliation; it does not autonomously release a stop barrier later.
- The dashboard has a responsive table/details view rather than the full tree/action-pane design. Management commands/tools provide actions; inspection stays read-only. Non-TUI notifications need a host notification consumer.
- Root model abort uses public `ctx.abort`; the interactive host controls its own queue semantics. The worker host explicitly clears queued work, and the external watchdog enforces worker termination. Live root streaming/queue behavior needs validation with the installed UI/extensions.
- Child runtime loads ordinary project/global resources plus swarm, codemode/tool-search/MCP. CLI-only in-memory plugins/flags, custom prompt flags and process-local plugin objects are not cloned. Persisted plugin entries are copied; external plugin databases and credentials are not. Compute-node workspace/config/extensions must exist. This is not filesystem isolation.
- Grace deadline enforcement depends on host clocks and scheduler/filesystem availability. Use synchronized clocks. No hard bound is claimed across arbitrary partitions/skew; overdue remote states remain unconfirmed.
- A crashed process leaving an ownership claim intentionally blocks automatic restart. Confirm termination, archive diagnostics and explicitly remove only the verified dead claim/lock while all former writers are fenced. Do not delete unknown claims or rewrite version pins to make errors disappear.

## Tests

```
npm install
npm test
npm run test:e2e   # just the real CLI/RPC swarm scenario
npm run check
npm run typecheck
```

Tests use temporary directories, independent Node processes, the installed Pi SDK and a **loopback fake OpenAI-compatible model**. No paid/provider calls, live-session reload, actual cluster jobs or real shared mount are required. They cover full-session/clean replay, finalized fork tool pairs, config replacement/artifact pins, concurrent commits, fanout repair, receipt reconciliation, status/channels/reparenting, stop latches, stale launch rejection, independent stuck-event-loop watchdog, forwarding with spaces, and a real persistent worker's idle/chat/stop/resume path. Real TUI/model/scheduler/shared-filesystem testing is the next step.

### Real CLI/RPC end-to-end test

`test/rpc-e2e.test.mjs` starts the **installed `pi --mode rpc` CLI** as a subprocess and drives JSONL stdin/stdout from a separate Node test process. `test/e2e/rpc-process.mjs` implements LF-only framing, correlated command IDs, streamed events, `agent_settled` waits, confirmation-dialog replies, and orderly EOF shutdown. The only substituted component is the HTTP model endpoint: `test/e2e/scripted-model.mjs` serves real OpenAI-compatible SSE text and fragmented tool calls on a loopback port.

The process topology is the production one: a normal CLI/RPC root plus **two actual detached worker/watchdog pairs**, whose agent sessions use the existing SDK worker host. Workers are not replaced with RPC stubs or mock AgentSessions; they exchange chat through real committed filesystem messages, not RPC. The test then starts a **second normal CLI/RPC root process** to resume the first root's exact session. It does not introduce a different RPC-based worker implementation solely for testing.

The scenario verifies:

- Real model-issued default-inherited and explicit-clean forks, distinct OS worker/watchdog processes, parent bindings, and inherited-only parent history.
- Real `list_agents`, status, peer ping/pong with sender/reply IDs, public `general` delivery without self-echo, and a built-in `write` tool creating an artifact. Unicode separators and slash-command-like peer content remain literal data.
- Root exits through RPC stdin EOF while workers continue collaborating; its mailbox retains an unacknowledged report. A fresh CLI root resumes, automatically receives it, and sends an acknowledgment.
- Human `/kill-full-swarm` confirmation through the RPC UI subprotocol, actual confirmed worker exits without model cooperation, and the root RPC shell remaining usable.
- Root model calls `restart_swarm`, giving the same agent/session IDs fresh launch IDs, generations and OS processes. Existing transcript entries/receipts remain intact and no assignment/chat is replayed. Normal model-selection bookkeeping on resume is allowed.
- A second graceful idle stop and final cleanup of every executing test worker/watchdog/root process.

Run from this directory with `npm run test:e2e` (also included in `npm test`). Requires the installed Pi CLI, Node and a POSIX filesystem/process environment; tested with Pi 1.8.0. Set `PI_SWARM_PI=/absolute/path/to/pi` to select another installed executable. The test uses an isolated temporary HOME, agent directory, workspace, session storage and shared namespace, with no inherited provider credentials and automatic network activity disabled. Model HTTP traffic goes only to the local fake endpoint. No modifications/reload of the current Pi session or user's settings are performed.

On failure the sandbox is retained and its path printed, including `logs/model-http.jsonl`, both RPC stdin/stdout/stderr transcripts, real worker launch logs, sessions and namespace state. Set `PI_SWARM_E2E_KEEP=1 npm run test:e2e` to retain successful runs too. Cleanup still stops processes even when artifacts are retained. This is local process/RPC integration coverage, **not** proof of remote scheduler, NFS durability, real-model judgment or terminal rendering behavior.

Repository regression attempts outside this package currently stop before assertions: `pi-simple-goal` cannot resolve its expected `pi-agent-core/dist/node.js`, and `pi-jtodo` references a missing old Node/Pi installation path. Those unrelated test harnesses were not modified.
