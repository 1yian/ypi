import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createWriteStream,
  mkdirSync,
  readFileSync,
  type WriteStream,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getShellConfig,
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";

const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

export const DEFAULT_FOREGROUND_TIMEOUT_S = 30;
export const MAX_FOREGROUND_TIMEOUT_S = 600;
export const DEFAULT_REMIND_AFTER_S = 1800;
export const MAX_REMIND_AFTER_S = 86_400;

const OUTPUT_TAIL_MAX_CHARS = 4000;
const OUTPUT_TAIL_MAX_LINES = 40;
const LIVE_OUTPUT_MAX_BYTES = 64 * 1024;
const FOREGROUND_BUFFER_MAX_BYTES = DEFAULT_MAX_BYTES * 2;
const EXIT_STDIO_GRACE_MS = 100;
const STREAM_UPDATE_THROTTLE_MS = 100;
const MAX_RETAINED_FINISHED = 50;

export type BackgroundReason = "explicit" | "timeout" | "user_input";
type TaskStatus = "running" | "completed" | "failed" | "stopped";

export interface TaskSnapshot {
  readonly id: string;
  readonly title: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly outputFile: string;
  readonly status: TaskStatus;
  readonly mode: "foreground" | "background";
  readonly backgroundReason: BackgroundReason | undefined;
  readonly startedAt: number;
  readonly lastOutputAt: number;
  readonly endedAt: number | undefined;
  readonly remindAfterSeconds: number | null;
  readonly exitCode: number | undefined;
  readonly errorMessage: string | undefined;
  readonly pid: number | undefined;
}

interface TaskCompletionNotification {
  readonly kind: "completion";
  readonly task: TaskSnapshot;
  readonly outputTail: string;
  readonly xml: string;
}

interface TaskReminderNotification {
  readonly kind: "reminder";
  readonly task: TaskSnapshot;
  readonly outputTail: string;
  readonly xml: string;
}

export type TaskNotification = TaskCompletionNotification | TaskReminderNotification;

interface ForegroundProgress {
  readonly text: string;
  readonly truncation: TruncationResult | undefined;
  readonly fullOutputPath: string | undefined;
}

export type BashExecutionResult =
  | {
      readonly kind: "completed";
      readonly text: string;
      readonly exitCode: number;
      readonly isError: boolean;
      readonly truncation: TruncationResult | undefined;
      readonly fullOutputPath: string | undefined;
      readonly wallTimeSeconds: number;
    }
  | {
      readonly kind: "backgrounded";
      readonly task: TaskSnapshot;
      readonly reason: BackgroundReason;
      readonly xml: string;
    };

export interface RunBashOptions {
  readonly command: string;
  readonly title?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly shellPath?: string;
  readonly timeout?: number;
  readonly runInBackground?: boolean;
  readonly remindAfter?: number | null;
  readonly signal?: AbortSignal;
  readonly onUpdate?: (progress: ForegroundProgress) => void;
}

export interface AsyncBashManagerOptions {
  readonly outputDir?: string;
  readonly defaultForegroundTimeoutSeconds?: number;
  readonly defaultRemindAfterSeconds?: number;
  readonly onNotification?: (notification: TaskNotification) => void;
  readonly onTasksChanged?: (runningBackgroundCount: number) => void;
  readonly onTaskOutput?: (taskId: string) => void;
}

interface ManagedTask {
  readonly id: string;
  readonly title: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly outputFile: string;
  readonly startedAt: number;
  lastOutputAt: number;
  endedAt: number | undefined;
  status: TaskStatus;
  mode: "foreground" | "background";
  backgroundReason: BackgroundReason | undefined;
  remindAfterSeconds: number | null;
  exitCode: number | undefined;
  errorMessage: string | undefined;
  pid: number | undefined;
  notified: boolean;
  logStream: WriteStream | undefined;
  foregroundChunks: Buffer[];
  foregroundBytes: number;
  totalBytes: number;
  tailChunks: Buffer[];
  tailBytes: number;
  reminderTimer: ReturnType<typeof setTimeout> | undefined;
  foregroundTimer: ReturnType<typeof setTimeout> | undefined;
  postExitTimer: ReturnType<typeof setTimeout> | undefined;
  backgroundWaiter: ((reason: BackgroundReason) => void) | undefined;
}

function defaultTaskOutputDir(): string {
  if (process.platform === "win32") {
    return join(tmpdir(), "pi", "tasks");
  }
  return "/tmp/pi/tasks";
}

function sanitizeOutput(text: string): string {
  let output = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      (code >= 65_529 && code <= 65_531);
    if (!isControl) {
      output += ch;
    }
  }
  return output;
}

function formatSeconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

function resolveForegroundTimeoutSeconds(
  timeout: number | undefined,
  defaultSeconds: number,
): number {
  const value = timeout ?? defaultSeconds;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Invalid timeout: must be a positive finite number of seconds");
  }
  if (value > MAX_FOREGROUND_TIMEOUT_S) {
    throw new Error(`Invalid timeout: maximum is ${MAX_FOREGROUND_TIMEOUT_S} seconds`);
  }
  return value;
}

function validateRemindAfterSeconds(
  remindAfter: number | null | undefined,
  defaultSeconds: number,
): number | null {
  if (remindAfter === null) return null;
  const value = remindAfter ?? defaultSeconds;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Invalid remind_after: must be a positive finite number of seconds or null");
  }
  if (value > MAX_REMIND_AFTER_S) {
    throw new Error(`Invalid remind_after: maximum is ${MAX_REMIND_AFTER_S} seconds`);
  }
  return value;
}

function getTaskkillPath(): string {
  return join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "taskkill.exe");
}

function tryKillPid(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      const child = spawn(getTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      child.once("error", () => undefined);
    } catch {
      return;
    }
    return;
  }

  if (process.platform === "darwin") {
    tryKillPid(-pid, "SIGSTOP");
  }

  if (!tryKillPid(-pid, "SIGKILL")) {
    tryKillPid(pid, "SIGKILL");
  }
}

function boundTailPreview(raw: string): string {
  const cleaned = sanitizeOutput(raw).trimEnd();
  if (cleaned.length === 0) return "(no output)";
  const lines = cleaned.split("\n");
  const slicedLines =
    lines.length > OUTPUT_TAIL_MAX_LINES ? lines.slice(-OUTPUT_TAIL_MAX_LINES) : lines;
  const joined = slicedLines.join("\n");
  if (joined.length <= OUTPUT_TAIL_MAX_CHARS) return joined;
  return joined.slice(-OUTPUT_TAIL_MAX_CHARS);
}

function formatBackgroundedXml(task: TaskSnapshot, reason: BackgroundReason): string {
  const remindLine =
    task.remindAfterSeconds === null
      ? "  <remind_after>disabled</remind_after>"
      : `  <remind_after>${task.remindAfterSeconds}</remind_after>`;
  return [
    "<task-backgrounded>",
    `  <id>${task.id}</id>`,
    `  <reason>${reason}</reason>`,
    `  <output_file>${task.outputFile}</output_file>`,
    remindLine,
    "  <message>You will be notified automatically upon completion.</message>",
    "</task-backgrounded>",
  ].join("\n");
}

function formatReminderXml(task: TaskSnapshot, outputTail: string, now: number): string {
  const runtime = formatSeconds(now - task.startedAt);
  const lastOutput = formatSeconds(now - task.lastOutputAt);
  const nextReminder =
    task.remindAfterSeconds === null ? "disabled" : `${task.remindAfterSeconds}s`;
  return [
    "<task-reminder>",
    `  <id>${task.id}</id>`,
    `  <command>${task.command}</command>`,
    `  <runtime>${runtime}</runtime>`,
    `  <last_output>${lastOutput} ago</last_output>`,
    `  <output_tail>${outputTail}</output_tail>`,
    `  <next_reminder>${nextReminder}</next_reminder>`,
    "</task-reminder>",
  ].join("\n");
}

function formatNotificationXml(task: TaskSnapshot, outputTail: string): string {
  const endTime = task.endedAt ?? Date.now();
  const runtime = formatSeconds(endTime - task.startedAt);
  const lines = [
    "<task-notification>",
    `  <id>${task.id}</id>`,
    `  <status>${task.status}</status>`,
    `  <command>${task.command}</command>`,
  ];
  if (task.exitCode !== undefined) {
    lines.push(`  <exit_code>${task.exitCode}</exit_code>`);
  }
  if (task.errorMessage !== undefined) {
    lines.push(`  <error>${task.errorMessage}</error>`);
  }
  lines.push(
    `  <runtime>${runtime}</runtime>`,
    `  <output_tail>${outputTail}</output_tail>`,
    `  <output_file>${task.outputFile}</output_file>`,
    "</task-notification>",
  );
  return lines.join("\n");
}

function toSnapshot(task: ManagedTask): TaskSnapshot {
  return {
    id: task.id,
    title: task.title,
    command: task.command,
    cwd: task.cwd,
    outputFile: task.outputFile,
    status: task.status,
    mode: task.mode,
    backgroundReason: task.backgroundReason,
    startedAt: task.startedAt,
    lastOutputAt: task.lastOutputAt,
    endedAt: task.endedAt,
    remindAfterSeconds: task.remindAfterSeconds,
    exitCode: task.exitCode,
    errorMessage: task.errorMessage,
    pid: task.pid,
  };
}

function readTailPreview(task: ManagedTask): string {
  if (task.tailChunks.length > 0) {
    return boundTailPreview(Buffer.concat(task.tailChunks).toString("utf8"));
  }
  try {
    return boundTailPreview(readFileSync(task.outputFile, "utf8"));
  } catch {
    return "(no output)";
  }
}

function appendRollingBuffer(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  maxBytes: number,
): number {
  chunks.push(chunk);
  let total = currentBytes + chunk.length;
  while (total > maxBytes && chunks.length > 1) {
    const dropped = chunks.shift();
    if (dropped !== undefined) {
      total -= dropped.length;
    }
  }
  if (total > maxBytes && chunks.length === 1) {
    const only = chunks[0];
    if (only !== undefined && only.length > maxBytes) {
      chunks[0] = only.subarray(only.length - maxBytes);
      total = chunks[0].length;
    }
  }
  return total;
}

function formatCompletedOutput(
  rawText: string,
  fullOutputPath: string | undefined,
): { readonly text: string; readonly truncation: TruncationResult | undefined } {
  const cleaned = sanitizeOutput(rawText);
  const truncation = truncateTail(cleaned, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  let text = truncation.content || "(no output)";
  if (!truncation.truncated) {
    return { text, truncation: undefined };
  }
  const startLine = truncation.totalLines - truncation.outputLines + 1;
  const endLine = truncation.totalLines;
  const fullHint = fullOutputPath !== undefined ? ` Full output: ${fullOutputPath}` : "";
  if (truncation.lastLinePartial) {
    text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine}.${fullHint}]`;
  } else if (truncation.truncatedBy === "lines") {
    text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}.${fullHint}]`;
  } else {
    text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit).${fullHint}]`;
  }
  return { text, truncation };
}

function ensureDirectoryExists(cwd: string): void {
  try {
    accessSync(cwd, fsConstants.F_OK);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  }
}

function closeLogStream(task: ManagedTask): Promise<void> {
  const stream = task.logStream;
  if (stream === undefined) return Promise.resolve();
  task.logStream = undefined;
  return new Promise((resolve) => {
    if (stream.writableEnded || stream.destroyed) {
      resolve();
      return;
    }
    stream.once("finish", () => {
      resolve();
    });
    stream.once("error", () => {
      resolve();
    });
    stream.end();
  });
}

function clearReminderTimer(task: ManagedTask): void {
  if (task.reminderTimer === undefined) return;
  clearTimeout(task.reminderTimer);
  task.reminderTimer = undefined;
}

function clearForegroundTimer(task: ManagedTask): void {
  if (task.foregroundTimer === undefined) return;
  clearTimeout(task.foregroundTimer);
  task.foregroundTimer = undefined;
}

function clearPostExitTimer(task: ManagedTask): void {
  if (task.postExitTimer === undefined) return;
  clearTimeout(task.postExitTimer);
  task.postExitTimer = undefined;
}

function spawnShellProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  shellPath?: string,
): ChildProcess {
  const shellConfig = getShellConfig(shellPath);
  const transport: string = shellConfig.commandTransport ?? "argv";
  const commandFromStdin = transport === "stdin";
  const child = spawn(
    shellConfig.shell,
    transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
    {
      cwd,
      detached: process.platform !== "win32",
      env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
      stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (commandFromStdin) {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(command);
  }
  return child;
}

export class AsyncBashManager {
  private readonly outputDir: string;
  private readonly defaultForegroundTimeoutSeconds: number;
  private readonly defaultRemindAfterSeconds: number;
  private readonly onNotification: ((notification: TaskNotification) => void) | undefined;
  private readonly onTasksChanged: ((runningBackgroundCount: number) => void) | undefined;
  private readonly onTaskOutput: ((taskId: string) => void) | undefined;
  private readonly tasks = new Map<string, ManagedTask>();
  private shuttingDown = false;

  public constructor(options: AsyncBashManagerOptions = {}) {
    this.outputDir = options.outputDir ?? defaultTaskOutputDir();
    this.defaultForegroundTimeoutSeconds =
      options.defaultForegroundTimeoutSeconds ?? DEFAULT_FOREGROUND_TIMEOUT_S;
    this.defaultRemindAfterSeconds = options.defaultRemindAfterSeconds ?? DEFAULT_REMIND_AFTER_S;
    this.onNotification = options.onNotification;
    this.onTasksChanged = options.onTasksChanged;
    this.onTaskOutput = options.onTaskOutput;
  }

  private allocateId(): string {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomBytes(3).toString("hex");
      if (!this.tasks.has(candidate)) return candidate;
    }
    return `${Date.now().toString(16)}${randomBytes(2).toString("hex")}`;
  }

  private emitRunningCount(): void {
    if (this.onTasksChanged === undefined) return;
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.mode === "background") {
        count += 1;
      }
    }
    this.onTasksChanged(count);
  }

  private openLogStream(task: ManagedTask): WriteStream {
    if (task.logStream !== undefined) return task.logStream;
    mkdirSync(this.outputDir, { recursive: true, mode: 0o700 });
    const stream = createWriteStream(task.outputFile, { flags: "a", mode: 0o600 });
    stream.on("error", () => undefined);
    for (const chunk of task.foregroundChunks) {
      stream.write(chunk);
    }
    task.logStream = stream;
    return stream;
  }

  private armReminderTimer(task: ManagedTask): void {
    clearReminderTimer(task);
    if (
      this.shuttingDown ||
      task.status !== "running" ||
      task.mode !== "background" ||
      task.remindAfterSeconds === null
    ) {
      return;
    }
    const intervalMs = Math.round(task.remindAfterSeconds * 1000);
    task.reminderTimer = setTimeout(() => {
      task.reminderTimer = undefined;
      if (
        this.shuttingDown ||
        task.status !== "running" ||
        task.mode !== "background" ||
        task.remindAfterSeconds === null
      ) {
        return;
      }
      const snapshot = toSnapshot(task);
      const outputTail = readTailPreview(task);
      const xml = formatReminderXml(snapshot, outputTail, Date.now());
      this.onNotification?.({ kind: "reminder", task: snapshot, outputTail, xml });
      this.armReminderTimer(task);
    }, intervalMs);
    task.reminderTimer.unref();
  }

  private pruneFinishedTasks(): void {
    const finished: ManagedTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "running") finished.push(task);
    }
    if (finished.length <= MAX_RETAINED_FINISHED) return;
    const sorted = finished.toSorted(
      (a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt),
    );
    const overflow = sorted.length - MAX_RETAINED_FINISHED;
    for (let i = 0; i < overflow; i += 1) {
      const victim = sorted[i];
      if (victim !== undefined) this.tasks.delete(victim.id);
    }
  }

  public hasForegroundTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.mode === "foreground") return true;
    }
    return false;
  }

  public backgroundForegroundTasks(reason: BackgroundReason): readonly TaskSnapshot[] {
    const backgrounded: TaskSnapshot[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "running" || task.mode !== "foreground") continue;
      const waiter = task.backgroundWaiter;
      if (waiter === undefined) continue;
      waiter(reason);
      backgrounded.push(toSnapshot(task));
    }
    return backgrounded;
  }

  public listTasks(): readonly TaskSnapshot[] {
    return [...this.tasks.values()]
      .filter((task) => task.mode === "background" || task.status === "running")
      .map((task) => toSnapshot(task))
      .toSorted((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (a.status !== "running" && b.status === "running") return 1;
        return b.startedAt - a.startedAt;
      });
  }

  public stopTask(id: string): TaskSnapshot {
    const task = this.tasks.get(id);
    if (task === undefined) {
      throw new Error(`Unknown task ID: ${id}`);
    }
    if (task.status !== "running") {
      return toSnapshot(task);
    }
    task.status = "stopped";
    task.endedAt = Date.now();
    task.notified = true;
    clearReminderTimer(task);
    clearForegroundTimer(task);
    clearPostExitTimer(task);
    if (task.pid !== undefined) {
      killProcessTree(task.pid);
    }
    void closeLogStream(task);
    this.emitRunningCount();
    this.pruneFinishedTasks();
    return toSnapshot(task);
  }

  public updateReminder(id: string, remindAfter: number | null): TaskSnapshot {
    const task = this.tasks.get(id);
    if (task === undefined) {
      throw new Error(`Unknown task ID: ${id}`);
    }
    if (task.status !== "running") {
      throw new Error(`Task ${id} is not running (status: ${task.status})`);
    }
    const validated = validateRemindAfterSeconds(remindAfter, this.defaultRemindAfterSeconds);
    task.remindAfterSeconds = validated;
    if (task.mode === "background") {
      this.armReminderTimer(task);
    }
    return toSnapshot(task);
  }

  public shutdown(): void {
    this.shuttingDown = true;
    for (const task of this.tasks.values()) {
      clearReminderTimer(task);
      clearForegroundTimer(task);
      clearPostExitTimer(task);
      if (task.status === "running") {
        task.status = "stopped";
        task.endedAt = Date.now();
        task.notified = true;
        if (task.pid !== undefined) {
          killProcessTree(task.pid);
        }
      }
      void closeLogStream(task);
    }
    this.emitRunningCount();
  }

  public run(options: RunBashOptions): Promise<BashExecutionResult> {
    if (options.signal?.aborted === true) {
      return Promise.reject(new Error("Command aborted"));
    }
    try {
      ensureDirectoryExists(options.cwd);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    let foregroundTimeoutSeconds: number;
    let remindAfterSeconds: number | null;
    try {
      foregroundTimeoutSeconds = resolveForegroundTimeoutSeconds(
        options.timeout,
        this.defaultForegroundTimeoutSeconds,
      );
      remindAfterSeconds = validateRemindAfterSeconds(
        options.remindAfter,
        this.defaultRemindAfterSeconds,
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const runInBackground = options.runInBackground === true;

    const now = Date.now();
    const id = this.allocateId();
    const task: ManagedTask = {
      id,
      title: options.title,
      command: options.command,
      cwd: options.cwd,
      outputFile: join(this.outputDir, `${id}.log`),
      startedAt: now,
      lastOutputAt: now,
      endedAt: undefined,
      status: "running",
      mode: runInBackground ? "background" : "foreground",
      backgroundReason: runInBackground ? "explicit" : undefined,
      remindAfterSeconds,
      exitCode: undefined,
      errorMessage: undefined,
      pid: undefined,
      notified: false,
      logStream: undefined,
      foregroundChunks: [],
      foregroundBytes: 0,
      totalBytes: 0,
      tailChunks: [],
      tailBytes: 0,
      reminderTimer: undefined,
      foregroundTimer: undefined,
      postExitTimer: undefined,
      backgroundWaiter: undefined,
    };

    this.tasks.set(id, task);
    if (runInBackground) {
      this.openLogStream(task);
    }

    const child = spawnShellProcess(options.command, options.cwd, options.env, options.shellPath);
    task.pid = child.pid;

    if (runInBackground) {
      this.attachBackgroundLifecycle(task, child);
      this.armReminderTimer(task);
      this.emitRunningCount();
      const snapshot = toSnapshot(task);
      return Promise.resolve({
        kind: "backgrounded",
        task: snapshot,
        reason: "explicit",
        xml: formatBackgroundedXml(snapshot, "explicit"),
      });
    }

    this.emitRunningCount();
    return this.runForeground(task, child, foregroundTimeoutSeconds, options);
  }

  public getTaskLiveOutput(
    id: string,
  ): { readonly text: string; readonly truncated: boolean } | undefined {
    const task = this.tasks.get(id);
    if (task === undefined) return undefined;
    if (task.tailChunks.length === 0) {
      return { text: "", truncated: false };
    }
    return {
      text: Buffer.concat(task.tailChunks).toString("utf8"),
      truncated: task.totalBytes > task.tailBytes,
    };
  }

  private recordChunk(task: ManagedTask, chunk: Buffer): void {
    task.lastOutputAt = Date.now();
    task.totalBytes += chunk.length;
    task.tailBytes = appendRollingBuffer(
      task.tailChunks,
      task.tailBytes,
      chunk,
      LIVE_OUTPUT_MAX_BYTES,
    );
    if (task.logStream !== undefined) {
      task.logStream.write(chunk);
    } else if (task.totalBytes > DEFAULT_MAX_BYTES) {
      const stream = this.openLogStream(task);
      stream.write(chunk);
    }
    if (task.mode === "foreground") {
      task.foregroundBytes = appendRollingBuffer(
        task.foregroundChunks,
        task.foregroundBytes,
        chunk,
        FOREGROUND_BUFFER_MAX_BYTES,
      );
    }
    this.onTaskOutput?.(task.id);
  }

  private async emitCompletionAfterClose(task: ManagedTask): Promise<void> {
    await closeLogStream(task);
    if (this.shuttingDown || task.notified) return;
    task.notified = true;
    const snapshot = toSnapshot(task);
    const outputTail = readTailPreview(task);
    const xml = formatNotificationXml(snapshot, outputTail);
    this.onNotification?.({ kind: "completion", task: snapshot, outputTail, xml });
  }

  private finalizeBackgroundTask(
    task: ManagedTask,
    exitCode: number | undefined,
    errorMessage: string | undefined,
  ): void {
    if (task.status !== "running") return;
    task.endedAt = Date.now();
    task.exitCode = exitCode;
    task.errorMessage = errorMessage;
    task.status = exitCode === 0 && errorMessage === undefined ? "completed" : "failed";
    clearReminderTimer(task);
    clearPostExitTimer(task);
    this.emitRunningCount();
    this.pruneFinishedTasks();
    void this.emitCompletionAfterClose(task);
  }

  private attachBackgroundLifecycle(task: ManagedTask, child: ChildProcess): void {
    let exited = false;
    let resolvedCode: number | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const finalize = (code: number | undefined, errorMessage?: string): void => {
      if (task.status !== "running") return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      this.finalizeBackgroundTask(task, code, errorMessage);
    };

    const armGrace = (): void => {
      clearPostExitTimer(task);
      task.postExitTimer = setTimeout(() => {
        task.postExitTimer = undefined;
        finalize(resolvedCode);
      }, EXIT_STDIO_GRACE_MS);
      task.postExitTimer.unref();
    };

    const onChunk = (data: Buffer): void => {
      this.recordChunk(task, data);
      if (exited && task.status === "running") armGrace();
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.stdout?.once("end", () => {
      stdoutEnded = true;
      if (exited && stderrEnded) finalize(resolvedCode);
    });
    child.stderr?.once("end", () => {
      stderrEnded = true;
      if (exited && stdoutEnded) finalize(resolvedCode);
    });
    child.once("error", (error) => {
      finalize(undefined, error.message);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      resolvedCode = code ?? (signal !== null ? 128 + (osConstants.signals[signal] ?? 0) : 1);
      if (stdoutEnded && stderrEnded) {
        finalize(resolvedCode);
      } else {
        armGrace();
      }
    });
    child.once("close", (code, signal) => {
      const finalCode =
        code ?? (signal !== null ? 128 + (osConstants.signals[signal] ?? 0) : (resolvedCode ?? 1));
      finalize(finalCode);
    });
  }

  private runForeground(
    task: ManagedTask,
    child: ChildProcess,
    timeoutSeconds: number,
    options: RunBashOptions,
  ): Promise<BashExecutionResult> {
    const startedPerf = performance.now();
    return new Promise<BashExecutionResult>((resolve, reject) => {
      let settledForeground = false;
      let exited = false;
      let resolvedCode: number | undefined;
      let stdoutEnded = child.stdout === null;
      let stderrEnded = child.stderr === null;
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;

      const clearUpdateTimer = (): void => {
        if (updateTimer !== undefined) {
          clearTimeout(updateTimer);
          updateTimer = undefined;
        }
      };

      const emitUpdate = (): void => {
        if (options.onUpdate === undefined || !updateDirty || settledForeground) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const raw = Buffer.concat(task.foregroundChunks).toString("utf8");
        const formatted = formatCompletedOutput(
          raw,
          task.logStream !== undefined ? task.outputFile : undefined,
        );
        options.onUpdate({
          text: formatted.text,
          truncation: formatted.truncation,
          fullOutputPath:
            formatted.truncation !== undefined && task.logStream !== undefined
              ? task.outputFile
              : undefined,
        });
      };

      const scheduleUpdate = (): void => {
        if (options.onUpdate === undefined || settledForeground) return;
        updateDirty = true;
        const delay = STREAM_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          clearUpdateTimer();
          emitUpdate();
          return;
        }
        if (updateTimer === undefined) {
          updateTimer = setTimeout(() => {
            updateTimer = undefined;
            emitUpdate();
          }, delay);
          updateTimer.unref();
        }
      };

      let detachAbort: (() => void) | undefined;

      const detachForegroundHooks = (): void => {
        clearForegroundTimer(task);
        clearUpdateTimer();
        task.backgroundWaiter = undefined;
        detachAbort?.();
        detachAbort = undefined;
      };

      const onAbort = (): void => {
        if (settledForeground || task.mode !== "foreground") return;
        settledForeground = true;
        detachForegroundHooks();
        task.status = "stopped";
        task.endedAt = Date.now();
        task.notified = true;
        clearPostExitTimer(task);
        if (task.pid !== undefined) {
          killProcessTree(task.pid);
        }
        void closeLogStream(task);
        this.emitRunningCount();
        this.pruneFinishedTasks();
        const raw = Buffer.concat(task.foregroundChunks).toString("utf8");
        const partial = sanitizeOutput(raw).trimEnd();
        reject(new Error(partial.length > 0 ? `${partial}\n\nCommand aborted` : "Command aborted"));
      };

      const resolveAfterClose = async (
        code: number | undefined,
        errorMessage: string | undefined,
        raw: string,
        hadFullOutputFile: boolean,
      ): Promise<void> => {
        await closeLogStream(task);
        if (errorMessage !== undefined) {
          reject(new Error(errorMessage));
          return;
        }
        const finalCode = code ?? 1;
        const formatted = formatCompletedOutput(
          raw,
          hadFullOutputFile ? task.outputFile : undefined,
        );
        const wallTimeSeconds = Math.round((performance.now() - startedPerf) / 100) / 10;
        const text =
          finalCode !== 0
            ? `${formatted.text}\n\nCommand exited with code ${finalCode}`
            : formatted.text;
        resolve({
          kind: "completed",
          text,
          exitCode: finalCode,
          isError: finalCode !== 0,
          truncation: formatted.truncation,
          fullOutputPath:
            formatted.truncation !== undefined && hadFullOutputFile ? task.outputFile : undefined,
          wallTimeSeconds,
        });
      };

      const finalizeProcess = (code: number | undefined, errorMessage?: string): void => {
        clearPostExitTimer(task);
        child.stdout?.destroy();
        child.stderr?.destroy();

        if (task.mode === "background") {
          this.finalizeBackgroundTask(task, code, errorMessage);
          return;
        }

        if (settledForeground) return;
        settledForeground = true;
        detachForegroundHooks();

        if (task.status !== "running") {
          reject(new Error("Command aborted"));
          return;
        }

        task.endedAt = Date.now();
        task.exitCode = code;
        task.errorMessage = errorMessage;
        task.status = code === 0 && errorMessage === undefined ? "completed" : "failed";
        task.notified = true;
        this.emitRunningCount();
        this.pruneFinishedTasks();

        const raw = Buffer.concat(task.foregroundChunks).toString("utf8");
        const hadFullOutputFile = task.logStream !== undefined;
        void resolveAfterClose(code, errorMessage, raw, hadFullOutputFile);
      };

      const transitionToBackground = (reason: BackgroundReason): void => {
        if (settledForeground || task.status !== "running") return;
        settledForeground = true;
        detachForegroundHooks();
        task.mode = "background";
        task.backgroundReason = reason;
        this.openLogStream(task);
        task.foregroundChunks = [];
        task.foregroundBytes = 0;
        this.armReminderTimer(task);
        this.emitRunningCount();
        const snapshot = toSnapshot(task);
        resolve({
          kind: "backgrounded",
          task: snapshot,
          reason,
          xml: formatBackgroundedXml(snapshot, reason),
        });
      };

      const armGrace = (): void => {
        clearPostExitTimer(task);
        task.postExitTimer = setTimeout(() => {
          task.postExitTimer = undefined;
          finalizeProcess(resolvedCode);
        }, EXIT_STDIO_GRACE_MS);
        task.postExitTimer.unref();
      };

      task.backgroundWaiter = transitionToBackground;
      if (options.signal !== undefined) {
        options.signal.addEventListener("abort", onAbort, { once: true });
        detachAbort = () => {
          options.signal?.removeEventListener("abort", onAbort);
        };
      }

      task.foregroundTimer = setTimeout(
        () => {
          task.foregroundTimer = undefined;
          transitionToBackground("timeout");
        },
        Math.round(timeoutSeconds * 1000),
      );
      task.foregroundTimer.unref();

      const onChunk = (data: Buffer): void => {
        this.recordChunk(task, data);
        if (task.mode === "foreground") {
          scheduleUpdate();
        }
        if (exited && task.status === "running") {
          armGrace();
        }
      };

      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      child.stdout?.once("end", () => {
        stdoutEnded = true;
        if (exited && stderrEnded) finalizeProcess(resolvedCode);
      });
      child.stderr?.once("end", () => {
        stderrEnded = true;
        if (exited && stdoutEnded) finalizeProcess(resolvedCode);
      });
      child.once("error", (error) => {
        finalizeProcess(undefined, error.message);
      });
      child.once("exit", (code, signal) => {
        exited = true;
        resolvedCode = code ?? (signal !== null ? 128 + (osConstants.signals[signal] ?? 0) : 1);
        if (stdoutEnded && stderrEnded) {
          finalizeProcess(resolvedCode);
        } else {
          armGrace();
        }
      });
      child.once("close", (code, signal) => {
        const finalCode =
          code ??
          (signal !== null ? 128 + (osConstants.signals[signal] ?? 0) : (resolvedCode ?? 1));
        finalizeProcess(finalCode);
      });
    });
  }
}
