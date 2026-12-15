import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringEnum, type JsonObject } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition, defineTool, type AgentToolResult, type AgentToolUpdateCallback,
  type BashToolDetails, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { startBashPerformance } from "../bash-performance.js";
import { detectDeleteCommand } from "../tool-approvals.js";
import { createHostBashOperations } from "../windows-bash-job.js";

export interface SessionBash {
  tool: ToolDefinition;
  hasRunning(): boolean;
  stopAll(): Promise<void>;
  dispose(): Promise<void>;
}

const YIELD_MS = 5_000;
const MAX_WAIT_MS = 300_000;
const MAX_TIMEOUT = 2_147_483_647 / 1000;
const MAX_RUNNING = 4;
const MAX_RECENT = 16;
const RECENT_TTL_MS = 10 * 60_000;
const MAX_PENDING_CHARS = 16 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;

const actions = ["start", "wait", "status", "input", "stop", "list"] as const;
type Action = typeof actions[number];
const fields: Record<Action, string[]> = {
  start: ["command", "timeout"], wait: ["execution_id", "wait_ms"], status: ["execution_id"],
  input: ["execution_id", "input", "eof"], stop: ["execution_id"], list: [],
};
const parameters = Type.Object({
  action: Type.Optional(Type.Unsafe<Action>(StringEnum(actions, { description: "Defaults to start. list takes no other fields." }))),
  command: Type.Optional(Type.String({ minLength: 1, description: "Shell command (required for start)" })),
  timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_TIMEOUT, description: "start only: hard timeout in seconds, including background time. No default." })),
  execution_id: Type.Optional(Type.String({ minLength: 1, description: "Required for wait, status, input and stop" })),
  wait_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_WAIT_MS, description: "wait only: milliseconds to wait, default 5000. Expiry leaves the process running." })),
  input: Type.Optional(Type.String({ description: "input only: exact text for piped stdin (include newline when needed), up to 64 KiB" })),
  eof: Type.Optional(Type.Boolean({ description: "input only: close stdin after any text; may be sent alone" })),
}, { additionalProperties: false });

type Args = Static<typeof parameters>;
type Result = AgentToolResult<unknown>;
type Update = AgentToolUpdateCallback<unknown>;
const summaryFields = {
  execution_id: Type.String(),
  status: Type.String({ description: "running, stopping, completed, failed, timed_out, stopped or list" }),
  pid: Type.Optional(Type.Integer()),
  total_output_bytes: Type.Optional(Type.Integer({ description: "Cumulative stdout and stderr bytes before truncation" })),
  last_output_ms_ago: Type.Optional(Type.Union([Type.Integer(), Type.Null()], { description: "Milliseconds since the last output, null until the first byte" })),
  wall_time_seconds: Type.Number(), exit_code: Type.Optional(Type.Number()),
};
const outputSchema = Type.Object({
  ...summaryFields, execution_id: Type.Optional(Type.String()), wall_time_seconds: Type.Optional(Type.Number()),
  output: Type.Optional(Type.String()), truncated: Type.Optional(Type.Boolean()),
  full_output_path: Type.Optional(Type.String()), full_output_error: Type.Optional(Type.String()),
  performance: Type.Optional(Type.Object({}, { additionalProperties: true })),
  error: Type.Optional(Type.String()), next: Type.Optional(Type.String()),
  executions: Type.Optional(Type.Array(Type.Object({ ...summaryFields, command: Type.String() }))),
});

function validate(action: Action, args: Args): string | undefined {
  if (!actions.includes(action)) return `Unknown bash action. Choose ${actions.join(", ")}.`;
  for (const key of Object.keys(args)) {
    if (key !== "action" && !fields[action].includes(key)) return `bash ${action} does not accept ${key}.`;
  }
  if (action === "start") {
    if (typeof args.command !== "string" || !args.command.trim()) return "bash start requires a nonempty command.";
    const { timeout } = args;
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT)) return `timeout must be positive and at most ${MAX_TIMEOUT} seconds.`;
  } else if (action !== "list" && (typeof args.execution_id !== "string" || !args.execution_id.trim())) {
    return `bash ${action} requires execution_id. Use action=list to find it.`;
  }
  const { wait_ms, input, eof } = args;
  if (wait_ms !== undefined && (!Number.isInteger(wait_ms) || wait_ms < 1 || wait_ms > MAX_WAIT_MS)) return `wait_ms must be an integer from 1 to ${MAX_WAIT_MS}.`;
  if (action === "input") {
    if (eof !== undefined && typeof eof !== "boolean") return "eof must be boolean.";
    if (input !== undefined && typeof input !== "string") return "input must be text.";
    if (!input && !eof) return "bash input requires text or eof=true.";
    if (input && Buffer.byteLength(input) > MAX_INPUT_BYTES) return "Send at most 64 KiB per input call.";
  }
}

function invalid(text: string): Result {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// UI updates and background notifications must not interrupt process supervision.
function notify(send: () => void): void {
  try { void Promise.resolve(send()).catch(() => undefined); } catch { /* Observer disconnected. */ }
}

type Finished = { summary: JsonObject; result: Result };

class Execution {
  readonly id = randomUUID();
  readonly controller = new AbortController();
  readonly started = performance.now();
  readonly decoder = new TextDecoder();
  done!: Promise<Finished>;
  waiter?: { resolve: (result?: Result) => void; update?: Update };
  pid?: number;
  stdin?: ChildProcess["stdin"];
  unfinishedLine = "";
  totalOutputBytes = 0;
  lastOutputAt?: number;
  monitor?: ReturnType<typeof startBashPerformance>;
  latest?: AgentToolResult<BashToolDetails | undefined>;
  pending = "";
  clipped = false;
  timedOut = false;
  yielded = false;

  constructor(readonly preview: string) {}

  spawn(child: ChildProcess, cwd: string): void {
    this.stdin = child.stdin;
    // A process may close stdin between checking writable and flushing a queued write.
    this.stdin?.on("error", () => undefined);
    this.pid = child.pid;
    if (this.pid) {
      try { this.monitor = startBashPerformance(this.pid, cwd); } catch { /* Sampling is optional. */ }
    }
  }

  // Pi owns the complete output. Keep only unread text for incremental polls, independent of its UI throttle.
  append(data: Buffer): void {
    if (!data.length) return;
    this.totalOutputBytes += data.length;
    this.lastOutputAt = performance.now();
    this.pending += this.decoder.decode(data, { stream: true });
    if (this.pending.length > MAX_PENDING_CHARS) {
      this.pending = this.pending.slice(-MAX_PENDING_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
      this.clipped = true;
    }
  }

  summary(): JsonObject {
    const now = performance.now();
    return {
      status: this.controller.signal.aborted ? "stopping" : "running", execution_id: this.id,
      ...(this.pid ? { pid: this.pid } : {}), wall_time_seconds: Math.round((now - this.started) / 100) / 10,
      total_output_bytes: this.totalOutputBytes,
      last_output_ms_ago: this.lastOutputAt === undefined ? null : Math.round(now - this.lastOutputAt),
    };
  }

  progress(note = ""): Result {
    let metrics: JsonObject;
    try { metrics = (this.monitor?.snapshot() as JsonObject | undefined) ?? { available: false }; }
    catch { metrics = { available: false }; }
    const info = { ...this.summary(), performance: metrics, truncated: this.clipped };
    const next = this.controller.signal.aborted ? "Use action=status to check termination."
      : `${note}Use action=wait, status, input or stop with this execution_id. Do not rerun the command.`;
    const output = this.pending;
    // A concurrent poll may preview the output but must not consume the waiting caller's data.
    if (!this.waiter) {
      this.pending = "";
      this.clipped = false;
    }
    const text = `${JSON.stringify(info)}\n${next}${output ? `\n\n${output}` : ""}`;
    return { content: [{ type: "text", text }], details: info, structuredContent: { ...info, next, output } };
  }

  // A detachable waiter avoids accumulating Promise.race continuations on a long-lived command.
  async wait(ms: number, signal?: AbortSignal, update?: Update): Promise<Result> {
    if (this.waiter) return invalid("Another call is waiting for this execution. Use action=status or stop.");
    const abort = () => this.controller.abort();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<Result | undefined>((resolve) => {
        this.waiter = { resolve, update };
        timer = setTimeout(() => resolve(undefined), ms);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
      if (result) return result;
      if (this.controller.signal.aborted) return (await this.done).result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.waiter = undefined;
    }
    this.yielded = true;
    return this.progress();
  }

  input(text: string, eof: boolean): Result {
    const pipe = this.stdin;
    if (this.controller.signal.aborted || !pipe?.writable || pipe.writableEnded) return invalid("This execution's stdin is closed or unavailable.");
    if (pipe.writableNeedDrain || pipe.writableLength + Buffer.byteLength(text) > MAX_INPUT_BYTES) return invalid("stdin is busy. Wait before sending more input.");
    // The approval hook sees individual payloads. Check the logical line synchronously with the
    // write, including continuations split across calls. Only normalize the copy used for screening.
    const combined = this.unfinishedLine + text;
    // Consume escaped backslashes in pairs so only an unpaired backslash splices a newline.
    const logical = combined.replace(/\\\\|\\\r?\n/g, match => match.endsWith("\n") ? "" : match);
    if (text && (this.unfinishedLine || logical !== combined)) {
      const detected = detectDeleteCommand(logical);
      if (detected && detectDeleteCommand(text)?.matched !== detected.matched) {
        const terminatesCheckedLine = /^[\t ]*(?:\r?\n|$)/.test(text) && !/\\\r?$/.test(this.unfinishedLine)
          && detectDeleteCommand(this.unfinishedLine)?.matched === detected.matched;
        if (!terminatesCheckedLine) return invalid("Split delete command blocked. Send deletion commands for approval as a complete input payload.");
      }
    }
    const carry = eof ? "" : logical.slice(logical.lastIndexOf("\n") + 1);
    if (Buffer.byteLength(carry) > MAX_INPUT_BYTES) return invalid("Unfinished stdin line exceeds 64 KiB. Finish the line with a newline or EOF.");
    try {
      // Queue a bounded write; the child may never read from the pipe.
      if (eof) pipe.end(text);
      else pipe.write(text);
      this.unfinishedLine = carry;
    } catch (error) {
      return invalid(`Cannot write to stdin: ${message(error)}`);
    }
    return this.progress(eof ? "Input and EOF queued. " : "Input queued. ");
  }
}

export async function createSessionBash(cwd: string, onFinish?: (executionId: string, status: string) => void): Promise<SessionBash> {
  const operationsFor = await createHostBashOperations();
  const active = new Map<string, Execution>();
  const recent = new Map<string, Finished & { expires: number }>();
  let expiryTimer: NodeJS.Timeout | undefined;
  let disposed = false;
  let stopping: Promise<void> | undefined;

  // Completion order is also expiration order. One timer releases cached output even in idle sessions.
  function pruneRecent(): void {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    const now = performance.now();
    for (const [id, entry] of recent) {
      if (recent.size <= MAX_RECENT && entry.expires > now) {
        expiryTimer = setTimeout(pruneRecent, Math.ceil(entry.expires - now)).unref();
        break;
      }
      recent.delete(id);
    }
  }

  async function run(job: Execution, callId: string, command: string, timeout: number | undefined, ctx: ExtensionToolContext): Promise<Finished> {
    // Install the initial waiter and publish done before Pi emits its first synchronous update.
    await Promise.resolve();
    let status: string;
    let result: Result;
    try {
      const host = operationsFor(child => job.spawn(child, ctx?.cwd || cwd));
      const bash = createBashToolDefinition(cwd, {
        operations: {
          async exec(cmd, dir, options) {
            try {
              return await host.exec(cmd, dir, {
                ...options,
                onData(data) {
                  job.append(data);
                  options.onData(data);
                },
              });
            } catch (error) {
              job.timedOut = message(error).startsWith("timeout:");
              throw error;
            }
          },
        },
      });
      const pi = await bash.execute(callId, { command, timeout }, job.controller.signal, partial => {
        job.latest = partial;
        const update = job.waiter?.update;
        if (update) notify(() => update(partial));
      }, ctx);
      status = pi.isError ? "failed" : "completed";
      result = { ...pi, structuredContent: { ...job.summary(), ...(pi.structuredContent as JsonObject), status } };
    } catch (error) {
      status = job.controller.signal.aborted ? "stopped" : job.timedOut ? "timed_out" : "failed";
      // Pi throws for abort and timeout after sending its last bounded snapshot.
      const details = job.latest?.details;
      const block = job.latest?.content[0];
      const output = block?.type === "text" ? block.text : "";
      const reason = message(error);
      result = {
        content: [{ type: "text", text: `[${status}] ${reason}` }], details, isError: true,
        structuredContent: {
          ...job.summary(), status, error: reason, output, truncated: !!details?.truncation?.truncated,
          ...(details?.fullOutputPath ? { full_output_path: details.fullOutputPath } : {}),
          ...(details?.fullOutputError ? { full_output_error: details.fullOutputError } : {}),
        },
      };
    } finally {
      try { job.monitor?.dispose(); } catch { /* A sampler failure must not block completion. */ }
    }
    const data = result.structuredContent as JsonObject;
    const summary: JsonObject = {
      ...job.summary(), command: job.preview, status, wall_time_seconds: data.wall_time_seconds,
      ...(data.exit_code !== undefined ? { exit_code: data.exit_code } : {}),
    };
    // Keep the original Pi text for a foreground start. Later queries also identify the final state.
    const finished: Finished = { summary, result };
    const first = result.content[0];
    if (data.exit_code !== undefined && first?.type === "text") {
      const text = `[${status}] execution_id=${job.id} exit_code=${data.exit_code}\n${first.text}`;
      finished.result = { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
    }
    active.delete(job.id);
    recent.set(job.id, { ...finished, expires: performance.now() + RECENT_TTL_MS });
    pruneRecent();
    if (job.waiter) job.waiter.resolve(job.yielded ? finished.result : result);
    else if (job.yielded && onFinish && !disposed && !job.controller.signal.aborted) notify(() => onFinish(job.id, status));
    return finished;
  }

  function stopAll(): Promise<void> {
    if (stopping) return stopping;
    const jobs = [...active.values()];
    stopping = Promise.all(jobs.map(job => job.done)).then(() => undefined).finally(() => { stopping = undefined; });
    for (const job of jobs) job.controller.abort();
    return stopping;
  }

  const tool = defineTool({
    name: "bash",
    label: "bash",
    description: "Run a shell command (action=start by default). After 5 seconds a running command yields an execution_id, load and new output. Use wait for more time, status for an immediate poll, input for piped stdin (no PTY), stop to terminate, or list for active and recent commands in this session. Finished results include combined output and exit_code when available.",
    promptSnippet: "Run bash commands and manage ongoing executions by execution_id",
    promptGuidelines: [
      "For running bash commands, check load and use wait, status, input or stop with the same execution_id. Do not rerun active commands. Only set timeout to terminate a command after a hard deadline.",
      "You can inspect PI_* environment variables for current model and session details.",
    ],
    parameters, outputSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(callId, args, signal, update, ctx): Promise<Result> {
      const action = args.action === undefined ? "start" : args.action;
      const problem = validate(action, args);
      if (problem) return invalid(problem);
      if (disposed) return invalid("This bash session has been disposed.");
      if (signal?.aborted) return invalid("Bash call cancelled.");
      if (action === "list") {
        const executions = [
          ...Array.from(active.values(), job => ({ ...job.summary(), command: job.preview })),
          ...Array.from(recent.values(), entry => entry.summary).reverse(),
        ];
        const data = { status: "list", executions };
        return { content: [{ type: "text", text: JSON.stringify(data) }], details: data, structuredContent: data };
      }
      if (action === "start") {
        if (stopping) return invalid("Bash executions are stopping. Wait for them to finish.");
        if (active.size >= MAX_RUNNING) return invalid(`Limit of ${MAX_RUNNING} running commands reached. Use list, then wait or stop.`);
        const command = args.command!;
        const job = new Execution(command.slice(0, 256));
        active.set(job.id, job);
        job.done = run(job, callId, command, args.timeout, ctx);
        return job.wait(YIELD_MS, signal, update);
      }
      const id = args.execution_id!;
      const job = active.get(id);
      if (!job) {
        const finished = recent.get(id);
        if (!finished) return invalid("Unknown or expired execution_id in this session. Use action=list.");
        if (action === "input") return invalid("Execution finished. Use action=status to retrieve its result.");
        return finished.result;
      }
      if (action === "stop") {
        job.controller.abort();
        return (await job.done).result;
      }
      if (action === "input") return job.input(args.input ?? "", args.eof ?? false);
      if (action === "status") return job.progress();
      return job.wait(args.wait_ms ?? YIELD_MS, signal, update);
    },
  });

  return {
    tool, hasRunning: () => active.size > 0, stopAll,
    async dispose() {
      disposed = true;
      await stopAll();
      clearTimeout(expiryTimer);
      recent.clear();
    },
  };
}
