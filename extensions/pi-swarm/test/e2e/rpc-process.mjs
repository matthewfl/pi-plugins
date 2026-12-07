import { spawn, execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitFor(label, check, { timeout = 12000, health } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    health?.();
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
export function piExecutable() {
  return (
    process.env.PI_SWARM_PI ??
    execFileSync("which", ["pi"], { encoding: "utf8" }).trim()
  );
}

// Deliberately speaks the public JSONL protocol, not AgentSession or extension
// internals. Only LF is framing: U+2028/U+2029 inside JSON are ordinary data.
export class RpcProcess {
  constructor({ executable, args, cwd, env, logs, name, expectedError }) {
    this.expectedError = expectedError;
    this.expectedErrors = [];
    this.records = [];
    this.pending = new Map();
    this.confirmations = [];
    this.fatal = undefined;
    this.closing = false;
    this.exited = false;
    this.buffer = "";
    this.stderr = "";
    this.confirm = undefined;
    this.inputLog = createWriteStream(join(logs, `${name}.stdin.jsonl`), {
      mode: 0o600,
    });
    this.outputLog = createWriteStream(join(logs, `${name}.stdout.jsonl`), {
      mode: 0o600,
    });
    this.errorLog = createWriteStream(join(logs, `${name}.stderr.log`), {
      mode: 0o600,
    });
    this.child = spawn(executable, ["--mode", "rpc", ...args], {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exit = new Promise((resolve) => {
      const finish = (result) => {
        if (this.exited) return;
        this.exited = true;
        this.exitResult = result;
        if (this.buffer.trim())
          this.fail(new Error(`Unterminated RPC stdout: ${this.buffer}`));
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(
            new Error(
              `Pi exited while a command was pending: ${JSON.stringify(result)}\n${this.stderr}`,
            ),
          );
        }
        this.pending.clear();
        this.inputLog.end();
        this.outputLog.end();
        this.errorLog.end();
        resolve(result);
      };
      this.child.once("error", (e) => {
        this.fail(e);
        finish({ error: e.message });
      });
      // close, not exit: drain the protocol pipes before closing their log files.
      this.child.once("close", (code, signal) => finish({ code, signal }));
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (text) => {
      this.stderr = (this.stderr + text).slice(-100000);
      this.errorLog.write(text);
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (text) => {
      this.outputLog.write(text);
      this.buffer += text;
      for (;;) {
        const end = this.buffer.indexOf("\n");
        if (end < 0) break;
        const line = this.buffer.slice(0, end).replace(/\r$/, "");
        this.buffer = this.buffer.slice(end + 1);
        if (!line) continue;
        try {
          this.receive(JSON.parse(line));
        } catch (e) {
          this.fail(
            new Error(`Invalid RPC record: ${line.slice(0, 500)}\n${e.stack}`),
          );
        }
      }
    });
    this.child.stdin.on("error", (e) => {
      if (!this.closing) this.fail(e);
    });
  }
  fail(error) {
    this.fatal ??= error;
  }
  assertHealthy() {
    if (this.fatal) throw this.fatal;
    if (this.exited && !this.closing)
      throw new Error(
        `Unexpected Pi exit: ${JSON.stringify(this.exitResult)}\n${this.stderr}`,
      );
  }
  receive(record) {
    this.records.push(record);
    if (record.type === "response") {
      const pending = this.pending.get(record.id);
      if (!pending) {
        this.fail(
          new Error(`Uncorrelated response: ${JSON.stringify(record)}`),
        );
        return;
      }
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.success) pending.resolve(record);
      else pending.reject(new Error(`RPC ${record.command}: ${record.error}`));
    } else if (
      record.type === "extension_ui_request" &&
      ["confirm", "select", "input", "editor"].includes(record.method)
    ) {
      if (record.method === "confirm" && this.confirm?.(record)) {
        this.confirmations.push(record);
        void this.write({
          type: "extension_ui_response",
          id: record.id,
          confirmed: true,
        }).catch((e) => this.fail(e));
      } else {
        void this.write({
          type: "extension_ui_response",
          id: record.id,
          cancelled: true,
        }).catch((e) => this.fail(e));
        this.fail(new Error(`Unexpected UI dialog: ${JSON.stringify(record)}`));
      }
    } else if (
      record.type === "extension_error" ||
      (record.type === "extension_ui_request" &&
        record.method === "notify" &&
        record.notifyType === "error") ||
      (record.type === "tool_execution_end" && record.isError) ||
      (record.type === "message_end" &&
        record.message?.role === "assistant" &&
        record.message.stopReason === "error")
    ) {
      if (this.expectedError?.(record)) this.expectedErrors.push(record);
      else this.fail(new Error(`Pi runtime error: ${JSON.stringify(record)}`));
    }
  }
  async write(record) {
    this.assertHealthy();
    const line = JSON.stringify(record) + "\n";
    this.inputLog.write(line);
    // The write callback waits until the chunk has flushed, honoring backpressure.
    await new Promise((resolve, reject) =>
      this.child.stdin.write(line, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  request(type, fields = {}, timeout = 12000) {
    this.assertHealthy();
    const id = randomUUID();
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${type} response timeout\n${this.stderr}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
    });
    void this.write({ id, type, ...fields }).catch((e) => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(e);
    });
    return result;
  }
  async prompt(message) {
    const after = this.records.length;
    const response = await this.request("prompt", { message });
    if (response.data.disposition !== "handled") {
      await waitFor(
        "agent_settled after prompt",
        () => this.records.slice(after).find((r) => r.type === "agent_settled"),
        { health: () => this.assertHealthy() },
      );
    }
    this.assertHealthy();
    return response;
  }
  async killSwarm(command = "/kill-full-swarm") {
    this.confirm = (record) => record.title === "Stop full swarm?";
    try {
      return await this.prompt(command);
    } finally {
      this.confirm = undefined;
    }
  }
  async close() {
    if (this.exited) return this.exitResult;
    this.closing = true;
    this.child.stdin.end();
    return waitFor(
      "orderly Pi RPC EOF exit",
      () => this.exited && this.exitResult,
      { timeout: 8000 },
    );
  }
  kill(signal) {
    if (this.exited) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  }
}
