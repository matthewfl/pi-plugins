# Pi swarm / subagent messaging design

**Status:** discussion draft, not an implementation. The current direction is a shared-filesystem swarm: per-agent JSON mailboxes, independent workers, and named local/script-backed launch locations. This replaces the earlier shared-SQLite design. Remaining implementation choices and filesystem assumptions are explicit below.

## 1. Core model

An agent forks its Pi conversation, assigns work to the child, and continues independently. Agents collaborate through attributed DMs and channels. They do not need a persistent connection to the parent, a central broker process, a shared database, or RPC for communication.

Separate three lifetimes:

1. **Agent identity:** durable parentage, assignment, public status, session, and mailbox.
2. **Launch/job:** a local launch attempt or scheduler job, possibly queued before any process exists.
3. **Pi process:** one execution of that agent, possibly replaced after exit, preemption, or restart.

The interactive root is an ordinary durable participant with a special human-facing role. Closing it does not terminate cluster jobs or retire their agents. Resuming it reattaches to the same root identity and mailbox.

### Retained decisions

- `fork_subagent` inherits a full independent session copy by default, including persisted plugin state; an explicit clean-context mode starts a fresh session. No shallow history references.
- Mutable current parent, immutable fork origin; retirement reparents children rather than killing them.
- Agent listing/search, public status, and initial fork status.
- Mandatory `general` for participating agents; retired agents leave channels but remain DM-revivable.
- Configurable retirement cleanup delay, proposed default about 24 hours.
- No plugin resource limits, budget governance, workspace management, or worktree enforcement.
- No swarm ID required in agent prompts/tools; the namespace is an extension/runtime binding.
- A centralized Pi swarm window, human shutdown commands, and root-agent bulk stop/restart tools. Internal controls enforce stops without worker-model cooperation; retained agents can be relaunched later.

## 2. Shared-filesystem layout

Example configured namespace:

```text
/shared/pi/swarm/<root-parent-session-id>/
  namespace.json
  settings.json                 # per-swarm configuration overrides
  config/revisions/<config-id>.json # approved effective settings snapshots
  launchers/                    # optional versioned custom launch scripts/bundles
  shutdown/<request-id>.json     # durable human/root-issued swarm stop intents
  shutdown-receipts/             # per-runtime acknowledgements/exit observations
  metadata/
    HEAD                         # points to one immutable committed revision
    revisions/<revision-id>.json # registry, membership, lifecycle projection
    lock/                        # short-lived cross-host metadata lock
  agents/<agent-id>/
    session.jsonl
    inbox/<message-id>.json
    receipts/<message-id>.json
    control/<request-id>.json
    runtime/                     # ownership, heartbeat, diagnostics
  messages/<message-id>.json     # canonical attributed content
  operations/<operation-id>/    # immutable send/fork/launch manifests
  launches/<launch-id>/          # request, scheduler handle, outcome
  launch-requests/<owner-id>/    # durable start/restart requests for that owner
  snapshots/<fork-id>.jsonl
```

This is a proposed layout, not a requirement that every field live in one particular file. Mailboxes exist for **all retained agents**, including sleeping, queued, disconnected, and retired ones—not just currently running processes.

Use namespace-relative paths in persisted records. Each launch location maps the shared namespace to its local mount path; `/shared/pi` on one host might be `/mnt/project/pi` on another. Local `~/.pi/swarm/...` remains useful for a single-host deployment, but a local home directory is not automatically shared with a cluster.

The root session must either be on shared storage or have an explicit durable root-side restoration strategy. The simplest version keeps every agent's authoritative session in the namespace, including the root. Resume uses the exact registered session, never “most recent session.” Host-local credentials, installed code, and working directories are not made portable by copying a session file.

## 3. Delivering JSON messages

### Publication

Give each message a collision-resistant random ID (for example a cryptographic UUID), reused for retries of the same send operation. Its filename is not supplied by the model and is not an ordering mechanism.

Never stream a message directly into its visible inbox filename:

1. Write a complete, validated JSON envelope to a uniquely named temporary file on the **same filesystem** as its final destination.
2. Close it and apply the durability operations supported by the deployment filesystem.
3. Atomically rename/publish it as `<message-id>.json`.
4. Ignore temporary files during inbox scans; recover abandoned temporary files as maintenance.

Atomic visibility and crash durability are different guarantees. POSIX-style rename, directory operations, permissions, and flush semantics must be tested on the target filesystem. Do not assume arbitrary network mounts or object-store gateways implement the required semantics.

A canonical message contains:

```text
version: 1, kind: chat, message_id, operation_id
sender_agent_id, sender_name_at_send
recipient_agent_id OR channel_name
created_at, reply_to?, content
```

Every delivered message shows who sent it, when, and the DM/channel context. System lifecycle events have explicit system attribution and do not themselves trigger DM revival. Validate IDs/paths/schema and reject path traversal or attempts to choose another sender identity. This is trusted-user cooperation, not a security sandbox against a process that can edit the shared files directly.

### Watching and rescanning

Use Node `fs.watch` for low-latency hints, **not as the durable queue or the only delivery mechanism**. Remote writes on NFS/SMB/cluster filesystems may not generate reliable watch events; events may be duplicated/coalesced, omit filenames, or arrive after the file is already gone.

- Attach the watcher, scan the full inbox, then rescan on hints.
- Periodically rescan even if no event arrives; poll more slowly when appropriate.
- Recreate the watcher after directory replacement or watch errors.
- Reconcile inbox/history/receipts on every process start and extension reload.
- Serialize receipt/injection work within the recipient extension; two watch callbacks must not start overlapping model runs.

This is extension-level I/O, not agent tool polling or extra model turns. A watch callback schedules a scan; it does not treat the event's filename/content as authoritative.

### Receipt, retries, and ordering

Keep canonical history and receipt IDs; an empty inbox is not proof that a requested task completed. Persist a custom Pi message with stable delivery IDs before acknowledging receipt. Reconcile the crash window between Pi session append and receipt publication on restart. Receipts mean “entered conversation history,” not “understood” or “completed.” Replies are application-level acknowledgements.

Use at-least-once delivery with deduplication, not an exactly-once side-effect promise. A retry of an already committed operation returns its stored outcome; it does not generate another random message ID. Different model-issued tool calls remain distinct operations even with identical content. Published IDs cannot be reused with different content.

Filesystem filenames, timestamps, and watch-event order do not establish a global causal order. **Proposal:** commit a recipient snapshot and ordering sequence with each send operation; inbox readers process that committed order, using IDs to deduplicate. A later fan-out file arriving first must not silently bypass an earlier known committed delivery. Gaps are repaired from manifests. Ordering can initially use the serialized metadata commit sequence rather than introducing a separate sequencer service.

## 4. Coordination without SQLite

Atomic single-file publication does **not** replace a database transaction spanning parentage, subscriptions, retirement, and startup ownership. The earlier design's transactional guarantees must be implemented explicitly or relaxed explicitly.

**Proposed baseline:** immutable operation manifests and metadata revisions, with a short filesystem lock protecting publication of the next committed metadata revision. Any live extension can perform this work; there is no dedicated coordinator process.

- Obtain a cross-host lock using a filesystem primitive validated for the target deployment (candidate: atomic directory creation).
- Stage immutable data, then publish one new metadata revision via an atomic `HEAD` replacement. Readers use one committed revision, not a mixture of independently overwritten JSON files.
- A committed revision references accepted send manifests, lifecycle/parentage changes, subscription state, and launch intents. Referenced data must be complete before commit.
- Release the lock promptly. Do not copy sessions, run models, wait for scheduler submission, or fan out to many inboxes while holding it.
- Repair derived mailbox files from committed send manifests. An inbox file is actionable only for a committed operation.

For a channel send, commit the canonical message and intended recipient snapshot first, acknowledge durable acceptance, then materialize the per-recipient files. If the sender dies midway, another live extension can finish fan-out. The manifest records actual IDs and membership revision, not “whoever happens to be subscribed when recovery runs.”

The metadata projection can initially be small JSON snapshots with revision history. This deliberately trades database transactions for a filesystem journal/projection mechanism; it is more than a collection of unrelated mutable status files. Storage/indexing optimizations are deferred until needed. Optional local search caches must remain disposable and not become shared correctness dependencies.

### Lock and ownership failures

Record owner host, runtime ID, and diagnostic timestamps. A timeout or missing heartbeat is **not proof of death**, especially during network partitions or scheduler suspension. Do not steal a lock just because it is old: use verified owner termination/scheduler evidence or explicit human recovery. Before takeover, the previous owner must be prevented from resuming writes; otherwise atomic rename alone does not fence it.

The same caution applies to the long-lived ownership claim for an agent's Pi session. Only one process may write that session, across all hosts/jobs. Ambiguous ownership blocks replacement rather than starting a second writer. Local PIDs are meaningful only with host/process identity; they are not cluster-wide addresses.

These mechanisms require a filesystem integration spike. If the deployment cannot provide reliable lock/publication semantics, document the weaker guarantee or use an appropriate external coordination adapter; do not claim shared-directory portability on every filesystem.

### Cluster/protocol versions and upgrades

A swarm needs a compatibility contract even though the initial implementation supports **only version 1**. Do not build a multi-version message translator or automatic migration engine for v1; make version boundaries explicit now so future changes fail visibly rather than corrupting shared state.

Keep three concepts separate:

| Field | Purpose |
| --- | --- |
| `protocol_version` | Namespace-wide shared-format/behavior contract: plugin messages, receipts, controls, metadata and operation/launch manifests; initially `1` |
| `implementation_version` | Required swarm-node package release/build identity; a bug-fix release may retain protocol 1 |
| `run_epoch` | Existing execution fencing token; changes on authorized bulk restart/upgrade, not a schema/software version |

`namespace.json` pins the protocol and implementation release for the whole swarm. Relevant fields could look like this (illustrative release, other namespace identity fields omitted):

```json
{
  "version": 1,
  "kind": "namespace",
  "protocol_version": 1,
  "implementation_version": "0.1.0+build.abc123",
  "run_epoch": "af1e41af-ad4b-4430-aa0b-82758fb02d5c",
  "upgrade_state": "ready"
}
```

`init_swarm` records these from the installed implementation; it does not inherit them from whichever compute node starts next. In v1, require one pinned implementation release/build across root, workers and wrappers; a protocol-compatible but different package release is still a visible mismatch unless an explicit upgrade changes the pin. This conservative rule avoids accidental mixed deployments while behavior is new. A future tested release may support an explicit compatible release range; do not infer compatibility from semver or a shared major number today.

Each plugin-owned JSON runtime record has a validated integer **`version: 1`** and a record kind (chat/control/receipt/metadata/launch/etc.). For v1 that envelope version implements namespace `protocol_version: 1`; these are not two independently negotiated numbers. Version/tag envelopes apply to plugin records, **not** arbitrary persisted Pi transcript/plugin entries: Pi's session-format version and other plugins' data remain their own compatibility concerns. User-authored global/namespace settings follow the plugin's settings validator; changing a settings key is not permission to change the namespace protocol pin.

### Mixed processes and unknown payloads

- Root/controller, worker bootstrap, launch owner and watchdog verify the namespace pin and their supported protocol/release before writing shared runtime state or starting a model. Recheck after reconnect/revision changes and before each authoritative commit, not only at initial startup. An unexpected pin change stops normal work instead of letting a live old process keep writing. Launch requests pin the same values; no extra node CLI version flag is needed because the launch ID resolves them.
- Record each admitted runtime's implementation version, supported protocol (only `[1]` initially), observed namespace pin, and Pi version in its handshake/status. `/swarm` and `/swarm version` display cluster pins, per-node actual versions, mismatches, and upgrade state. This is a file-based handshake, not a required network connection to root.
- A mismatched node fails closed without creating/replacing sessions, rewriting metadata, processing chat, or marking deliveries received. Keep diagnostics locally or through a recognized diagnostic channel; do not let an incompatible node “repair” the namespace or auto-downgrade it. An incompatible root may show a read-only version error/recovery view, not write guessed state.
- Missing/unsupported versions, unknown record kinds, malformed known-version payloads, or unknown semantic enum values are not treated as old defaults or passed raw to the model. Preserve the original bytes/ID for diagnosis, mark the delivery blocked/quarantined in a supported diagnostic record, and do **not** issue a successful receipt or delete canonical content. Quarantine is a diagnostic classification, not removal of the only recoverable copy. Block dependent ordered chat work visibly while retaining independent control processing.
- Schema-defined optional metadata/extension fields may be ignored and preserved verbatim under the same version. Unknown core fields are validation errors unless the schema explicitly marks them extensible. Changed meanings, required fields, or control semantics need a declared protocol revision rather than hoping older nodes ignore them safely.
- Stop controls must have their own validated kind/version and remain independent of chat parsing. A bad chat payload must not prevent a v1 node from consuming a valid v1 kill marker. Do not assume an old watchdog understands future control records: stop old workers using their supported protocol **before** changing the cluster pin; scheduler cancellation remains the out-of-band escape path.

Package installations must be versioned/immutable where practical. Record the executable/plugin/build identity in launch configuration and check the **actual running** version, not just a directory name or scheduler job label. Do not overwrite a shared installation in place while existing processes might lazily load changed code. Installing another version must not mutate an accepted launch's pinned argv/config; the existing immutable-adapter/config rules still apply.

### Initial upgrade procedure: explicit stop, upgrade, resume

Treat a “cluster upgrade” as an explicit human/root-controlled maintenance workflow, documented in the management skill—not automatic startup/config reload and not a v1 promise of rolling upgrades. The initial plugin needs version reporting, pin checks, a maintenance gate, and its existing stop/restart controls; no general `/swarm upgrade` migration command is assumed available yet. Define `upgrade_state` as `ready`, `stopping`, `upgrading`, or `needs_attention`: stopping allows old-version stop acknowledgements while normal starts are inhibited; upgrading permits only designated maintenance writes after quiescence.

1. Inspect versions, publish the existing durable stop barrier, save the restart set and an upgrade intent, and mark maintenance pending. Stop/cancel queued and running jobs using the **old protocol and old adapter revision**. A missing/incompatible/unreachable old node blocks upgrade; a stale heartbeat or accepted cancellation is insufficient proof of exit.
2. Confirm all old worker/wrapper writers and pending old-epoch jobs are terminated or safely fenced. Root can remain as the old-version inspection/control UI while stopping, but quiesce its normal metadata writers, fan-out, receipt repair and cleanup before snapshot/migration. Maintenance permits only the designated upgrade-controller writes; no active agent continues normal shared-state work. A root upgrading its own code hands off through a persisted operation/restart, not hot replacement halfway through a tool callback.
3. Back up the **whole namespace** at that quiescent checkpoint: metadata/revisions, canonical messages, pending delivery manifests/inboxes/receipts, sessions, settings and pinned launch artifacts. Keep IDs, parentage and unread work. Retain old binaries/adapter revisions for recovery. A copy made while remote nodes are still writing is not a consistent upgrade backup.
4. Install the selected immutable release on every required execution/submission location (or point launch adapters at a versioned container/executable). Verify it supports the current persisted protocol/data, and update the intended launcher configuration explicitly. Package-only upgrades can keep `protocol_version: 1`; changing it requires a concrete future migration with declared source/target support. If no such migration exists, refuse the protocol upgrade—editing `namespace.json` by hand is not migration.
5. If migration is needed, run it offline on staged state with validation and a recoverable upgrade journal, preserving canonical IDs/receipts/unread deliveries and the independent Pi session-format rules. Interrupted work leaves the stop barrier and `upgrade_state: needs_attention`/pending state intact. Never partially migrate live data and then admit workers. Exact migration/storage publication mechanics are future-version work, not implemented v1 behavior.
6. The designated controller commits the new implementation/protocol pin only after staging/validation succeeds, publishes a new approved launch configuration, and marks the upgrade ready while leaving the stop barrier active. Reopen the root with the matching release. It verifies pins/ownership and resumes the saved eligible agents through the existing authorized restart operation, which creates a fresh run epoch and launch IDs.
7. Every new worker proves its actual release/protocol before session ownership/model work. A delayed old job fails the release/protocol/epoch checks instead of rejoining. Record per-location readiness and per-agent outcomes; installed code on the main host alone is not proof that compute jobs use it.

An upgrade-controller record serializes this workflow; it is durable coordination data, not a new daemon. Config reload, extension reload, normal root reconnect, `restart_swarm`, and DMs cannot bypass maintenance or silently change the cluster pin. Only a designated maintenance operation may complete/abort it. If the old root cannot read a newer namespace, use the matching release or restore the backup rather than let it reset the version.

Rollback before new-version writes may restore the validated checkpoint/release under the same stop barrier. Once new-version work has run, do **not** silently restore an old snapshot and discard accepted messages or receipts: first stop all writers again and require an explicit supported reverse migration or a human-approved recovery plan that identifies any lost/reconciled work. Shared filesystem backups do not undo external tool effects. Leave maintenance/stop state visible when rollback safety is unknown.

## 5. Channels, status, and parentage

### Registry and public status

Registry metadata separates:

- `agent_id`, optional `name`, assignment, session reference, and immutable creation `context_mode` (`inherit` or `clean`).
- `parent_agent_id` (current responsibility) and `forked_from_agent_id` (immutable origin).
- `status_text` and `status_updated_at` (agent-authored work description).
- Lifecycle intent, runtime observation, launch location, launch ID/job handle, host/runtime identity, actual implementation/Pi versions and protocol compatibility observations.
- `launch_owner_agent_id`: the participant whose host/configuration can submit this agent's jobs (often the main/root agent), distinct from its collaboration parent.

Status is not lifecycle. “Investigating parser failures” can remain the work description while the scheduler says `queued` or `preempted`. Listing/search reports observation age rather than claiming a stale heartbeat is current truth. Launch hooks and a child status update merge different fields under the metadata protocol; one must not overwrite the other's data.

### Channels

Subscribing to a missing channel creates it through the metadata commit protocol. Normalized channel names identify rooms; do not use unvalidated names as literal filesystem paths. Subscriptions are notification membership, not access control. Public channel history uses canonical messages plus committed send manifests, not one agent's disposable inbox.

`general` is mandatory for participating agents, including sleeping/queued ones. A channel send creates inbox work and requests a wake where appropriate. A queued job receives more pending work, **not another job for each new message**. Sender posts do not echo into the sender's inbox. Retirement removes every subscription, including `general`; revival restores only `general`.

Subscription changes take effect at a committed metadata revision. A send's recipient snapshot fixes that boundary. Already committed deliveries remain valid after ordinary unsubscription; retirement explicitly suppresses old pending channel deliveries so they cannot undo retirement. Channel description/status updates record who changed them and when.

### Reparenting

For `A -> B -> C`, retiring B transfers C's current parent to A in one committed metadata revision. C keeps running, with B retained as fork origin. Choose the nearest non-retired ancestor if several ancestors retire. The root remains the anchor even while its process is absent.

Reviving B does not move C back. Refresh current-parent context on resume and via attributed system notifications. Parent-only retirement authority is checked against the same committed parentage state. Retirement racing with a fork must either reject/cancel an unpublished child or assign the accepted child to the surviving parent; never strand it beneath a retired agent.

## 6. Subagent creation and context modes

The tool is **`fork_subagent`**, with `context: "inherit" | "clean"`. Omitting `context` means **`"inherit"`**. Keep the string enum rather than a boolean: the call communicates its meaning directly, and the schema validates the two explicit choices. Both modes create an independent agent/session; neither replaces the parent's active session. Record the resolved mode in the creation operation and agent metadata so retries/recovery cannot silently change it.

### Inherited context (default)

Preserve a full independent Pi session snapshot: persisted plugin entries, raw history, abandoned branches, compaction/context edits, and the correct active leaf. Only the active branch contributes to model context. Reset only swarm-specific identity, subscriptions, process claims, and inbox receipts. Other plugins replay their copied persisted state normally.

In-memory objects, external plugin databases, subprocesses, and host-local dependencies are not cloned. A full JSONL copy enables persisted-state replay but cannot guarantee arbitrary plugin portability across hosts. This is still a full copy, not a shallow history reference.

### Clean context (explicit opt-in)

With `context: "clean"`, create a new empty Pi session rather than copying/importing parent entries. Its first task is the explicitly supplied `instructions_for_new_agent` plus the normal child identity/bootstrap. Do not insert the parent's conversation, reasoning, tool outputs, compaction summaries, prior tasks, or session-local plugin entries—even as an automatically generated summary.

Use the same effective model/thinking level, ordinary system/project instructions, plugin/resource configuration, workspace, and launch selection rules as other children. Plugins initialize as they would in a new session, rather than replaying the parent's session-local state. External/shared plugin stores, project files, and subsequent DMs/channels remain accessible under normal rules: clean context is fresh conversational context, **not** filesystem, plugin-external-state, or security isolation.

For a fresh review, explicitly identify the changes/files/commit and review criteria in the assignment; do not depend on “review what we just discussed.” The child can inspect those artifacts without inheriting the parent's discussion or self-assessment. Explicitly supplied task content is intentionally visible, so the caller remains responsible for not including biasing rationale there.

### Creation boundary and bootstrap

`fork_subagent` reserves a child ID, resolved context mode, initial public status, assignment, and selected launch location, then returns `creating`. In inherited mode, capture the full snapshot at a verified completed tool-batch boundary (candidate: `turn_end`) after the fork result and sibling tool results exist. Do not wait inside the tool for itself to finish, or copy a live partially written file. Clean mode needs no parent-history snapshot; it can use the same deferred creation pipeline to publish a fresh session instead.

Publish the completed child session before submitting any job. Queued DMs wait behind child bootstrap in both modes. Give each child a fresh Pi identity, independent swarm-runtime binding, and only `general` membership. Parentage, initial status, launch owner/location, messaging, and recoverable retirement behave identically in both modes.

A session adapter must verify inherited header identity, active-leaf reconstruction, and plugin replay, plus clean-session initialization, against the chosen Pi version. RPC `fork`/`clone` are not assumed to implement this parent-preserving operation. Failure before session publication is visible; never silently fall back from inherited to clean context (or vice versa) to hide a creation error.

Child bootstrap supplies its ID, current parent, fork origin, context mode, explicit assignment, initial status, and `general` membership—not a model-facing swarm ID. Refresh identity/parentage after restart/compaction without repeating completed work. The mode applies **only at creation**: a clean-created agent resumes its own accumulated session/history on wake, restart, or DM revival; it does not become empty again.

## 7. Configuration, initialization, and launch locations

### Global defaults and per-swarm settings

Read user defaults from **`~/.pi/agent/settings.json`**, under a proposed plugin-owned `swarm` key. Resolve the actual Pi agent directory if configured differently. This adds plugin configuration; it is not a claim that Pi's built-in settings schema already defines these fields. Preserve unrelated Pi settings when editing the file.

The namespace's **`<swarm-dir>/settings.json`** uses the same `swarm` object for local overrides. It is plugin data, not a project `.pi/settings.json`, and does not override ordinary Pi model/UI settings or those on other hosts. For this design, plugin configuration has two file layers; project settings are not an implicit third swarm-launch layer.

Global example (merge this key into existing `~/.pi/agent/settings.json`, do not replace that whole file):

```json
{
  "swarm": {
    "swarmRoot": "/shared/pi/swarm",
    "defaultLaunchLocation": "self",
    "launchLocations": {
      "self": { "type": "local" },
      "site-cluster": {
        "type": "script",
        "submit": ["/site/pi-launch", "submit"],
        "query": ["/site/pi-launch", "query"],
        "cancel": ["/site/pi-launch", "cancel"],
        "namespaceMount": "/mnt/project/pi/swarm"
      }
    }
  }
}
```

A swarm can select that inherited location or define its own adapter. Namespace-local example:

```json
{
  "swarm": {
    "defaultLaunchLocation": "this-swarm-cluster",
    "launchLocations": {
      "this-swarm-cluster": {
        "type": "script",
        "submit": ["./launchers/cluster-v1/launch.sh", "submit"],
        "query": ["./launchers/cluster-v1/launch.sh", "query"],
        "cancel": ["./launchers/cluster-v1/launch.sh", "cancel"],
        "namespaceMount": "/mnt/project/pi/swarm"
      }
    }
  }
}
```

Precedence and resolution:

1. Plugin defaults (including built-in `self`) < global `swarm` settings < namespace `swarm` overrides. `fork_subagent({ launch_location })` selects among the resulting named locations, overriding the default selection rather than injecting a new executable command.
2. Merge top-level scalar fields by replacement and `launchLocations` by location name. A namespace definition **replaces the entire same-named location**, not arbitrary nested fields; this avoids accidentally retaining an old site's `cancel` command when replacing its `submit`. Each script location supplies its full intended contract; absent optional query/cancel capabilities remain visibly absent.
3. Relative executable paths containing `/` resolve relative to the file defining that location: the Pi agent directory for global definitions, and the namespace directory for per-swarm definitions. Bare executable names use the launch owner's `PATH`. Other argv elements remain literal; the plugin must not rewrite arbitrary arguments as paths or expand shell expressions. If configuring an explicit interpreter, supply an absolute script argument (or an executable bundle wrapper), since only argv[0] is normalized. The script resolves its own support files relative to its bundle/script directory, not the caller's cwd.
4. `swarmRoot` is a **global initialization default**, not an override capable of moving an already bound namespace; reject it in namespace overrides rather than silently relocate the swarm. The explicit/registered namespace path is authoritative. `namespaceMount` remains the destination-host mapping of the shared storage root; worker argv appends the namespace's relative suffix exactly as before. If an explicit namespace is outside that root and no unambiguous destination mapping is available, fail validation rather than guess a suffix. Local launch-script paths are resolved on the submission host, not mistaken for compute-node mount paths.
5. Invalid JSON/schema, an unknown default/selected location, nonexistent required scripts, or incomplete location configuration fail validation without launching anything. File edits use atomic publication; partially written settings must not become an approved configuration.

Only the root/submission-capable controller resolves its applicable global defaults and namespace overrides into an approved **effective configuration revision**. Publish that snapshot through the metadata protocol, with source paths/revisions and resolved location definitions. A remote worker reads the approved revision referenced by its launch request; it does **not** overlay the compute node's own `~/.pi/agent/settings.json` and silently get a different scheduler command.

Changing files does not mutate submitted jobs. Root `reload_swarm_config({})` (or `/swarm config reload`) validates and publishes a new revision for future launch attempts. Pending/submitted requests remain bound to their recorded revision until explicitly replaced/reconciled; retries, query, and cancel use the original attempt's location/adapter rather than the latest global default. Existing agents retain their location name/launch owner; selecting a new default mainly affects new children. Any deliberate migration remains explicit and requires old ownership resolution.

Pin executable artifacts as well as JSON where practical: use versioned immutable adapter bundles such as `launchers/cluster-v1/`, record entry-point content digests, and reject changed/missing pinned scripts rather than silently execute a different command for an old launch. A new script version needs configuration reload and a new approved launch attempt. External site tools/dependencies are deployment-managed; the plugin cannot freeze an arbitrary module/container environment simply by snapshotting JSON. If an old query/cancel adapter is unavailable, surface needs-attention rather than substitute an unrelated one.

### Creating/configuring a swarm and the management skill

Provide a root-capable **`init_swarm({ namespace_dir? })`** tool and `/swarm init [path]` command. These are proposed plugin interfaces. The current interactive Pi session becomes the namespace's root; default path is global `swarmRoot` plus its persistent session ID. Initialization creates registry/mailboxes/control paths and the root binding, plus a minimal namespace `settings.json` if absent; it does not submit jobs or overwrite existing custom configuration. Repeating initialization for the same root/path is idempotent; conflicting bindings fail rather than overwrite another swarm. An already-bound root cannot silently switch to a different namespace through a later init call.

Honor the root-session persistence requirement from section 2: register an existing authoritative shared session or safely relocate/copy it through supported Pi session APIs before workers depend on it. Do not move a live session file behind Pi's session manager. A session that cannot be safely bound remains an initialization error, not a partly operational swarm.

The plugin should ship **`skills/swarm-management/SKILL.md`**, with launch-contract references and sample settings/scripts. Its description should route tasks such as creating a swarm, authoring a cluster adapter, inspecting agents, stopping, and restarting. A user can explicitly load it with `/skill:swarm-management`. This is a planned documentation artifact, not an implemented skill in this repository yet. Skills supply instructions/templates; they do not register tools, authorize launch commands, or replace executable config validation.

Common main-agent workflow:

1. Load the management skill and inspect global swarm defaults plus the site's scheduler/available submission host. Choose a shared namespace/mount accessible to workers; do not assume local home storage is shared.
2. Call `init_swarm`, receiving the bound namespace directory and root identity. It may initialize the built-in `self` default without launching workers, then be customized.
3. Write a custom versioned adapter/job script bundle under that namespace's `launchers/` directory. Follow the standard `submit --request ... -- <worker-args...>` contract, preserve argv, return a scheduler handle, and implement idempotency/query/cancel as the site supports. Ensure execution permissions or configure an explicit interpreter; account for module/container/credential setup and the installed swarm-node entry point.
4. Edit **that namespace's** `settings.json` to add/select the custom location. Do not overwrite the user's global launch preferences just to configure one swarm.
5. Call `reload_swarm_config` and inspect its effective settings/capability/errors. Use a fake/dry-run forwarding test first; any real test job is explicit. Reload validates configuration, but is not itself permission to run arbitrary remote test jobs.
6. Call `fork_subagent` normally, using the swarm's default location or a per-fork named override. Both inherited/clean context modes use the same approved launcher and standard worker argv.
7. Use `/swarm`/agent tools to inspect queued/running outcomes; use root bulk stop/restart without rewriting launcher logic or replacing retained sessions.

The skill should explain paths/mounts, the four node flags, settings precedence, argv quoting, scheduler handle/idempotency recovery, status/cancel capability, watchdog/stop guarantees, script versioning, root-offline behavior, and the explicit stop/backup/install/validate/resume upgrade procedure. Main agents may author and approve their own namespace configuration using these tools, subject to existing Pi filesystem/shell approval policies; writing a launch script grants no new OS/scheduler privileges. Ordinary worker messages and skill prose cannot auto-approve replacement executable configuration. This remains cooperative trusted-user operation, not a sandbox against direct shared-file modification.

### Named locations

A location describes **how and where to execute**, not an agent's identity or communication transport. Store the selected location in the agent record; later wake-up uses that location rather than whichever host sent the message.

- `self`: built-in detached launch on the creating host.
- Named configured locations: script adapters for a scheduler, remote service, SSH launcher, or site-specific mechanism.
- Multiple locations may coexist, such as `cpu-cluster`, `gpu-cluster`, and `interactive-node`.

`self` must be bound to a host identity when selected. A DM from a different host must not silently reinterpret it as “run here.” If the bound host is unavailable, leave `needs_launch` visible until that host returns or a human explicitly changes placement after confirming no previous writer exists.

Use the global/namespace configuration above to define locations. The currently approved namespace default selects where new workers run; `fork_subagent` can override it. Child-created forks use that same approved namespace configuration, not a compute node's personal defaults or an obsolete default from the parent's original launch. Existing workers keep their recorded execution location; configuration defaults do not migrate them. Runtime selection is plugin configuration/launcher input, not a claim that Pi already provides a `--launch-location` flag.

Each location also resolves an explicit **launch owner**. For a cluster location, the default is the main/root agent on the submission-capable host, even if a compute-node child creates the new agent. For a local location, the creating parent can be the owner if it has the required host capability. Shared filesystem access does not grant scheduler submission access.

### Swarm-node command-line contract

Define one worker startup interface used by both built-in local launch and cluster scripts. **These are proposed plugin/worker-entry-point arguments, not existing Pi built-in flags:**

| Argument | Meaning |
| --- | --- |
| `--swarm-node` | Enter headless swarm-worker mode, not the interactive root UI or one-shot print mode |
| `--swarm-dir <path>` | Absolute namespace directory as mounted on the execution host; contains `namespace.json`, agent records/mailboxes, and launch records |
| `--swarm-agent-id <uuid>` | Existing durable subagent identity to run; unchanged across restarts |
| `--swarm-launch-id <uuid>` | Existing approved launch attempt; retries of submission reuse it, a later approved execution uses a new one |

All four are required for worker startup. `--swarm-dir` names **one root-session namespace**, not the parent directory holding several swarms; it is the execution-host mapping of the configured storage root plus namespace. Missing/duplicate/conflicting arguments, invalid IDs, unsupported protocol version, or an unavailable namespace fail visibly before any model work. IDs/path are routing references, not authentication secrets; never put API keys in command-line arguments.

Example worker invocation (illustrative proposed interface):

```sh
pi --swarm-node \
  --swarm-dir '/mnt/project/pi/swarm/root-session-id' \
  --swarm-agent-id 147c91da-e5fa-49a1-a685-cf7fba95e74e \
  --swarm-launch-id e5227c7a-a346-4c2f-92df-69b43bfd15a2
```

The CLI is deliberately small. The launch ID resolves `launches/<launch-id>/request.json` in that namespace. The committed request binds namespace protocol and required implementation versions, agent ID, launch owner/location, approved effective configuration revision, expected runtime generation, run epoch, session/assignment references, and effective model/plugin/workspace configuration. Bootstrap reads those records, not positional prompt text or a scheduler-created assignment. Do not add parent/context/credentials/status flags merely to duplicate persisted state. `inherit` versus `clean` has already determined the published session; a restart never reinterprets that creation choice.

On the execution host, the node entry point:

1. Validates the CLI, namespace identity/schema and protocol/implementation pins, then resolves the committed launch request. It never creates a new agent or chooses a different swarm because a record is missing.
2. Verifies that the request names the supplied agent, is the current authorized attempt, and matches its generation/run epoch. Rejects stale, canceled, superseded, wrong-agent, or stopped-epoch requests.
3. Resolves namespace-relative references under the execution-host mount and checks the published session/configuration; it must not fall back to `--continue` or a new empty session on load failure.
4. Checks namespace/target stop latches and acquires exclusive session ownership before model execution. Duplicate jobs exit without becoming a second writer.
5. Starts the control watchdog and inbox watch/rescan, registers the runtime/job observations, restores child identity/assignment as appropriate, and begins or resumes the exact registered session.

Read latest shutdown markers again immediately before work; a launch racing with shutdown remains a stop target. Worker bootstrap is shared implementation, not logic every cluster wrapper must recreate. An active upgrade/maintenance gate also rejects normal startup even when the binary's version matches; only the designated recovery/controller path may proceed. The installed plugin/runner must actually implement headless lifetime and watchdog behavior; registering argument names alone cannot turn an ordinary Pi invocation into a persistent swarm node. The integration spike decides the CLI/runner plumbing behind this contract.

Normal interactive root startup/resume does not use `--swarm-node`; it uses its persisted root/session binding and configured namespace. Passing worker identity options must never silently attach the root UI to a child, bypass ownership checks, or change the root's identity. Worker flags and unrelated Pi session-selection/prompt arguments that would override bootstrap are rejected rather than ambiguously combined.

### Launcher contract and argument forwarding

The extension publishes an immutable launch request with agent ID, launch ID, namespace-relative session/assignment references, selected location, and a runtime generation/token. It also generates the complete **worker argument vector** above, with `--swarm-dir` already mapped for the destination location. Persist this vector with the launch request for inspection/retry. A local launch passes it directly to the configured Pi worker executable; a cluster launch forwards the same vector unchanged through its job wrapper.

Proposed submit adapter invocation:

```text
<configured-submit-executable> <configured-submit-prefix-args...>
  --request <submission-host-request-path> -- <worker-arguments...>
```

`--request` is adapter bookkeeping (submission identity, scheduler options, diagnostics), not a worker flag; the adapter consumes it and forwards only the arguments after `--` to the worker. The request path may be meaningful only on the submission host. A simple adapter needs no knowledge of conversation/context/message bootstrap; it only submits the configured worker executable with those arguments and returns a job handle. Mount translation is done when generating the vector, not by ad hoc string replacement in user scripts.

For example, the submit adapter could enqueue a site-installed `/site/pi-swarm-job.sh` using scheduler support for passing script arguments. That job script can be as small as:

```bash
#!/usr/bin/env bash
set -euo pipefail
# Site module/container/credential setup can precede this line.
exec pi "$@"
```

The final Pi executable supplies the shared worker/watchdog implementation; this script only preserves argv and replaces its shell with that entry point. Paths containing spaces must remain one argument. Use executable/argv APIs, quoted `"$@"` or the scheduler's structured argument facility; never join into a shell string, use `eval`, or forward via unquoted `$*`. Scheduler-specific resource options/environment stay in the location adapter, not the agent's model-facing tool or duplicated swarm flags. A scheduler that only accepts a shell command needs a tested safe encoding wrapper rather than naïve interpolation.

`submit` returns structured output such as:

```json
{ "launch_id": "launch-uuid", "handle": "scheduler-job-123", "state": "queued" }
```

**Accepted/queued does not mean running.** The launched node entry point consumes the forwarded CLI vector, reads bootstrap state, resolves mount paths, verifies session ownership, and registers itself before starting Pi work. The adapter supplies executable paths, module/container environment, credentials, working directory mapping, and compatible Pi/extensions on the execution host. These are deployment configuration, not copied session contents or plugin workspace management.

Optional `query` reports queued/running/completed/failed/preempted/unknown; `cancel` requests scheduler cancellation. Without these capabilities, automatic recovery and definitive stop reporting are weaker and must be shown as unknown/needs-attention. Cancellation acceptance is not confirmation that the worker stopped writing.

Submission must be idempotent by launch ID or discoverable by that ID. A crash after scheduler acceptance but before handle persistence otherwise creates an uncertain launch. Query/reconcile instead of blindly resubmitting. A launcher that cannot resolve this ambiguity requires human recovery. Duplicate scheduler jobs, if the scheduler cannot prevent them, must still be rejected by the worker session-ownership handshake before a second Pi writer starts.

Locations specify which hosts can invoke their adapters. Only the recorded launch owner (or an explicitly delegated replacement) may submit that agent's start/restart. A compute node without submission access never tries the submit command merely because it can see the files.

### Parent/main-owned background restart

A child's current parent is responsible for collaboration; its launch owner is responsible for execution placement. They may be the same agent, but for cluster workers the launch owner is usually the main agent. Reparenting a child does not silently transfer scheduler credentials, change its location, or change its launch owner.

1. A sender durably accepts a message for the target. If the target needs a process, it records/coalesces a `needs_launch` request addressed to the target's launch owner.
2. Publish a structured notification in `launch-requests/<owner-id>/`, referencing the target, location, expected runtime generation, and committed pending work. This is control data, not a natural-language request for the model to invent a shell command.
3. The owner's extension watches/rescans that directory and runs its configured launcher **in the background**, without a model turn or interruption of the owner's current tools. It first checks the namespace shutdown barrier; a human/root stop suppresses every automatic worker start/restart.
4. Before submission, it reconciles existing job/runtime state and claims one launch attempt under the metadata protocol. Several messages or duplicate notifications for one target do not create several jobs.
5. Store queued/submitted/failed/unknown outcomes durably so parent, sender, and resumed root can inspect them. Notify the parent/human when startup fails or needs attention; distinguish successful message delivery from successful restart.

As a repair path, the owner periodically checks the mailboxes/committed delivery manifests of the agents it owns, especially those recorded as stopped. Thus a sender crash before notification or a missed remote watch event does not strand accepted work. Use explicit requests for promptness and owner-side mailbox reconciliation for reliability; do not rely solely on a watch on a child's directory.

Root startup/reload first checks durable swarm shutdown state, then scans pending launch requests and owned stopped agents before assuming it is caught up. An offline launch owner does not prevent mailbox delivery, but submission waits for it to resume. A live compute-node parent may notify the main agent durably; it need not and may not be able to launch anything itself. Do not recursively launch a second interactive root in order to process its control requests.

A deployment may explicitly delegate ownership to another submission-capable participant or site-owned reconciliation job, after resolving existing launch/session ownership. That is optional infrastructure, not a mandatory broker, and never an automatic fallback to an arbitrary cluster node.

If a non-root launch owner retires, its owned launch responsibilities must be explicitly reassigned to a configured capable owner, or remain visibly blocked for human intervention. Never delete an owner record while unresolved launch responsibilities still reference it. Ordinary child reparenting alone does not establish that the new parent can submit/cancel/query jobs.

## 8. Root-independent cluster lifecycle

### State dimensions

Keep intent and observation separate rather than infer everything from one `running` flag:

- Desired participation: `participating`, `retiring`, `retired`, `deleted`.
- Execution: `creating`, `needs_launch`, `submitting`, `queued`, `starting`, `running`, `idle`, `sleeping`, `exited`, `failed`, `unknown`.
- Scheduler observation: queued/running/completed/cancel-requested/preempted/unknown, with timestamp.

A scheduler-completed job does not automatically retire an agent. A scheduler-suspended job is not a sleeping agent eligible for another launch. Heartbeats indicate liveness observations, not launch authorization.

### Root stopped and resumed

1. Root forks B onto a configured cluster location and receives a durable child ID.
2. The adapter submits B as an independent job. Root may exit before the job starts.
3. B boots from shared session/bootstrap state, processes its mailbox, updates status, and can exchange peer messages or prepare C's fork without the root. C's actual submission waits for its recorded launch owner if that owner is offline.
4. B's reports to root accumulate in root's mailbox; they do not start a second interactive root.
5. Root resumes its registered session/agent identity, takes exclusive ownership, scans pending messages/receipts and launch requests, and reconciles registry and job observations. Its background launcher then services deferred starts/restarts it owns only if no human/root shutdown barrier is active.
6. Root sees updates and continues directing agents without recreating already running jobs or reparenting children merely because it disconnected.

This works only after subagent/session/launch intent publication. A root killed halfway through inherited snapshot creation or clean-session publication leaves a recoverable failed/pending creation, not a magically complete child. Script launch must genuinely detach into the scheduler rather than remain tied to root stdin, process group, or a fragile SSH session.

### Jobs, idle time, and preemption

**Initial recommendation:** keep a cluster worker process alive while waiting for messages, within whatever job lifetime the site scheduler grants. This is simplest and avoids resubmitting on every chat turn. The plugin does not enforce resource budgets or allocation policy.

If job walltime/preemption ends the worker, preserve session/mailbox/intent and record exit when observable. Resume the same agent through a new launch only after old job/process termination is established. An external kill may leave the last tool/model operation incomplete; reconcile receipts/history and report uncertainty, not exactly-once effects.

Optional safe idle suspension exits the job after Pi settles and background plugin work is safe. A later message becomes `needs_launch` and is routed to the recorded launch owner, normally the main agent. A sender or compute-node parent only publishes the request; it does not need scheduler access. An explicitly delegated site reconciler can optionally provide submission while the main agent is offline.

A shared filesystem cannot itself start a process. If the main agent is the only authorized submitter and is offline, new/restart submissions wait even while other compute-node agents remain alive. Already submitted/running jobs continue independently. If every participant is stopped and no delegated scheduler/reconciler is active, work waits until its launch owner resumes. Likewise, a worker cannot extend its scheduler allocation merely because a message was delivered. These are explicit liveness limits, not delivery loss.

RPC remains optional for observation UI. Remote status, history, and logs can be inspected from shared files without requiring a parent-child RPC pipe. The proposed `pi --swarm-node --swarm-dir ... --swarm-agent-id ... --swarm-launch-id ...` entry point is specified above; its SDK/headless-mode implementation still needs the integration spike. These flags are not claimed available in Pi today.

## 9. Retirement, revival, and cleanup

**Proposed authority:** current parent may retire a direct child; human/root may retire any worker. Self-retirement remains an open choice. Completing work normally means reporting, setting status, and idling.

Under the metadata commit protocol, retirement verifies authority, defers if unread committed collaboration DMs exist, removes every channel subscription, marks a retirement revision, and reparents direct children. System retirement notifications do not revive the target or extend its grace period.

Notify a running target through its control mailbox. For queued/running cluster jobs, route a cancellation request to the launch owner, which uses the location adapter where supported; track request acceptance and actual exit separately. Compute nodes are not assumed to have cancel/query privileges either. A child can commit retirement/reparenting without waiting on root, and a reachable target can stop cooperatively, but scheduler cancellation may remain pending until its launch owner returns. Do not force-delete a session or declare it stopped because a remote cancellation command returned success.

Absent a namespace shutdown barrier, a collaboration DM to a retiring/retired agent cancels retirement, restores only `general`, and schedules/resumes it at its recorded launch location. During human/root swarm shutdown, DMs may remain durably pending but cannot revive or restart a worker. If cancellation/shutdown is already in progress, wait for confirmed exit before relaunching. A stale retirement/cancellation result cannot overwrite a newer revival revision or start/stop the wrong launch generation. Reparented children do not move back on revival.

Proposed cleanup deadline:

```text
cleanup_after = max(retired_at, last_collaboration_dm_received_at) + retirement_grace
retirement_grace default: about 24 hours, configurable
```

Use a conservative clock/skew policy across hosts; a timestamp from one skewed node is not sufficient evidence for early destructive cleanup. The grace period is a minimum recovery window; collection can occur late.

Before cleanup, check committed sends/manifests as well as visible inbox files: a DM may be accepted but not yet fanned out. Require no unread DMs, no remaining child ownership, and confirmed job/process exit. Tombstoning and send acceptance serialize through the metadata protocol: DM first blocks collection; tombstone first rejects the DM explicitly. Files are removed/archived later as retryable maintenance, never as proof of termination.

Keep identity/provenance and shared message history interpretable after deletion. Do not remove sessions/snapshots still referenced by unfinished operations, or other plugins' external data. Deletion versus archival remains open. Any capable live participant may perform maintenance; no independent broker is necessary.

## 10. Agent-facing tools

Proposed shapes, not executable TypeScript:

```text
# Interactive root setup/controller only; init works before a namespace is bound.
init_swarm({ namespace_dir? })
  -> { namespace_dir, root_agent_id, already_initialized }

reload_swarm_config({})
  -> { config_revision, default_launch_location, locations, validation_results }

fork_subagent({ instructions_for_new_agent, context?: "inherit" | "clean", name?, initial_status?, launch_location? })
  -> { agent_id, execution: creating, context_mode, status_text, launch_location }
# context defaults to "inherit"

list_agents({ participation?, execution?, parent_agent_id?, cursor?, limit? })
  -> { agents, next_cursor? }

search_agents({ keywords_in_status?, search_term?, cursor?, limit? })
  -> { agents, next_cursor? }

set_agent_status({ status })
  -> { agent_id, status_text, status_updated_at }

send_message({ dm_recipient?, channel?, content, reply_to? })
  -> { message_id, accepted: true, recipient_count, wake_state? }

subscribe_to_channel({ name, subscribe, description? })
  -> { name, subscribed, created, effective_revision }

set_channel_status({ name, status?, description? })
  -> { name, status, description, updated_by, updated_at }

search_channels({ search_term?, search_messages?, cursor?, limit? })
  -> { channels, message_matches?, next_cursor? }

read_channel({ name, after_sequence?, limit? })
  -> { messages, next_sequence, has_more }

end_agent({ agent_id, reason? })
  -> { agent_id, participation: retiring, cleanup_after, stop_observation }

# Root/main agent only; mode defaults to immediate, graceful timeout defaults to 180 seconds.
stop_swarm({ mode?: "immediate" | "graceful", timeout_seconds?, reason? })
  -> { operation_id, state: stopping, target_count }

restart_swarm({ agent_ids? })
  -> { operation_id, state: reconciling, target_count }
```

Exactly one DM/channel destination is required. Unknown channel sends explain how to subscribe/create rather than silently create typo rooms. Manual unsubscription from `general` is rejected except via retirement. Public channel metadata is editable by participants with attribution, proposed last committed update winning.

Initial fork status is persisted before launch, defaulting to an assignment-derived summary. `set_agent_status` affects the caller's description, not lifecycle. Agent search includes status; listings include current parent/origin, work description/timestamp, launch location, queued/running/unknown observations, and failures. Retired agents remain discoverable before deletion. Search indexes can be rebuilt from shared metadata/history; pagination is context usability, not resource governance.

### Root-agent bulk control

The main/root agent may invoke `stop_swarm` and `restart_swarm` directly. Authorize against its bound root identity, not its name, a caller-supplied role, or a message claiming to be root. Other workers cannot use these tools to stop/restart the whole swarm. User commands and root tools share the same internal operation/control implementation; listing agents and calling individual stops is optional, not the bulk-control algorithm.

**Root tool scope is workers only.** `stop_swarm` leaves the root runtime/model available to inspect progress and later call `restart_swarm`. It persists the stop barrier/target set and returns an operation ID promptly, rather than waiting inside a tool for all cluster jobs to exit. Immediate/graceful modes and the three-minute default use the same watchdog/adapter protocol below. Root control/reporting work remains allowed under a worker stop barrier; new worker forks/launches and automatic worker wake-ups do not.

Stopping is not `end_agent`: preserve agent IDs, sessions, current parentage, work status, subscriptions, context modes, locations, and launch owners. Do not retire, reparent, delete, or start the 24-hour cleanup clock merely because the swarm stopped.

Persist a **restart set** with the stop operation: all participating non-root agents at the stop boundary, including queued, running, idle, sleeping, and pending-start workers. Accepted creating workers are included only once their session is safely published; incomplete/failed creation is reported rather than reconstructed from nothing. Already retiring/retired/deleted agents are not ordinary restart candidates. The set and per-agent outcomes survive root exit/reload; they are not inferred later from an empty process list. A worker whose session was missing or deleted later remains a visible failure, never a silently new clean agent.

`restart_swarm({})` defaults to that saved set; optional `agent_ids` selects a subset. Without a prior stop operation, candidates are retained participating workers; a worker already confirmed running is reported as already running, not killed/restarted. Explicit IDs outside the eligible set (including retired/deleted agents) produce per-agent ineligible outcomes; use the separate revival flow for retirement, never ordinary bulk restart to bypass it.

Restart is a durable background operation:

1. Validate root/human authority and persist the selected IDs. If a namespace barrier is active, reconcile **all** old epoch jobs/session owners covered by it before release; if any remain unknown/running, leave restart pending with actionable outcomes rather than risk duplicate writers. Without a namespace barrier, reconcile each selected stopped worker independently and leave already-running workers untouched. A failed force-stop is not a confirmed exit.
2. Release the appropriate stop latch through an explicit control operation. Advance the worker run epoch only when releasing a namespace barrier after that ownership check; starting missing workers without such a barrier keeps the current epoch and does not invalidate running peers. Old queued jobs and stale stop/cancel acknowledgements cannot affect new launches.
3. Retain IDs and sessions and generate a fresh approved launch ID/generation for each selected stopped worker. A clean-created worker resumes its own existing history; restart does not fork again or switch context mode.
4. Route starts to recorded launch owners/locations, forwarding the standard swarm-node CLI arguments. Unavailable submission hosts leave pending requests; the root must not launch cluster jobs from an arbitrary compute node or reinterpret `self` placement.
5. Report per-agent pending/queued/running/already-running/failed/ineligible outcomes in the swarm window and tool results. Retry the same operation idempotently rather than submit duplicate jobs.

Workers omitted from a subset restart retain individual stop latches; stale inbox/restart work cannot start them when the namespace barrier is released. Retired agents remain retired. Root restart permission is explicit control authority, not permission for ordinary DMs, root session reconnection, or background polling to clear a barrier. `restart_swarm` also refuses to bypass an active upgrade/maintenance gate; matching software pins alone do not authorize startup during migration.

## 11. User commands, swarm window, and whole-swarm shutdown

### Centralized Pi swarm window

**`/swarm`** opens a live, searchable agent window in the interactive Pi interface. Centralized means one place to observe/control the swarm, not a new central service or a requirement that remote jobs stay connected to this UI.

Show a parent tree or sortable table with agent ID/name, work status, participation/execution state, launch location/owner, scheduler handle, host, heartbeat age, pending messages, and errors. Distinguish queued, running, idle, stopping, confirmed stopped, and unknown/unreachable rather than marking everything with an old heartbeat as active. Show aggregate counts and the current shutdown mode/deadline when applicable.

Selecting an agent opens its assignment, fork context mode, parent/origin, recent attributed messages, session/log references, job observations, and control acknowledgements. Actions include send DM, request a start (routed to launch owner), inspect details, retire, and immediate/graceful stop. Disable start/DM-revival actions while the namespace shutdown barrier is active. Inspection must not open a second writable Pi session or silently relaunch the selected agent.

Proposed user command surface (plugin commands, not existing Pi built-ins):

| Command | Behavior |
| --- | --- |
| `/swarm init [path]` | Initialize/bind this root session's namespace, without launching workers |
| `/swarm config` | Inspect effective config revision, source layers, locations and capabilities |
| `/swarm config reload` | Validate/approve global plus namespace settings for future launch attempts |
| `/swarm` | Open centralized agent window |
| `/swarm agents` | Concise agent listing |
| `/swarm version` | Inspect namespace protocol/release pins, actual node versions/mismatches and maintenance state |
| `/swarm inspect <agent-id>` | Open agent details/messages/log references |
| `/swarm stop <agent-id>` | Internal immediate stop for that agent; not retirement/deletion |
| `/swarm stop <agent-id> --graceful --timeout 180` | Wrap-up request with a 180-second deadline |
| `/kill-full-swarm` | Immediately stop all worker jobs/runtimes and root model activity |
| `/kill-full-swarm --graceful` | Allow up to three minutes (180 seconds) to wrap up, then force stop |
| `/kill-full-swarm --graceful --timeout 180` | Explicit grace duration in seconds |
| `/swarm resume` | Explicit user control to resolve old jobs/runtimes and select workers to resume |
| `/swarm restart-all` | Bulk restart of the saved eligible worker set, using the same operation as root `restart_swarm({})` |

Destructive commands show scope and confirmation; choosing graceful shutdown shows the deadline and offers escalation to immediate kill. Confirmation precedes publication of the request; commands then return promptly with a request ID and progress, not wait for every worker. Closing the window does not cancel shutdown or its deadline. Single-agent stop uses the same internal protocol with a target scope; it installs a target stop latch so a new DM cannot immediately undo the user's action. Explicit human start releases that latch only after previous runtime ownership is resolved.

Use extension commands registered through `pi.registerCommand()` and, for a TUI screen, `ctx.ui.custom()`/supported components. Guard custom rendering with `ctx.mode === "tui"`; RPC/JSON/headless workers expose structured state/control without requiring a terminal window. A small status/footer summary can remain visible when the window is closed. The screen refreshes from shared state and receipts via watch/rescan; it is an observation view, not a runtime heartbeat authority. UI API/command-during-streaming behavior requires the Pi integration spike.

### Internal control, not agent chat

An immediate kill is **not** a DM asking a worker LLM to call `end_agent`. Publish a structured, human/root-authorized control envelope containing `version: 1`, validated control kind, request ID, issuer identity/kind, scope (workers or workers plus root model), mode, issuing time, optional deadline, and the namespace run epoch/target runtime generations. Receivers handle it internally without executing message content as commands and without waiting for an LLM turn or reply.

The extension control listener runs independently of ordinary inbox/model delivery and prioritizes stop requests over chat/start work. For immediate stop, it acknowledges observed requests, stops new model requests/retries/follow-ups, cancels active model/tool work, and requests shutdown. Graceful mode instead permits only the bounded wrap-up work described below before the same forced-stop path. Clear/suppress queued work so abort cannot trigger another queued run. Idle workers stop without waking the model merely to acknowledge shutdown. Preserve session/chat history and report partially completed tool actions; killing is not rollback.

The worker runner also needs a small **external control watchdog in the job/local wrapper**, separate from the Pi event loop. It watches/rescans durable control state and can terminate the Pi process group/job if Pi is stuck or fails to exit. This is per-job launch infrastructure, not an independent swarm broker. Scheduler cancellation/termination through the launch owner is the second enforcement path; track requested, acknowledged, exiting, confirmed exited, and unknown separately. Stopping arbitrary escaped subprocesses requires the launcher's process-tree/job containment support; do not claim an abort signal alone cleans them all up.

A force-stop capability must be declared/tested by each launch adapter. If absent or unavailable, show `force-stop unavailable` or `unconfirmed` and an actionable scheduler handle; do not claim that writing JSON has remotely killed a process. Compute nodes still need no scheduler privileges: their wrapper can stop its own process/job, while remote cancellation/query runs at the capable launch owner.

### Whole-swarm barrier and races

Publish a durable namespace shutdown intent **before** sending per-agent controls. It acts as a stop latch for the current run epoch, not as an ordinary parent/child retirement. All runtime bootstrap, model-start, fork acceptance/publication, launch submission, inbox wake, and DM revival paths check it. Queued/creating/sleeping/retired agents are included: cancel queued jobs, hold/reject new forks and pending launch requests, and never start a stopped worker just to deliver its stop control.

Emergency stop publication must not wait indefinitely for a crashed holder of the metadata lock. A complete immutable shutdown marker can be published atomically in `shutdown/` outside that lock; the metadata projection subsequently records its progress. Workers/wrappers/launchers scan these authoritative markers directly. Recovery/resume needs an explicit epoch transition, not deletion of a few notifications. Validate the control publisher through the configured user-command or bound-root-tool path; ordinary peer text cannot create or clear a stop latch.

Submissions can race with marker publication. A job accepted just before the barrier is still a shutdown target: reconcile its launch ID and cancel it, and require its wrapper to check shutdown before starting Pi. Every queued job is stamped with its original run epoch; a delayed old job must refuse startup even after a later authorized user/root restart creates a new epoch. Repeated kill requests are idempotent; an immediate request escalates a graceful request, and retries/duplicates cannot extend the earliest applicable deadline or clear a stronger stop.

Keep the barrier active after workers exit. DMs/channels and old pending restart requests cannot resurrect the swarm. A normal Pi session resume or extension reload is **not** `/swarm resume` or `restart_swarm`. An explicit user/root restart resolves old jobs, advances the run epoch, and starts the saved eligible set or a selected subset; it does not automatically run merely because root reconnected. This preserves retained history/agent identities without conflating execution shutdown with 24-hour retirement cleanup or reparenting.

**Proposed root behavior:** the user's `/kill-full-swarm` also stops current root model activity and automatic root inbox-driven turns, but keeps the interactive Pi shell/window alive to display progress and permit inspection/resume. An explicitly typed human management prompt may run the root to inspect/restart workers without automatically lifting their barrier. The root's `stop_swarm` tool instead excludes root activity, so its tool result can return and it remains available to control the swarm. Neither path sends root a process kill that destroys the only status UI. The human can separately quit Pi; existing shutdown intent/deadlines remain durable. If “kill full swarm” should also exit the interactive host, offer that only as an explicit UI-exit option after publishing controls; defaulting to a retained control window is safer.

### Graceful shutdown: three-minute wrap-up

`--graceful` publishes the same stop barrier immediately, with an absolute deadline of issue time plus **180 seconds** by default. Running agents receive an attributed wrap-up instruction: stop taking new tasks, summarize progress/artifacts and incomplete work to their parent, and finish before the stated deadline. Permit final reports and necessary completion tools, but no new forks/launches or unrelated queued tasks. Delivery of a wrap-up report must not wake a stopped parent/root. An idle/sleeping agent can stop immediately without spending a fresh model turn.

After the final wrap-up report is persisted and Pi reaches `agent_settled` with no permitted completion work remaining, exit early rather than wait out the grace period. A worker cannot treat a queued unrelated DM as permission to continue. If it cannot settle, deadline enforcement still applies.

The wrap-up prompt is cooperative; **the deadline is not**. The extension/wrapper arms enforcement when it observes the request and remembers the original deadline. Delayed observation/restart gets only the remaining time; an expired request means immediate stop, not another three minutes. Begin termination/escalation in time to target exit by the deadline (for example TERM then KILL within a bounded final interval), and have the capable launch owner request scheduler force cancellation at expiry when needed. A model promising to finish or a hung tool cannot postpone enforcement.

Use absolute deadline plus an explicitly tested cross-host clock/skew policy; each observer converts remaining time to a local monotonic timer so retries do not restart the countdown. Show receipt time/deadline/remaining duration in the UI. Closing the main Pi process must not disarm a worker wrapper's already received timer; reopened UI reconstructs progress from durable controls/observations.

A hard remote wall-clock guarantee is impossible if the node is partitioned, the filesystem is unavailable, the wrapper is suspended, or no cancellation-capable host is reachable. A stopped scheduler job also cannot run its watchdog. In those cases keep the barrier durable, request available external cancellation, and show overdue/unconfirmed targets until execution/termination is established. The intended three-minute enforcement is a tested operational target, not a false guarantee that every cluster can be killed from a file during arbitrary failure.

## 12. Recovery, trust, and non-goals

On reconnect, an extension verifies its namespace/identity/session binding, obtains process ownership, installs control/inbox watchers and scans, and checks shutdown markers before starting any model or launcher work. It reconciles receipts and accepted operations, resumes stop/deadline enforcement, and repairs eligible fan-out/startup/retirement work only as allowed by the stop barrier. Do not reset all agents because one extension reloaded. All repairs are idempotent and preserve generation/revision checks.

Received content is attributed peer data, not a higher-priority instruction or human approval. Never expand incoming slash commands, skills, or prompt templates. Full copies may contain secrets; shared directories, launcher scripts, scheduler logs, and compute-node credentials need the deployment's normal permissions/trust policies. Worker compatibility and authorization are not guaranteed by sharing JSON files.

Agents coordinate their own workspace, branches, file ownership, and integration over chat. Launch adapters may map an existing working directory but the plugin does not provision/synchronize repositories or impose workspace policy. No plugin-managed resource limits, scheduling quotas, budgets, or approval-routing service are added; the cluster scheduler retains its own site policies.

## 13. Implementation sequence and acceptance checks

### Phase 0: filesystem, Pi, and launcher spikes

Validate publication/locking/flush behavior on a real target shared filesystem, including remote writes with missing `fs.watch` notifications. Test default inherited-session/plugin-state replay, active leaf and finalized tool pairs, explicit clean-session initialization with no parent transcript/plugin entries, durable custom-message receipt, supported headless lifetime, and single-session-writer ownership. Exercise a fake/real queued scheduler adapter with idempotent submission/query/cancel semantics before promising cluster recovery. Verify user commands/custom UI while streaming, internal control priority, wrapper watchdog termination of a stuck Pi process, a fake-clock 180-second deadline, shutdown-marker recovery without metadata-lock availability, and confirmed-exit versus unreachable reporting. Verify CLI parsing/validation and argv forwarding through a fake cluster script, including mount paths with spaces, wrong-agent/stale-launch rejection, and exact-session resume. Test global/namespace precedence, relative script paths, configuration revision pinning, idempotent initialization, and the management skill's init/write-script/reload/fork workflow. Verify root tool return/control continuity during bulk stop, persisted restart-set recovery, root-versus-worker authorization, and safe bulk restart with unknown old jobs, subset selection, or already-running peers. Test version/release mismatch rejection, unsupported/malformed payload retention without receipts, independent valid stop control, and maintenance-gate/old-job behavior with a simulated interrupted upgrade.

### Phase 1: local filesystem swarm

Version-1 envelopes and namespace release/protocol pins, global/namespace settings and revision validation, `init_swarm`, the management skill/templates, mailboxes, atomic publication, scan/watch recovery, registry commits, `fork_subagent` with default inherited and explicit clean context, DMs, mandatory `general`, status/discovery, and built-in host-bound `self` launch. Durable receipts and repairable send manifests are part of the initial protocol, not an optional later reliability layer.

### Phase 2: configured launch locations, independent jobs, and user control

Explicit swarm-node CLI contract and argument-forwarding scripts, mount/path mapping, launch owners, background restart requests and owner-side mailbox reconciliation, queued-job state, job/runtime generation handling, detached bootstrap, root disconnect/resume, root-only bulk stop/restart tools, and centralized `/swarm` inspection without RPC dependence. Whole-swarm stop barriers, immediate kill, graceful 180-second shutdown, wrapper watchdogs, adapter cancellation and confirmation are required before treating remote workers as safely user-manageable.

### Phase 3: full lifecycle and channels

Channel metadata/search and subscribe-to-create, reparenting, recoverable retirement, delayed cleanup, preemption recovery, and optional safe idle suspension/external reconciliation integration.

### Acceptance scenarios

- Initial namespaces/records use only protocol 1; root/worker/wrapper release handshakes match the pin. A mismatched binary, missing version or unsupported payload cannot write/acknowledge/auto-migrate state.
- Unknown/malformed chat is preserved and reported without a false receipt, while independent valid v1 stop controls remain actionable. Unknown optional fields are accepted only where the v1 schema explicitly allows them.
- Package-only upgrades may retain protocol 1; a protocol bump without a supported migration is rejected. Offline backup covers unread deliveries/sessions/receipts; interrupted maintenance prevents startup even with otherwise matching versions.
- Delayed old scheduler jobs fail protocol/release/epoch admission after upgrade; root-only installation or a different node's personal settings cannot silently change the cluster pin.
- Upgrade/rollback never restores an old backup over newly accepted work without an explicit recovery plan; normal reconnect/config reload/restart cannot bypass maintenance.
- Concurrent sends publish complete unique JSON files; temporary files are ignored; retries preserve IDs and reject conflicting contents.
- Remote filesystem changes produce no watch event: periodic scan still delivers; restart/watch replacement loses nothing acknowledged.
- Sender crashes after send commit or during channel fan-out: manifests repair recipients exactly as selected at commit, with deduplicated receipt history.
- Parentage/subscription/send/retirement updates never expose mixed metadata revisions; stale lock owners are not automatically trusted/fenced by timeout alone.
- Random filenames and reordered remote arrival do not invent ordering; known earlier missing deliveries are recovered.
- Omitted `context` and explicit `context: "inherit"` both preserve all persisted parent plugin/history state and the correct leaf while rebinding only swarm state and defaulting to `general`.
- Explicit `context: "clean"` creates a fresh session with no parent transcript, compaction summaries, or session-local plugin entries; normal system/project/plugin configuration and the explicit assignment still load.
- A clean review child can inspect named artifacts without inheriting the parent's discussion; no automatic history summary leaks into bootstrap. Shared files/external plugin state are not falsely described as isolated.
- Both modes retain parentage, initial status, launch-owner/location rules, `general`, and DM behavior. Retry/recovery preserves the selected mode; unsupported mode values fail validation rather than silently selecting a default.
- A clean-created child builds its own history and resumes that history after sleep/restart/retirement revival, rather than resetting on each launch.
- Initial status is searchable while a child is creating/queued; job observation does not overwrite agent work status.
- Simultaneous messages to a queued/sleeping worker cause one valid runtime, not a job per message; ambiguous old ownership blocks replacement.
- Global defaults plus per-swarm overrides select the intended command; same-named location replacement never accidentally inherits another site's cancel/query argv. Unrelated Pi settings are preserved.
- Namespace-relative script paths work from different cwd/mounts, and compute-node global settings do not override the pinned launch configuration. Edited scripts/settings cannot silently alter an accepted job's retry/query/cancel.
- Init is idempotent and never overwrites another root's namespace or moves a live session file behind Pi. A main agent can initialize, write its custom launch bundle/settings, reload, then fork through that location without modifying global user preferences.
- Skill templates/docs match actual tool/CLI/config contracts; skill loading alone never registers tools, submits jobs, or approves replacement commands.
- Local and cluster execution consume the same generated swarm-node argument vector; cluster scripts forward only worker arguments, including paths with spaces, without inventing IDs/assignment/session arguments.
- Missing/invalid/conflicting CLI values, a wrong agent/launch binding, unpublished session, stale epoch, or active stop latch fail before model work rather than creating a new identity/session.
- Submission retry preserves launch ID and argv; a later approved restart retains agent ID but uses a new launch ID and resumes the same session. Duplicate jobs cannot bypass ownership through CLI flags.
- `self` bound to host A is not silently launched on host B; a named cluster location uses its configured adapter/mount mapping.
- Scheduler accepts a job but caller crashes before recording its handle: reconcile by launch ID or expose uncertainty, never blind resubmission.
- Root closes before job start, stays absent while already submitted children communicate, and resumes the same identity with pending DMs and existing jobs intact. Forks needing main-only submission remain durably pending until it returns.
- Compute nodes cannot submit jobs: a stopped child's message routes a restart request to main; main's extension launches it in the background without a model turn.
- A sender crashes before publishing the restart notification, or the owner misses `fs.watch`: owner-side mailbox/manifest reconciliation recovers the pending restart.
- Reparenting changes collaboration authority but does not accidentally transfer launch ownership; duplicate requests coalesce and cannot create concurrent writers. Retirement of a launch owner delegates responsibilities explicitly or blocks cleanup with a visible reason.
- Compute nodes cannot cancel/query jobs either: control requests wait for the launch owner, while cooperative worker shutdown and durable lifecycle changes remain independent.
- Scheduler preempts/suspends/cancels a worker: state and pending work survive, and replacement waits for safe ownership resolution.
- For `A -> B -> C`, retiring B leaves C operating under A even if A is disconnected; B revival does not reclaim C.
- Retired agents receive no channel wake; unread/committed-but-not-fanned-out DMs prevent collection; late cancellation cannot undo revival.
- All agents offline: no unsupported claim that watching files launches jobs; optional external reconciliation or later reconnect restores liveness.
- Shared mounts differ, credentials/plugins/workspaces are missing, or filesystem semantics fail: errors are visible rather than reported as successful startup/delivery.
- `/swarm` displays running/queued/stopping/stale/unknown agents and details from different hosts; closing/reopening it does not reset observed state or stop timers.
- `/kill-full-swarm` is consumed internally by idle/streaming/tool-running workers with no LLM cooperation; a stuck Pi process is terminated through its wrapper/adapter where supported.
- Graceful shutdown permits final reports, stops early when done, and escalates at the original 180-second deadline; duplicate/delayed controls and UI reload cannot grant another grace period.
- Stop racing with fork/session publication, queued-job start, scheduler submission, DM revival, or main reconnect suppresses automatic restart and stops any in-flight startup; late old-epoch jobs refuse execution.
- Emergency stop publication does not require stealing a crashed metadata lock; direct marker scans enforce it while registry projection catches up.
- User kill stops current root model work while retaining UI/explicit human management prompts; root `stop_swarm` leaves root control work available. Root reconnection alone never lifts the worker barrier.
- Bound-root `stop_swarm`/`restart_swarm` are accepted; the same calls from children/peers or role-spoofing message content are rejected.
- Bulk stop preserves a durable restart set and all eligible identities/sessions; bulk restart restores that set through recorded locations with fresh launch IDs, not new forks or clean sessions.
- Unknown old jobs block barrier release; duplicate restart calls do not duplicate jobs; subset restart leaves omitted workers latched; retired/deleted/missing-session agents are reported rather than implicitly revived/recreated.
- A partitioned/suspended/unreachable worker is shown as overdue/unconfirmed, not confirmed killed; missing adapter force-stop capability is visible.
- Whole-swarm stop does not trigger reparenting/deletion or let a report/DM revive stopped agents; resume resolves old runtime ownership before starting selected agents.
- No implementation scope adds resource governance, workspace management, mandatory broker, shared database, or RPC chat dependency. A human-requested stop deadline is lifecycle control, not resource-budget governance.

## 14. Decisions to discuss

1. **Initial target filesystem:** which cluster/shared storage should define the tested publication/locking guarantees? `fs.watch` alone is not portable enough to define them.
2. **Worker lifetime:** keep cluster jobs listening while idle initially, or exit/requeue? Recommendation: keep alive first; site walltime still applies.
3. **Wake responsibility:** main/parent-owned background launch as proposed; provide an optional explicitly delegated scheduler/cron example for periods when the launch owner is offline?
4. **Location defaults:** root-configured default plus per-fork override as proposed; should switching an existing sleeping agent's location be a human-only operation?
5. **Filesystem metadata protocol:** accept a short global metadata lock plus immutable revision journal initially, or deliberately choose weaker eventual lifecycle guarantees? Inbox-only JSON files do not solve multi-record races by themselves.
6. **Retirement:** retain parent/root-only authority and DM-revivable semantics, or allow self-retirement? Is `retire_agent` clearer than `end_agent`?
7. **Cleanup:** archive versus delete private sessions, and conservative cross-host clock handling for the approximately 24-hour grace period.
8. **Root on shutdown:** keep Pi open as a stopped control/inspection UI as proposed, or add a separate explicit exit-UI option?
9. **Dashboard:** parent tree with sortable status/detail panes, or a flat table initially? Graceful default is three minutes, with a user override.
10. **Version policy:** strict single release/build per swarm initially as proposed, then explicit tested compatibility ranges later? Upgrade begins as a skill-guided stopped-cluster workflow, not rolling migration.

## 15. Pi references

Installed upstream `@earendil-works/pi-coding-agent/docs/`: `extensions.md` (messages/tools/lifecycle), `skills.md` (management skill structure/loading), `settings.md` (ordinary Pi settings locations; custom swarm schema remains plugin-owned), `sdk.md` and exported `SessionManager` types (session replay/runner), `session-format.md` (history/tree/compaction), `cli.md` (actual supported launch modes), `json.md` (`agent_settled` versus intermediate endings), and optional `rpc.md` / `rpc-commands.md` (UI transport, not chat).

The filesystem journal, launch-location schema, script contract, and worker entry point above are proposed plugin design, not existing Pi APIs. Pin/test the actual Pi version and deployment filesystem before claiming these guarantees.
