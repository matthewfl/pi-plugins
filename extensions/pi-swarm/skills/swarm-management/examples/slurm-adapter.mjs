#!/usr/bin/env node
// Illustrative Slurm adapter. Customize job environment/partition/account at the
// site; contract tests substitute sbatch/squeue/sacct/scancel on PATH.
import * as fs from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const [op, flag, requestPath, ...rest] = process.argv.slice(2);
const command = (name, args) =>
  execFileSync(name, args, {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
try {
  if (
    !["submit", "query", "cancel"].includes(op) ||
    flag !== "--request" ||
    !requestPath
  )
    throw Error(
      "Expected submit|query|cancel --request PATH [-- WORKER_ARGS...]",
    );
  const request = JSON.parse(await fs.readFile(requestPath, "utf8"));
  const id = request.launch_id;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw Error("Invalid launch ID");
  const name = `pi-swarm-${id}`;
  const parse = (text) =>
    text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [handle, state] = line.trim().split("|");
        if (!/^\d+(?:_\d+)?$/.test(handle) || !state)
          throw Error("Unexpected scheduler response");
        return { handle, state: state.split(/[ +]/)[0].toUpperCase() };
      });
  const find = () => {
    // A query error propagates; absence from the live queue alone is insufficient
    // to certify completion. sacct history establishes terminal allocation state.
    const active = parse(
      command("squeue", ["--noheader", "--name", name, "--format", "%i|%T"]),
    );
    if (active.length) return active;
    return parse(
      command("sacct", [
        "--noheader",
        "--allocations",
        "--name",
        name,
        "--starttime",
        "1970-01-01",
        "--format",
        "JobIDRaw,State",
        "--parsable2",
      ]),
    );
  };
  const stateOf = (rows) => {
    if (!rows.length) return "unknown";
    if (
      rows.some((r) =>
        [
          "RUNNING",
          "COMPLETING",
          "SUSPENDED",
          "CONFIGURING",
          "RESIZING",
          "SIGNALING",
          "STAGE_OUT",
        ].includes(r.state),
      )
    )
      return "running";
    if (
      rows.some((r) =>
        ["PENDING", "REQUEUED", "REQUEUE_FED", "REQUEUE_HOLD"].includes(
          r.state,
        ),
      )
    )
      return "queued";
    const terminal = [
      "COMPLETED",
      "CANCELLED",
      "FAILED",
      "TIMEOUT",
      "NODE_FAIL",
      "OUT_OF_MEMORY",
      "PREEMPTED",
      "BOOT_FAIL",
      "DEADLINE",
      "REVOKED",
    ];
    if (rows.some((r) => !terminal.includes(r.state))) return "unknown";
    if (rows.every((r) => r.state === "COMPLETED")) return "completed";
    if (rows.some((r) => r.state === "PREEMPTED")) return "preempted";
    if (rows.every((r) => r.state === "CANCELLED")) return "canceled";
    return "failed";
  };
  const rows = find();
  let result;
  if (op === "submit") {
    if (rest[0] !== "--" || rest.length < 2)
      throw Error("Worker argv required after --");
    if (rows.length)
      result = {
        launch_id: id,
        handle: rows.map((r) => r.handle).join(","),
        state: "queued",
      };
    else {
      // Durable intent fences uncertain retries after sbatch accepted but the
      // caller died. Query by name instead of blindly submitting a second job.
      const intent = await fs.open(
        join(dirname(requestPath), "slurm-submit-intent"),
        "wx",
        0o600,
      );
      await intent.writeFile(id + "\n");
      await intent.sync();
      await intent.close();
      const job =
        process.env.PI_SWARM_JOB_SCRIPT ||
        fileURLToPath(new URL("./worker-job.sh", import.meta.url));
      const handle = command("sbatch", [
        "--parsable",
        "--job-name",
        name,
        "--output",
        join(dirname(requestPath), "slurm-%j.log"),
        job,
        ...rest.slice(1),
      ]).split(";")[0];
      if (!/^\d+$/.test(handle))
        throw Error("Unexpected sbatch handle; reconcile by launch ID");
      result = { launch_id: id, handle, state: "queued" };
    }
  } else if (op === "query") {
    if (rest.length) throw Error("Unexpected query arguments");
    result = {
      launch_id: id,
      state: stateOf(rows),
      ...(rows.length ? { handle: rows.map((r) => r.handle).join(",") } : {}),
    };
  } else {
    if (rest.length) throw Error("Unexpected cancel arguments");
    if (rows.length)
      command(
        "scancel",
        rows.map((r) => r.handle),
      );
    result = {
      launch_id: id,
      state: rows.length ? "cancel_requested" : "unknown",
    };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
} catch (e) {
  console.error(String(e.message));
  process.exitCode = 1;
}
