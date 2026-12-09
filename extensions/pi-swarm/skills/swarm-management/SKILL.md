---
name: swarm-management
description: Start and manage Pi swarms, configure local or cluster launch locations, implement submit/query/cancel adapters, inspect agents/channels, stop or resume retained workers, and roll out compatible releases.
---

# Manage a Pi swarm

Resolve every relative path below from **the directory containing this SKILL.md**, whose absolute path Pi supplies when loading the skill. The package reference is [`../../README.md`](../../README.md); read that resolved file for API/config details. This works for repository and installed package layouts because the skill and README ship together.

## From a human request to a running swarm

1. Inspect the task, working directory, installed Pi/plugins and the intended execution hosts. Ask about scheduler/account/mount details only when needed. The interactive main agent is the root; `init_swarm` is available only there.
2. Call `init_swarm({namespace_dir:"/shared/pi/swarm/project"})` or `/swarm init PATH`. A normal persisted prompt must exist first. Initialization binds the current root session and creates the shared registry/mailboxes. Repeating the same binding is idempotent.
3. For this computer, use the included **`self` local adapter** (`{"type":"local"}`); it already supports detached workers, ownership, watchdog stops and retained-session restart. The default is ready for `fork_subagent` immediately.
4. For a cluster, inspect an existing approved adapter or copy the illustrative [`examples/slurm-adapter.mjs`](examples/slurm-adapter.mjs) and [`examples/worker-job.sh`](examples/worker-job.sh) into a versioned `<namespace>/launchers/cluster-v1/` bundle. Customize scheduler/environment setup, install `pi-swarm-node` and compatible Pi/plugins on execution nodes, and test the contract below. The Slurm example is exercised with fake scheduler executables; validate it on the target site before using real jobs.
5. Merge launch settings into the namespace's `settings.json`. Keep unrelated settings intact. Files are read and validated automatically by the root for future forks/launches; `/swarm config` displays the current effective revision. Existing accepted attempts retain their original adapter/config snapshot.
6. `fork_subagent({instructions_for_new_agent:"...",name:"..."})` inherits full persisted context by default. Use `context:"clean"` and a self-contained assignment for fresh review. Creation returns a stable ID; the runner publishes its session after the finalized tool-batch boundary, then launches it.
7. Use `/swarm` for agents/details and Tab or `/swarm channels` for public channel history/search. Use the `swarm-agent` skill for work ownership, peer discovery, messaging, channel organization and handoffs.

Namespace settings example (paths here are relative to the namespace settings file):

```json
{
  "swarm": {
    "defaultLaunchLocation": "cluster",
    "launchLocations": {
      "cluster": {
        "type": "script",
        "submit": ["./launchers/cluster-v1/slurm-adapter.mjs", "submit"],
        "query": ["./launchers/cluster-v1/slurm-adapter.mjs", "query"],
        "cancel": ["./launchers/cluster-v1/slurm-adapter.mjs", "cancel"],
        "namespaceMount": "/compute/shared/pi/swarm"
      }
    }
  }
}
```

For that mapping, set global `swarm.swarmRoot` to the submission-host shared root (e.g. `/shared/pi/swarm`). The namespace suffix is preserved on the execution mount. Without a mount override, the same absolute namespace path is forwarded. Global defaults come from the actual Pi agent directory's `settings.json`; namespace overrides replace an entire same-named location. Only argv[0] resolves relative to the defining file. Interpreter script arguments should be absolute.

## Implement the adapter contract

Adapters execute on the recorded launch owner (currently root/submission host), not on arbitrary compute nodes. They receive immutable requests in `launches/LAUNCH_ID/request.json`.

| Operation | Appended arguments                             | Required stdout JSON                                                           |
| --------- | ---------------------------------------------- | ------------------------------------------------------------------------------ |
| submit    | `--request ABS_REQUEST_PATH -- WORKER_ARGV...` | `{"launch_id":"UUID","handle":"JOB","state":"queued"}`                         |
| query     | `--request ABS_REQUEST_PATH`                   | `{"launch_id":"UUID","state":"running"}` with optional handle                  |
| cancel    | `--request ABS_REQUEST_PATH`                   | acknowledgement JSON such as `{"launch_id":"UUID","state":"cancel_requested"}` |

Query states: `queued`, `running`, `completed`, `failed`, `preempted`, `canceled`, `unknown`. Terminal states certify that **all job writers are stopped**. Cancellation acknowledgement records a request; query/runtime exit establishes termination. Root keeps stop latches until old ownership/jobs are resolved.

Implementation checklist:

- Parse argv structurally. Consume `--request` and its path; forward only argv after `--` unchanged to `pi-swarm-node` or `node /absolute/package/dist/worker.mjs`. The four worker flags are `--swarm-node`, `--swarm-dir`, `--swarm-agent-id`, `--swarm-launch-id`. Preserve paths containing spaces with argv APIs or quoted `"$@"`.
- Read `launch_id` from the request and use it as scheduler identity/idempotency key. Discover by that key even when a crash prevented saving the handle. Persist a submission intent before scheduling; ambiguous acceptance requires query/reconciliation rather than another submission.
- Return one JSON object on stdout; route scheduler output/logging to stderr or captured files. Use nonzero exit for failure. The plugin bounds adapter execution to ten seconds and treats timed-out/malformed submission as unknown.
- Supply deployment environment, account/partition options, credentials, modules/container and an existing working directory. Worker argv already carries the execution-host namespace path. Keep secrets in the environment/site credential store.
- Query queued/running jobs and scheduler history. Report `unknown` when evidence is missing. For duplicate jobs sharing a launch key, terminal means every matching allocation is terminal.
- Cancel all matching allocations. Declare success only at the acknowledgement level; follow with query. Scheduler containment covers subprocesses beyond the worker's process group.
- Keep accepted bundles available and immutable: retry/query/cancel use the original snapshot and entry-point digest. Publish new bundles/paths for later launches.

First run [`examples/forwarding-adapter.mjs`](examples/forwarding-adapter.mjs) against a fixture request to inspect argv. It returns a fake queued handle and records the vector; then test submit/query/cancel with fake scheduler commands, followed by an authorized real job on the intended deployment. Cover spaces, duplicate submits, queued/running/terminal/unknown, cancellation, lost handle and unavailable scheduler.

## Observe and control

- `/swarm config`: validates and displays effective file layers, locations, capabilities and revision. Automatic root reads publish validated snapshots; remote nodes use that shared revision.
- `/swarm version`: namespace protocol and creation build plus actual per-node runtime builds.
- `/swarm stop UUID [--graceful --timeout 180]`: confirmed target stop.
- `/swarm kill-all [--graceful --timeout 180]`: confirmed whole-swarm stop; retains the interactive root shell and all sessions. Root tool `stop_swarm` targets workers and leaves root model work available.
- `/swarm restart-all` / `/swarm resume` / `restart_swarm`: reconcile old jobs/owners, release latches and queue eligible stopped workers with their original IDs/sessions and fresh launch generations. Already-running peers remain running. Subset omissions stay stopped. Each resumed session receives a persisted runtime-resume notice without spending an extra model turn or repeating its original assignment.
- `end_agent`: parent/root retirement, with descendants reparented. Unread DMs defer retirement; use execution stops for temporary shutdown.

Root can disconnect while submitted workers continue communicating. Root-owned future submissions wait for its return. Resolve ambiguous ownership with actual process/scheduler evidence before recovery; timestamps are observations, not fencing.

## Compatible rolling upgrades

When upgrading a namespace from an earlier chat transport, first stop/reconcile workers and then reload the root with this release. Root activation migrates retained sends to named channel/per-agent self-contained mailbox files and sets `chat_transport: "mailbox-v2"` while preserving retained state; it refuses activation with outstanding worker owners. Upgrade worker executables before restarting them. Older binaries reject this capability marker, avoiding silent missing messages. Releases implementing this transport can subsequently coexist.

Local launches forward the active SDK package and actual Pi agent directory, including managed installations. Discovery recognizes `PI_MANAGED_INSTALL_ROOT` and `PI_CODING_AGENT_DIR/install/current-version` plus `releases/`. For remote adapters with a different installation path, configure the job environment's `PI_SWARM_SDK_DIR` to that node's Pi SDK package directory and optionally `PI_SWARM_NODE` to its Node executable. Do not forward a host-only SDK path to a different mount. `PI_SWARM_PI` selects an executable for fallback discovery.

A fork returns an explicitly unconfirmed launch until the finalized context is published and startup admits it. Local preflight reports missing SDK/worker files before allocation; later startup failures generate parent steering notices with agent/launch IDs and a log path. Inspect that diagnostic, repair configuration, and restart the retained identity. Send results warn when a recipient is stopped, failed, offline, queued or uncertain, and subsequent failure notices are deduplicated across resumption. Channel posts are retained even with no subscribers; subscription returns recent history. Use `read_channel` with `cursor: previous.next_cursor` for late-synchronized history rather than numerical offsets.

Protocol **1** is the shared-format/behavior compatibility contract. Source hashes identify actual builds, while the namespace's initial build remains provenance. Install compatible releases side by side in immutable paths and reload/resume the root on the new release; existing compatible workers continue. Update future launcher paths/config, then stop/restart workers individually or in batches. IDs, transcripts, channels, receipts and pending messages remain intact. Verify actual handshakes in `/swarm version`.

Mixed builds must implement the active namespace transport. Creation provenance and existing launch requests remain unchanged, but pre-append binaries must be replaced during transport activation. Protocol changes require a release-specific data migration at a quiescent checkpoint. Take a complete namespace backup before such maintenance and preserve accepted work when planning rollback.
