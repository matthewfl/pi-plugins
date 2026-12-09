# Pi swarm design

The swarm plugin gives Pi persistent subagents, attributed DMs/public channels, shared-filesystem communication, independent workers and configurable launch locations. The interactive root supplies human-facing setup, observation and execution controls. Implementation and operator instructions live in `extensions/pi-swarm/README.md` and the shipped `swarm-management` / `swarm-agent` skills.

## 1. Identity, execution and responsibility

Three lifetimes are separate:

- **Agent:** durable UUID, current parent, immutable fork origin, assignment, public status, session and mailbox.
- **Launch:** one local process/scheduler attempt, with its own UUID, generation, configuration snapshot and execution epoch.
- **Runtime:** the actual Pi process and its ownership/heartbeat/handshake observations.

Closing root leaves independent jobs running. Resuming its exact session reattaches to the same identity and pending messages. Current parent describes collaboration responsibility; launch owner describes which host can submit/query/cancel jobs. Root is the initial submission owner, so compute nodes can prepare children/messages while new job submissions wait for root when it is offline.

For A → B → C, retiring B reparents C to A while preserving B as fork origin. C continues its existing execution. Reviving B preserves the new parentage.

## 2. Namespace and storage

```text
<namespace>/
  namespace.json                  # protocol, creation build, root identity
  settings.json                   # swarm-specific launch settings
  config/revisions/<id>.json       # immutable effective configurations
  launchers/                      # versioned adapter bundles
  metadata/HEAD
  metadata/revisions/<id>.json     # registry, channels, operations, lifecycle
  metadata/lock/
  channels/<name>/channel.json
  channels/<name>/messages/<uuid>.json # self-contained attributed commits
  agents/<id>/session.jsonl
  agents/<id>/mailbox/<message>.json # self-contained DM commits
  agents/<id>/inbox/<message>.json  # repairable delivery hints
  agents/<id>/events/<event>.json   # durable launch/delivery feedback
  agents/<id>/receipts/<message>.json
  agents/<id>/control/<request>.json
  agents/<id>/runtime/             # owner, handshake, heartbeat, diagnostics
  messages/<message>.json          # idempotent preparation cache
  launches/<id>/                  # immutable request, observations, logs
  shutdown/<request>.json          # independent durable controls
```

Mailbox paths exist for retained agents, including queued/stopped/retired identities. Persist namespace-relative references and map the namespace mount when generating worker argv. The root's primary Pi session stays at its original registered path; a namespace checkpoint supports explicit restoration. Workers' authoritative sessions live in the namespace.

Use temporary files on the destination filesystem followed by atomic publication. Complete immutable records become visible together. Short metadata transactions publish a complete new revision then atomically replace HEAD for registry/subscription/lifecycle changes. Common sends publish self-contained UUID-addressed acceptance records without acquiring that lock; per-agent status, receipts and runtime observations are independent files. Session copying, model execution, adapters and fan-out happen outside the metadata lock. Chat/control polling runs separately from scheduler maintenance. Ownership claims prevent concurrent session writers. Complete same-host metadata-lock claims with matching kernel-boot/PID-namespace provenance can be reclaimed after OS-confirmed owner death with an exclusive recovery election. Hostname equality alone is insufficient across containers; runtime claims additionally require launch/containment evidence and foreign/unknown PID domains remain fenced. Timestamps remain observations.

Target deployments validate directory locking, atomic visibility and durability on their shared storage. `fs.watch` supplies latency hints, while periodic serialized rescans and startup reconciliation establish delivery progress even when remote events are missed.

## 3. Messages and channels

Protocol-1 chat envelopes carry stable random message/operation IDs, attributed sender ID/name, one DM recipient or channel, content, creation time and optional reply reference. Send acceptance commits canonical content plus a sampled recipient snapshot through exclusive publication at a channel-name-addressed or per-agent UUID filename. A commit carries its own content, tolerating out-of-order cache synchronization. Channel history resolves its folder directly; opaque ID cursors rescan unseen posts, including older timestamps arriving late. Timestamp/ID sorting is a presentation order, not a durable sequence watermark. Stable operation/message IDs coalesce concurrent retries. A sender dying before acceptance cannot hold other senders' progress; old metadata-indexed sends remain readable. Derived inbox files can be repaired after interrupted fan-out. Receipt reconciliation uses persisted Pi delivery IDs to cover append-before-receipt crashes. Receipts establish entry into history; explicit replies establish application-level completion. Peer chat is queued as Pi steering during active runs, before the next provider request after current tools, and triggers a turn when idle.

Retries of the same operation preserve its IDs/result; distinct model tool calls remain distinct operations. ID-based committed deliveries and deduplication support at-least-once delivery. Send results report acceptance separately from recipient readiness, warning about stopped, failed, offline or uncertain executions. Posts to new or empty channels retain discoverable history; joining returns recent context and first startup supplies recent general history. Asynchronous launch failures and later failed deliveries generate durable deduplicated steering notices for the parent or sender. Fork results explicitly identify unconfirmed startup; local SDK/worker preflight catches resolvable failures before allocation. External tool effects remain task-level reconciliation work after interrupted execution.

Subscribing creates a missing normalized channel. Every participating agent subscribes to `general`; retirement removes subscriptions and revival restores `general`. Sender posts remain in canonical history without echoing to its own inbox. Subscription boundaries use the committed recipient snapshot, and retirement suppresses old channel wake-ups.

Channels carry description, status, members, updated-by identity and timestamp. Public history/search is available independently of subscriptions. The human dashboard can browse/search channel metadata and attributed message history while leaving root membership unchanged. Agents use workstream rooms for ownership/questions and results/announcement rooms for outcomes and integration.

Malformed or unsupported records retain their original bytes with a visible diagnostic and successful receipts are withheld. Valid execution controls use an independent path so chat failures do not obstruct stops.

## 4. Forks, context and plugins

`fork_subagent({instructions_for_new_agent,context?:"inherit"|"clean",name?,initial_status?,launch_location?})` reserves a new identity and returns `creating`.

Default `inherit` copies full persisted session state: raw history, abandoned branches, selected leaf, compaction/context edits and plugin entries. Snapshot publication follows a finalized tool-batch boundary so the child sees completed fork/sibling results. Only swarm identity/subscriptions/ownership/delivery state are rebound.

Explicit `clean` creates a fresh conversation with the supplied assignment and normal system/project/plugin resources. Callers supply self-contained review scope when requesting independent analysis. Both modes accumulate and resume their own history afterward.

Workers use the installed SDK and normal resource discovery, including ordinary extensions and built-in tool factories. The runner initializes Pi's exported theme before extension startup hooks, supporting plugins that prepare renderers in headless mode. Plugin failures are diagnosed explicitly. A nonzero worker exit records a failed execution rather than repeatedly relaunching the same failing startup for an unread message.

Bootstrap exposes identity, current parent, origin, mode and assignment. Resume injects one persisted runtime notice per new launch with current parent/generation and retained-work guidance. This notice updates context without starting a separate model request or repeating the initial assignment. The `swarm-agent` skill explains collaboration etiquette, discovery, statuses, messages, ownership and handoffs.

## 5. Configuration and launch adapters

Defaults < actual Pi agent directory's `settings.json` < namespace `settings.json`, using the `swarm` key. Scalars replace by key; each named location is a whole replacement. `swarmRoot` is global initialization configuration. An explicit namespace binding remains authoritative.

Root automatically validates files before forks/future launch attempts and publishes a new immutable effective snapshot only when changed. `/swarm config` displays the validated result. Workers consume that shared snapshot instead of compute-host personal preferences. Invalid edits leave the previous validated revision intact and block new root launches with a diagnostic. Stop/query operations continue using the accepted attempt's original snapshot.

Accepted jobs pin config revision, location and executable entry-point digests. Later edits affect future attempts; old query/cancel/reconciliation uses the recorded adapter. Keep versioned bundles available until outstanding jobs are reconciled. Default-location edits choose placement for new children; retained agents keep their recorded named location and host binding.

Locations:

- Built-in `self` / `{type:"local"}`: detached worker/watchdog on the recorded root host.
- Script locations: literal submit/query/cancel argv and optional execution-host `namespaceMount` mapping.

Relative argv[0] resolves from its defining settings file; bare executables use PATH and other arguments stay literal. Deployment supplies Pi/plugins, credentials and existing working directories on execution hosts. Agents coordinate repository/file ownership through collaboration.

### Worker CLI

`pi-swarm-node` (or `node /absolute/package/dist/worker.mjs`) accepts:

```text
--swarm-node
--swarm-dir ABS_NAMESPACE
--swarm-agent-id UUID
--swarm-launch-id UUID
```

The launch ID resolves the immutable request: identity, generation, epoch, protocol, creation/session/configuration references and effective model. Worker validates admission, stop state and ownership before model work. Old/superseded requests fail generation/epoch checks.

### Adapter contract

```text
submit-prefix... --request ABS_REQUEST_PATH -- WORKER_ARGV...
query-prefix...  --request ABS_REQUEST_PATH
cancel-prefix... --request ABS_REQUEST_PATH
```

Forward argv after `--` unchanged. Consume request bookkeeping in the adapter; worker argv already has mapped namespace paths. Submit emits `{launch_id,handle,state:"queued"}`; query emits `{launch_id,state,handle?}` using `queued|running|completed|failed|preempted|canceled|unknown`. Cancellation emits an acknowledgement; subsequent query/runtime exit establishes termination. One JSON object goes to stdout and diagnostics to stderr.

Use launch ID as idempotency/discovery key. Preserve ambiguity after an uncertain submit and reconcile by key rather than blindly creating another job. Terminal query results certify all contained writers have stopped. Scheduler containment complements the worker's process-group watchdog.

The management skill includes the ready-to-use local workflow, argv-forwarding probe/job wrapper and illustrative Slurm submit/query/cancel adapter. Slurm examples are tested against fake scheduler programs; deployment validation covers the real site's environment and scheduler semantics.

## 6. Controls, restart and retirement

Commands are grouped under `/swarm`:

| Command                                | Behavior                                                      |
| -------------------------------------- | ------------------------------------------------------------- |
| `init [path]`                          | Bind current interactive root; create registry/mailboxes      |
| `agents` / bare `/swarm`               | Responsive searchable agent dashboard                         |
| `channels`                             | Browse/search public rooms and attributed history             |
| `inspect UUID`                         | Agent details, assignment, messages, logs/session             |
| `config`                               | Validate/read effective launch configuration                  |
| `version`                              | Shared protocol/creation provenance and actual runtime builds |
| `stop UUID [--graceful --timeout 180]` | Confirmed target execution stop                               |
| `kill-all [--graceful --timeout 180]`  | Confirmed whole-swarm stop, retaining root inspection shell   |
| `restart-all` / `resume`               | Explicitly reconcile and resume eligible retained workers     |

`init_swarm` is interactive-root setup; worker processes cannot create another swarm. Root-only `stop_swarm` and `restart_swarm` share lifecycle machinery with human commands. Root tool stop targets workers and retains root control/model work; human kill-all additionally stops root model/autowake activity.

Controls publish durable independent stop markers. Barriers hold forks, launches, wake-ups and DM revival. Receivers/watchdogs handle controls internally; graceful work is bounded by the original default 180-second deadline. Early settled workers exit promptly. Repeated requests preserve the earliest deadline and immediate mode escalates it. Scheduler cancellation is requested by the recorded capable launch owner. Observed cancellation acceptance and confirmed termination are distinct. Per-job cancellation/query errors remain separately attributed and do not delay chat/control polling or prevent other jobs' processing. Terminal jobs skip cancellation. Supervisors publish an admission marker before child creation and persist terminal outcomes independently of metadata transactions. Local pre-admission deaths can be reconciled from matching boot/PID-domain provenance, confirmed recorded supervisor PID absence and no admission marker; an admitted attempt still requires contained writer termination evidence.

Restart preserves identities, sessions, statuses, parentage, subscriptions and locations. The saved stop set identifies eligible workers. Before releasing barriers, reconcile old jobs/session owners; uncertainty remains visible and blocks replacement. Stopped selections get fresh launch IDs/generations; already-running selections remain untouched. Releasing a namespace barrier advances the epoch and subset omissions retain latches. A worker's resume notice refreshes context while preserving its initial assignment and completed work.

`end_agent` is parent/root recoverable retirement: unread DMs defer it, descendants reparent, subscriptions leave and cleanup metadata records a recovery window of at least 24 hours. Collaboration DMs may revive retired agents subject to execution stops. Completing a task normally means reporting results/status and idling.

## 7. Compatible rolling upgrades

Separate three concepts:

| Field                                 | Meaning                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------ |
| `protocol_version` / record `version` | Shared-format and behavior compatibility contract; currently 1           |
| `implementation_version`              | Exact runtime build fingerprint for provenance and diagnostics           |
| `run_epoch`                           | Authorized execution fencing generation, independent of software version |

Compatible builds support protocol 1 and can exchange the same records concurrently. Namespace `implementation_version` retains creation provenance; handshakes and launch records identify actual builds. Admission checks protocol compatibility, maintenance state, identity, epoch/generation and exclusive ownership rather than source-hash equality.

Rollout:

1. Install a compatible release at an immutable side-by-side path.
2. Reload/resume root on it; retain the namespace and existing jobs/messages/sessions.
3. Update future launcher configuration to the new package/job wrapper. Root automatically publishes the effective snapshot.
4. Drain/stop and restart workers individually or in batches. Existing compatible nodes continue; replacements resume the same histories.
5. Verify actual protocol/build handshakes with `/swarm version`.

Mixed builds must implement the namespace's active transport capability. Creation provenance and accepted launch requests remain unchanged; pre-append binaries are replaced during append transport activation rather than kept running against unreadable message records.

The explicit `chat_transport: "mailbox-v2"` namespace capability activates named, self-contained mailbox operations. Activation migrates retained legacy sends into their named destinations before publishing the marker. Activation preserves existing sends/history and requires old worker owners to be stopped; earlier binaries reject the unfamiliar marker instead of silently missing new sends. Subsequent releases implementing this capability can coexist. A new required field, changed meaning or control behavior otherwise requires a declared new protocol and a tested release-specific migration. Migrate at a quiescent checkpoint with a complete namespace backup and retained stop state. Unsupported protocol/maintenance states block ordinary work. Rollback after new accepted work must reconcile it rather than silently discard newer messages/receipts. Pi/plugin session formats remain governed by their own compatibility contracts.

## 8. Validation

Unit/isolated tests cover atomic records, concurrent metadata commits, send retries/fan-out/receipts, statuses/channels, parentage/retirement, full/clean session copying, root/worker authority, config snapshots/automatic reads, compatible builds and incompatible protocols, launch forwarding/ownership, stop/watchdogs/deadlines and retained-session resume notices. Real-theme TUI tests exercise viewport bounds, search/navigation, channel history, errors and disposal.

Real Pi CLI/RPC roots and production worker/watchdog processes collaborate through a loopback HTTP/SSE model. The suite exercises root disconnect/resume, DMs/channels, shutdown/restart and source-edit reload without namespace reset. Adapter examples use fake scheduler programs for deterministic contract tests. Real shared-storage and scheduler deployment validation checks filesystem semantics, plugin/model portability and process containment on the target site.
