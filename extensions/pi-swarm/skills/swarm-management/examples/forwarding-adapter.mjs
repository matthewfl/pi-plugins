#!/usr/bin/env node
// Forwarding-only smoke test. DOES NOT submit or launch a process.
import { readFile } from "node:fs/promises";
const args = process.argv.slice(2);
if (args[0] !== "--request" || args[2] !== "--")
  throw new Error("Expected --request PATH -- WORKER_ARGS...");
const request = JSON.parse(await readFile(args[1], "utf8"));
console.error(
  JSON.stringify({ dry_run: true, forwarded_worker_argv: args.slice(3) }),
);
console.log(
  JSON.stringify({
    launch_id: request.launch_id,
    handle: "dry-run-NOT-A-JOB",
    state: "queued",
  }),
);
