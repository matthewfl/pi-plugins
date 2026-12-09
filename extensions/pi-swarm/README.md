# Pi swarm

Persistent Pi subagents collaborate through attributed DMs and public channels on a shared filesystem. Workers run independently on this computer or through configured cluster launch adapters. The interactive root provides setup, observation and lifecycle controls.

## Start a swarm

Install this directory as a Pi package, or run `npm install && npm run build` in a checkout before using `pi -e /absolute/path/to/pi-swarm/index.ts`. Requires Node >=22.19 and Pi >=1.8.0. The published worker is compiled JavaScript in `dist/`; it runs with normal Node from `node_modules`, without TypeScript-stripping flags. Pi loads the extension's TypeScript through its own resource loader, preserving development reload support. `npm pack`/publish builds the worker automatically. Local launches pin the active Pi SDK and actual agent directory into the worker environment. Discovery also supports `PI_MANAGED_INSTALL_ROOT`, `PI_CODING_AGENT_DIR/install/current-version` and its `releases/` layout, an installed peer SDK, and `pi` on PATH. `PI_SWARM_SDK_DIR` explicitly selects a Pi package directory; `PI_SWARM_PI` selects an executable and `PI_SWARM_NODE` selects Node. Managed installs work without creating a launcher symlink.

Ask the main agent to start a swarm, or load `/skill:swarm-management`. After a normal persisted prompt, call `init_swarm({namespace_dir:"/shared/pi/swarm/project"})` or `/swarm init PATH`. The current interactive session becomes root. Setup creates the namespace; `fork_subagent` creates and launches workers. Workers already have their binding and use `swarm-agent` for collaboration guidance.

The included **`self` local adapter** is ready immediately. It launches detached workers with independent control watchdogs on the root host. For a cluster, the management skill explains how to customize a versioned submit/query/cancel bundle and includes an illustrative Slurm adapter and an argv-forwarding job wrapper.

### Fork and collaborate

`fork_subagent({instructions_for_new_agent,context?,name?,initial_status?,launch_location?})` returns a stable agent ID. Context defaults to `inherit`: an independent copy preserves persisted history, abandoned branches, selected leaf and plugin entries. `clean` starts a fresh conversation with the explicit assignment and normal Pi resources. Both modes later resume their own accumulated history.

Session publication happens after the finalized tool-batch boundary, preserving sibling tool results and other plugins' boundary entries. Workers load ordinary Pi resources/extensions, initialize the exported theme for startup renderers, and persist their assignments and messages in real Pi sessions. During side-by-side deployment each worker selects its own package's swarm extension while retaining other discovered plugins.

Peer messages enter Pi as steering messages during active runs, before the next model request after the current turn/tools finish; idle recipients start a turn immediately. Scheduler maintenance runs separately from chat/control polling.

Use `list_agents`/`search_agents` to find peers and `set_agent_status` to describe work. `send_message` addresses a UUID or a channel. `subscribe_to_channel` creates a missing room, and `set_channel_status` maintains discoverable metadata. Participating agents belong to `general`. Channel posts show sender identity and timestamp; senders read their own posts in history rather than receiving an inbox echo. `search_channels` searches metadata or message content; `read_channel` paginates history with an opaque ID cursor. Posting to a new channel creates its history folder. A post with no other subscribers returns a warning and remains available to future subscribers, whose subscription result includes recent history. Initial worker startup also supplies recent `general` history as peer context.

Send results distinguish durable acceptance from delivery: per-recipient observations and warnings identify stopped, failed, offline, queued or uncertain recipients. Deferred messages remain retained; explicit replies establish task completion. Publication errors identify the destination, phase and message ID; a post accepted before a repair failure is reported as accepted with a warning. Fork results explicitly identify unconfirmed startup; runtime startup failures and later undeliverable messages generate durable, deduplicated steering notices for the parent/sender, including launch diagnostics. Fix startup and explicitly restart the retained agent rather than repeatedly forking replacements.

Tools: `init_swarm`, `fork_subagent`, `list_agents`, `search_agents`, `set_agent_status`, `send_message`, `subscribe_to_channel`, `set_channel_status`, `search_channels`, `read_channel`, `end_agent`, `stop_swarm`, `restart_swarm`.

## User interface and controls

| Command                                       | Action                                                       |
| --------------------------------------------- | ------------------------------------------------------------ |
| `/swarm`, `/swarm agents`                     | Live searchable agents and selected-agent summary            |
| `/swarm channels`                             | Public channel list, metadata, membership and history        |
| `/swarm inspect UUID`                         | Full agent details/messages/session/log references           |
| `/swarm config`                               | Current validated configuration and source layers            |
| `/swarm version`                              | Protocol, namespace creation build and actual runtime builds |
| `/swarm stop UUID [--graceful --timeout 180]` | Confirmed target execution stop                              |
| `/swarm kill-all [--graceful --timeout 180]`  | Confirmed whole-swarm stop; root shell remains available     |
| `/swarm restart-all`, `/swarm resume`         | Resume eligible retained workers after reconciliation        |

The dashboard adapts to wide/narrow terminals and uses Pi's theme and selection keybindings. **Tab** switches Agents/Channels. **Up/Down, PageUp/PageDown, Home/End** navigate. Channels select a populated room when available and show attributed recent-message previews plus actual message counts. **Enter** opens scrollable full history. **`/`, Ctrl+F or typing** finds channels by name/metadata or message matches without narrowing their opened history; use **`msg:TEXT`** to explicitly filter message contents. **N** loads the next channel-history page. **Ctrl+R** refreshes; **Esc** returns, clears search, or closes. Refresh is serialized and retains the last good snapshot on failure. The channel view reads public history while leaving agent subscriptions unchanged. RPC/headless commands provide structured notifications.

Heartbeat age and `running?`/`idle?` distinguish stale observations. Stop barriers, targeted stops, job uncertainty and runtime diagnostics remain visible. Explicit management commands/tools control execution; browsing is read-only.

### Stop and restart behavior

Stop controls are persisted and handled by extensions/watchdogs independently of model cooperation. Graceful mode gives active workers up to 180 seconds (configurable) for final reports, then enforces termination. An immediate request escalates the same stop state. Deadlines retain their original timing across duplicate/delayed observations. Scheduler cancellation supplies deployment-level job containment.

Human `kill-all` stops root model/autowake activity and workers while retaining the root inspection shell. Root tool `stop_swarm` targets workers and leaves root model work available. Durable barriers hold future starts and automatic wake-ups until explicit restart.

`restart_swarm` / `restart-all` retains agent IDs, sessions, parentage, subscriptions, status and launch locations. It reconciles previous processes/jobs before starting replacements. Eligible stopped workers get fresh launch IDs/generations; already-running workers stay running. Subset omissions remain latched. Each resumed session gets one persisted `pi-swarm-resumed` notice for that launch, with current parent/generation and instructions to continue retained work. The notice itself starts no extra model turn; pending collaboration messages drive work normally. The original assignment is delivered only once.

Local launch supervision persists an admission marker before creating the Pi child. Admission failures record terminal outcomes and release ownership independently of metadata writes. If a local supervisor dies before admission, its recorded PID's confirmed absence and the missing admission marker allow reconciliation; an admitted attempt still requires confirmed child containment/exit. Script jobs use their pinned query adapter. Cancellation failures identify the job and are retried independently; completed jobs are skipped, and cancellation acceptance alone does not certify termination.

`end_agent` is recoverable retirement, authorized for parent/root: descendants transfer to the nearest responsible parent and fork origin remains. Unread DMs defer retirement. Later DMs can revive a retired agent when execution barriers allow it; revival restores `general`. Cleanup deadlines provide a recovery window of at least 24 hours, with retained records available for inspection.

## Configuration

Settings precedence: built-in defaults < actual Pi agent directory's `settings.json` < `<namespace>/settings.json`, under `swarm`. Each same-named launch location is a whole replacement. Namespace settings customize that swarm while global defaults remain reusable.

```json
{
  "swarm": {
    "defaultLaunchLocation": "self",
    "retirementGraceHours": 24,
    "launchLocations": { "self": { "type": "local" } }
  }
}
```

The root automatically reads/validates files before future forks and background launches and publishes a shared immutable effective revision when settings change. `/swarm config` performs the same validation and displays it. Workers use the root-published configuration rather than compute-node personal preferences. Invalid edits leave the last validated snapshot intact and block new root launches with a diagnostic; existing attempts retain their configuration. Stop processing uses existing attempt snapshots independently.

Every accepted launch records its config revision. Later file edits affect future attempts; retry/query/cancel use the original adapter and its recorded entry-point digest. Keep versioned executable bundles available for outstanding jobs. A default-location change affects new agents; retained agents keep their selected named location. Global-only `swarmRoot` controls initialization defaults; an explicit namespace path remains authoritative.

Script location example:

```json
{
  "swarm": {
    "defaultLaunchLocation": "cluster",
    "launchLocations": {
      "cluster": {
        "type": "script",
        "submit": ["./launchers/v1/adapter", "submit"],
        "query": ["./launchers/v1/adapter", "query"],
        "cancel": ["./launchers/v1/adapter", "cancel"],
        "namespaceMount": "/compute/shared/pi/swarm"
      }
    }
  }
}
```

Relative argv[0] resolves from the defining settings directory; bare names use PATH. Remaining arguments are literal; use absolute interpreter script arguments. `namespaceMount` maps global `swarmRoot` to the execution-host mount while preserving the namespace suffix. Deployment supplies existing working directories, code, plugins and credentials on each host.

## Launch adapter contract

Worker entry point: **`pi-swarm-node`**, or `node /absolute/package/dist/worker.mjs`, followed by exactly:

```sh
pi-swarm-node --swarm-node \
  --swarm-dir '/shared/pi/swarm/project' \
  --swarm-agent-id 147c91da-e5fa-49a1-a685-cf7fba95e74e \
  --swarm-launch-id e5227c7a-a346-4c2f-92df-69b43bfd15a2
```

The launch ID resolves the committed request, published session, effective model and config. Built-in local and remote job wrappers consume the same argument vector.

```text
submit-prefix... --request ABS_REQUEST.json -- WORKER_ARGS...
query-prefix...  --request ABS_REQUEST.json
cancel-prefix... --request ABS_REQUEST.json
```

Submit returns `{launch_id,handle,state:"queued"}`; query returns `{launch_id,state,handle?}` with `queued|running|completed|failed|preempted|canceled|unknown`. Cancel returns acknowledgement JSON, recorded as unconfirmed until query/runtime exit proves termination. Every adapter emits one JSON object on stdout and sends diagnostics to stderr. The plugin uses a ten-second adapter timeout.

Use launch ID for idempotency/discovery. Accepted submission is distinct from worker admission; a lost handle is reconciled by launch ID. Query terminal states certify all contained writers stopped. Pin accepted executable artifacts, preserve argv boundaries, and report uncertainty with actionable job identity. See the management skill for full implementation and fake-scheduler validation instructions.

Root is the recorded submission owner. Existing workers communicate while root is offline; new/restart submissions wait for its return. Host-bound `self` retains its placement. One session ownership claim prevents concurrent writers across hosts.

## Versions and upgrades

**Protocol 1** defines shared JSON formats and behavior. Runtime build hashes identify code for diagnosis and deployment; the namespace's `implementation_version` records its creation build. Compatible builds can run concurrently in the same namespace. Records retain version/kind validation, epoch/generation fencing and independent control handling.

This release activates the `mailbox-v2` chat transport. For a namespace created before this transport, first stop/reconcile its workers, then reload the root with this release. Root activation preserves the namespace, conversations, old sends and receipts; it refuses activation while worker ownership remains. Upgrade worker executables before resuming them. The explicit namespace transport marker makes older binaries fail closed rather than silently miss named-mailbox messages. Builds supporting this transport can then run concurrently.

For a compatible rollout, install immutable side-by-side releases, reload/resume root on the new release, update future launcher paths, then stop/restart individual workers or batches. `/swarm version` shows actual handshakes. IDs, conversations, channels, pending deliveries and receipts remain in place; a namespace reset is unnecessary. Every concurrent build must support the namespace's active chat transport. Creation provenance and existing launch requests stay unchanged, but pre-append binaries must be replaced during transport activation.

A release that changes shared meanings/required fields/control semantics must declare a new protocol and provide a tested migration at a quiescent checkpoint. Unsupported protocols and active maintenance gates block writes/startup. Back up the complete namespace before such transitions and reconcile any rollback with work accepted after the checkpoint. Pi session/plugin format compatibility remains governed by Pi and those plugins.

## Storage and recovery

Messages are self-contained JSON commits atomically published under `channels/NAME/messages/UUID.json` or `agents/UUID/mailbox/MESSAGE_UUID.json`. Each commit includes attributed content and the sampled recipient snapshot, so it remains readable when synchronization exposes it before any auxiliary cache. Independent UUID filenames avoid a shared sequence allocator; concurrent identical operation retries coalesce by stable message ID. `read_channel` resolves the channel folder directly by name and returns `next_cursor`; pass it as `cursor` to rescan unseen IDs, including older posts arriving late. Timestamp/ID ordering is for display, not a delivery watermark. Common sends, status updates, receipts, history reads and stop markers do not acquire the metadata lock. Subscription/retirement boundaries use the sender's sampled committed membership, with retirement generation checks suppressing old channel work and later DMs reviving eligible agents. Watch events provide low latency; periodic serialized rescans provide recovery when events are missed. Self-contained canonical commits repair interrupted fan-out by message ID. Persisted Pi custom-message IDs reconcile append-before-receipt crashes. Receipts mean entered history; explicit replies report completion. At-least-once delivery uses deduplication; tool effects require normal task-level reconciliation.

Internal file reads stream from fresh descriptors without relying on `fstat`. Transient `ESTALE` (including errno `-116`), `EINTR`, `EAGAIN`, `ETIMEDOUT`, `EIO`, `ENOTCONN` and `EBUSY` reads/observations retry up to four times with bounded backoff; failed partial reads restart from byte zero. Errors identify the operation and path. Private temporary-file staging and directory flushing can recover independently; an ambiguous rename/link is reconciled against exact destination bytes instead of replayed. Lock release checks its ownership token before retrying deletion and preserves replacement owners. Persistent or uncertain failures remain visible for reconciliation.

Immutable metadata revisions plus atomic HEAD publication serialize registry, subscriptions and lifecycle changes. Ownership/metadata locks retain diagnostic identity. A complete same-host metadata-lock owner with matching kernel-boot/PID-namespace provenance and a confirmed absent PID can be reclaimed by one exclusively elected reclaimer. Hostnames alone are insufficient across containers. Live processes, foreign/unknown PID domains, missing records and permission errors remain fenced; platforms without this provenance use explicit recovery. Token-specific recovery election records live beside the lock and remain as evidence, so a delayed contender cannot recreate a removed lock or delete a replacement. Session-runtime claims require launch/containment evidence as well as owner death, and are never reclaimed by ordinary lock acquisition. Uncertain old writers require containment evidence before takeover. A stale heartbeat alone is insufficient termination evidence. Malformed deliveries are preserved with diagnostics while valid stop controls have an independent path.

Root's authoritative conversation remains its exact original Pi session file. Namespace `agents/ROOT/session.jsonl` is a restoration checkpoint, not a second active writer. Resume the exact primary path. For primary-file loss, fence old root and back up state, then restore the checkpoint through a release-appropriate explicit recovery procedure. Incomplete creations, missing sessions or unknown scheduler jobs remain visible for reconciliation.

## Validation

`npm test`, `npm run typecheck`, `npm run check` exercise storage/concurrency, full/clean forks, actual SDK resources, headless plugins, stop/watchdogs, configuration snapshots, compatible builds, dashboard and real Pi RPC processes with a loopback HTTP/SSE model. `npm run test:e2e` selects the multi-process scenario. Tests isolate HOME/settings/sessions and use no provider credentials. `PI_SWARM_TEST_PLUGIN=/absolute/plugin/index.ts node --test test/worker.test.mjs` additionally exercises an installed extension through real worker startup, chat and restart. Slurm examples use fake scheduler commands; validate actual scheduler and shared-mount durability/locking on the target deployment.

RPC test diagnostics include stdin/stdout/stderr, model requests, worker logs and namespace state. Failure sandboxes are retained. `PI_SWARM_E2E_KEEP=1 npm run test:e2e` retains successful artifacts too; cleanup still stops spawned processes. The RPC model is the only substituted connection; roots are real CLI processes and workers use production SDK/watchdog code.
