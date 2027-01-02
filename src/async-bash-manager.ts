import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import {
  canOutliveChat,
  childExitCode,
  defaultTaskOutputDir,
  isHeldByRunner,
  killProcessTree,
  prepareTaskDir,
  pruneTaskDir,
  readExitStatus,
  readTaskRecords,
  removeControlFiles,
  startRunner,
  taskFiles,
  writeTaskRecord,
  type ExitStatus,
  type TaskFiles,
  type TaskRecord,
} from "./task-runner.ts";

export const DEFAULT_FOREGROUND_TIMEOUT_S = 30;
export const MAX_FOREGROUND_TIMEOUT_S = 600;
export const DEFAULT_REMIND_AFTER_S = 1800;
export const MAX_REMIND_AFTER_S = 86_400;

const OUTPUT_TAIL_MAX_CHARS = 4000;
const OUTPUT_TAIL_MAX_LINES = 40;
const LIVE_OUTPUT_MAX_BYTES = 64 * 1024;
const FOREGROUND_BUFFER_MAX_BYTES = DEFAULT_MAX_BYTES * 2;
const SCRIPT_OUTPUT_MAX_BYTES = 1024 * 1024;
const EXIT_STDIO_GRACE_MS = 100;
const POLL_MS = 100;
const STREAM_UPDATE_THROTTLE_MS = 100;
const MAX_RETAINED_FINISHED = 50;

export type BackgroundReason = "explicit" | "timeout" | "user_input";
type TaskStatus = "running" | "completed" | "failed" | "stopped" | "lost";

export interface TaskSnapshot {
  readonly id: string;
  readonly title: string | undefined;
  readonly waitsFor: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly outputFile: string;
  readonly status: TaskStatus;
  readonly mode: "foreground" | "background";
  readonly backgroundReason: BackgroundReason | undefined;
  readonly startedAt: number;
  readonly lastOutputAt: number;
  readonly remindedAt: number;
  readonly endedAt: number | undefined;
  readonly remindAfterSeconds: number | null;
  readonly exitCode: number | undefined;
  readonly errorMessage: string | undefined;
  readonly pid: number | undefined;
  readonly kept: boolean;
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

interface ScriptOutput {
  readonly output: string;
  readonly truncated: boolean;
  readonly full_output_path?: string;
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
      readonly scriptOutput: ScriptOutput;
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
  readonly waitsFor?: string;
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
  readonly onFileWritten?: (path: string) => void;
}

interface ManagedTask {
  readonly id: string;
  readonly title: string | undefined;
  waitsFor: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly files: TaskFiles;
  readonly startedAt: number;
  lastOutputAt: number;
  endedAt: number | undefined;
  status: TaskStatus;
  mode: "foreground" | "background";
  backgroundReason: BackgroundReason | undefined;
  remindAfterSeconds: number | null;
  remindedAt: number;
  exitCode: number | undefined;
  errorMessage: string | undefined;
  pid: number | undefined;
  kept: boolean;
  runner: ChildProcess | undefined;
  quietSince: number | undefined;
  foregroundChunks: Buffer[];
  foregroundBytes: number;
  totalBytes: number;
  tailChunks: Buffer[];
  tailBytes: number;
  reminderTimer: ReturnType<typeof setTimeout> | undefined;
  backgroundWaiter: ((reason: BackgroundReason) => void) | undefined;
  onForegroundOutput: (() => void) | undefined;
  onForegroundEnd: (() => void) | undefined;
}

export function taskReportKey(id: string, startedAt: number): string {
  return `${id}:${startedAt}`;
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
    waitsFor: task.waitsFor,
    command: task.command,
    cwd: task.cwd,
    outputFile: task.files.log,
    status: task.status,
    mode: task.mode,
    backgroundReason: task.backgroundReason,
    startedAt: task.startedAt,
    lastOutputAt: task.lastOutputAt,
    remindedAt: task.remindedAt,
    endedAt: task.endedAt,
    remindAfterSeconds: task.remindAfterSeconds,
    exitCode: task.exitCode,
    errorMessage: task.errorMessage,
    pid: task.pid,
    kept: task.kept,
  };
}

function readTailPreview(task: ManagedTask): string {
  return boundTailPreview(Buffer.concat(task.tailChunks).toString("utf8"));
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

function readScriptOutput(path: string): ScriptOutput {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, SCRIPT_OUTPUT_MAX_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const output = sanitizeOutput(buffer.toString("utf8", 0, read));
    return size > buffer.length
      ? { output, truncated: true, full_output_path: path }
      : { output, truncated: false };
  } finally {
    closeSync(fd);
  }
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

function clearReminderTimer(task: ManagedTask): void {
  if (task.reminderTimer === undefined) return;
  clearTimeout(task.reminderTimer);
  task.reminderTimer = undefined;
}

function isAlive(task: ManagedTask): boolean {
  const { runner } = task;
  if (runner === undefined) return isHeldByRunner(task.files);
  return runner.pid !== undefined && childExitCode(runner) === undefined;
}

function liveExitStatus(task: ManagedTask): ExitStatus | undefined {
  const code = task.runner === undefined ? undefined : childExitCode(task.runner);
  return code === undefined ? undefined : { code, at: Date.now() };
}

function newTask(
  fields: Pick<
    ManagedTask,
    "id" | "title" | "waitsFor" | "command" | "cwd" | "files" | "startedAt" | "remindAfterSeconds"
  >,
): ManagedTask {
  return {
    ...fields,
    lastOutputAt: fields.startedAt,
    endedAt: undefined,
    status: "running",
    mode: "foreground",
    backgroundReason: undefined,
    remindedAt: fields.startedAt,
    exitCode: undefined,
    errorMessage: undefined,
    pid: undefined,
    kept: false,
    runner: undefined,
    quietSince: undefined,
    foregroundChunks: [],
    foregroundBytes: 0,
    totalBytes: 0,
    tailChunks: [],
    tailBytes: 0,
    reminderTimer: undefined,
    backgroundWaiter: undefined,
    onForegroundOutput: undefined,
    onForegroundEnd: undefined,
  };
}

function adoptedTask(root: string, record: TaskRecord): ManagedTask {
  return {
    ...newTask({
      id: record.id,
      title: record.title,
      waitsFor: record.waitsFor,
      command: record.command,
      cwd: record.cwd,
      files: taskFiles(root, record.id),
      startedAt: record.startedAt,
      remindAfterSeconds: record.remindAfterSeconds,
    }),
    mode: "background",
    backgroundReason: record.backgroundReason,
    remindedAt: record.remindedAt,
    pid: record.pid,
    kept: true,
  };
}

function writeRecordOf(task: ManagedTask): boolean {
  if (!task.kept || task.pid === undefined || task.backgroundReason === undefined) return false;
  writeTaskRecord(task.files, {
    id: task.id,
    title: task.title,
    waitsFor: task.waitsFor,
    command: task.command,
    cwd: task.cwd,
    pid: task.pid,
    startedAt: task.startedAt,
    remindedAt: task.remindedAt,
    remindAfterSeconds: task.remindAfterSeconds,
    backgroundReason: task.backgroundReason,
  });
  return true;
}

function stopRunning(task: ManagedTask): void {
  task.status = "stopped";
  task.endedAt = Date.now();
  clearReminderTimer(task);
  if (task.pid !== undefined && isAlive(task)) killProcessTree(task.pid);
  removeControlFiles(task.files);
  task.kept = false;
  task.runner?.stdin?.end();
}

export class AsyncBashManager {
  private root: string;
  private insideChat = false;
  private poller: ReturnType<typeof setInterval> | undefined;
  private readonly defaultForegroundTimeoutSeconds: number;
  private readonly defaultRemindAfterSeconds: number;
  private readonly onNotification: ((notification: TaskNotification) => void) | undefined;
  private readonly onTasksChanged: ((runningBackgroundCount: number) => void) | undefined;
  private readonly onTaskOutput: ((taskId: string) => void) | undefined;
  private readonly onFileWritten: ((path: string) => void) | undefined;
  private readonly tasks = new Map<string, ManagedTask>();
  private shuttingDown = false;

  public constructor(options: AsyncBashManagerOptions = {}) {
    this.root = options.outputDir ?? defaultTaskOutputDir();
    this.defaultForegroundTimeoutSeconds =
      options.defaultForegroundTimeoutSeconds ?? DEFAULT_FOREGROUND_TIMEOUT_S;
    this.defaultRemindAfterSeconds = options.defaultRemindAfterSeconds ?? DEFAULT_REMIND_AFTER_S;
    this.onNotification = options.onNotification;
    this.onTasksChanged = options.onTasksChanged;
    this.onTaskOutput = options.onTaskOutput;
    this.onFileWritten = options.onFileWritten;
  }

  private allocateId(): string {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomBytes(3).toString("hex");
      if (!this.tasks.has(candidate) && !existsSync(taskFiles(this.root, candidate).log)) {
        return candidate;
      }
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

  private syncPoller(): void {
    const running = [...this.tasks.values()].some((task) => task.status === "running");
    if (running && !this.shuttingDown) {
      this.poller ??= setInterval(() => {
        for (const task of this.tasks.values()) this.observe(task);
      }, POLL_MS);
      this.poller.unref();
      return;
    }
    clearInterval(this.poller);
    this.poller = undefined;
  }

  private readOutput(task: ManagedTask): boolean {
    let fd: number | undefined;
    try {
      fd = openSync(task.files.log, "r");
      const { size, mtimeMs } = fstatSync(fd);
      if (size === task.totalBytes) return false;
      if (size < task.totalBytes) task.totalBytes = 0;
      const start = Math.max(task.totalBytes, size - FOREGROUND_BUFFER_MAX_BYTES);
      const buffer = Buffer.alloc(size - start);
      const chunk = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start));
      task.totalBytes = size;
      task.lastOutputAt = Math.max(task.startedAt, mtimeMs);
      task.tailBytes = appendRollingBuffer(
        task.tailChunks,
        task.tailBytes,
        chunk,
        LIVE_OUTPUT_MAX_BYTES,
      );
      if (task.mode === "foreground") {
        task.foregroundBytes = appendRollingBuffer(
          task.foregroundChunks,
          task.foregroundBytes,
          chunk,
          FOREGROUND_BUFFER_MAX_BYTES,
        );
        task.onForegroundOutput?.();
      }
      this.onTaskOutput?.(task.id);
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private observe(task: ManagedTask): void {
    if (task.status !== "running" || this.shuttingDown) return;
    const grew = this.readOutput(task);
    const alive = isAlive(task);
    let exit = readExitStatus(task.files);
    if (exit === undefined) {
      if (alive) return;
      exit = readExitStatus(task.files) ?? liveExitStatus(task);
    }
    if (alive) {
      if (grew || task.quietSince === undefined) task.quietSince = Date.now();
      if (Date.now() - task.quietSince < EXIT_STDIO_GRACE_MS) return;
    }
    this.readOutput(task);
    this.finalize(task, exit);
  }

  private finalize(task: ManagedTask, exit: ExitStatus | undefined): void {
    const lost = exit === undefined && task.errorMessage === undefined;
    this.onFileWritten?.(task.files.log);
    task.endedAt = exit?.at ?? (lost ? task.lastOutputAt : Date.now());
    task.exitCode = exit?.code;
    if (lost) {
      task.status = "lost";
      task.errorMessage =
        "The process is gone and left no exit status. It was killed, or the machine restarted.";
    } else {
      task.status = exit?.code === 0 && task.errorMessage === undefined ? "completed" : "failed";
    }
    clearReminderTimer(task);
    if (!task.kept) removeControlFiles(task.files);
    task.runner?.stdin?.end();
    this.emitRunningCount();
    this.pruneFinishedTasks();
    this.syncPoller();
    if (task.mode === "foreground") {
      task.onForegroundEnd?.();
      return;
    }
    const snapshot = toSnapshot(task);
    const outputTail = readTailPreview(task);
    const xml = formatNotificationXml(snapshot, outputTail);
    this.onNotification?.({ kind: "completion", task: snapshot, outputTail, xml });
  }

  private record(task: ManagedTask): void {
    if (writeRecordOf(task)) this.onFileWritten?.(task.files.record);
  }

  private stopNow(task: ManagedTask): void {
    stopRunning(task);
    this.onFileWritten?.(task.files.log);
  }

  private keep(task: ManagedTask): void {
    if (!this.insideChat || !canOutliveChat() || task.pid === undefined) return;
    task.kept = true;
    this.record(task);
    task.runner?.stdin?.write("keep\n");
  }

  private moveToBackground(task: ManagedTask, reason: BackgroundReason): TaskSnapshot {
    task.mode = "background";
    task.backgroundReason = reason;
    task.foregroundChunks = [];
    task.foregroundBytes = 0;
    task.remindedAt = Date.now();
    this.keep(task);
    this.armReminderTimer(task);
    this.emitRunningCount();
    return toSnapshot(task);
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
    const due = task.remindedAt + task.remindAfterSeconds * 1000;
    const wait = Math.round(due - Date.now());
    task.reminderTimer = setTimeout(
      () => {
        task.reminderTimer = undefined;
        this.observe(task);
        if (task.status !== "running" || this.shuttingDown) return;
        const firedAt = Date.now();
        task.remindedAt = firedAt;
        this.record(task);
        const snapshot = toSnapshot(task);
        const outputTail = readTailPreview(task);
        const xml = formatReminderXml(snapshot, outputTail, firedAt);
        this.onNotification?.({ kind: "reminder", task: snapshot, outputTail, xml });
        this.armReminderTimer(task);
      },
      Math.max(0, wait),
    );
    task.reminderTimer.unref();
  }

  private pruneFinishedTasks(): void {
    const finished = [...this.tasks.values()].filter(
      (task) => task.status !== "running" && !task.kept,
    );
    const excess = finished.length - MAX_RETAINED_FINISHED;
    for (const task of finished.slice(0, Math.max(0, excess))) {
      this.tasks.delete(task.id);
    }
  }

  public openChat(chatDir: string, reported: ReadonlySet<string> | undefined): void {
    this.root = join(chatDir, "tasks");
    this.insideChat = true;
    prepareTaskDir(this.root, true);
    if (reported === undefined || !canOutliveChat()) return;
    const adopted: ManagedTask[] = [];
    for (const record of readTaskRecords(this.root)) {
      if (this.tasks.has(record.id)) continue;
      if (reported.has(taskReportKey(record.id, record.startedAt))) {
        removeControlFiles(taskFiles(this.root, record.id));
        continue;
      }
      const task = adoptedTask(this.root, record);
      this.tasks.set(task.id, task);
      adopted.push(task);
    }
    pruneTaskDir(this.root);
    for (const task of adopted) {
      this.observe(task);
      this.armReminderTimer(task);
    }
    this.emitRunningCount();
    this.syncPoller();
  }

  public hasUnreported(): boolean {
    return [...this.tasks.values()].some((task) => task.kept && task.status !== "running");
  }

  public acknowledge(reported: ReadonlySet<string>): void {
    for (const task of this.tasks.values()) {
      if (!task.kept || task.status === "running") continue;
      if (!reported.has(taskReportKey(task.id, task.startedAt))) continue;
      removeControlFiles(task.files);
      task.kept = false;
    }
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

  public hasForegroundTasks(): boolean {
    return [...this.tasks.values()].some(
      (task) => task.status === "running" && task.mode === "foreground",
    );
  }

  public backgroundForegroundTasks(reason: BackgroundReason): void {
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.mode === "foreground") {
        task.backgroundWaiter?.(reason);
      }
    }
  }

  private requireTask(id: string): ManagedTask {
    const task = this.tasks.get(id);
    if (task === undefined) throw new Error(`Unknown task ID: ${id}`);
    this.observe(task);
    return task;
  }

  public stopTask(id: string): TaskSnapshot {
    const task = this.requireTask(id);
    if (task.status !== "running") return toSnapshot(task);
    this.stopNow(task);
    this.emitRunningCount();
    this.pruneFinishedTasks();
    this.syncPoller();
    return toSnapshot(task);
  }

  public updateReminder(id: string, remindAfter: number | null, waitsFor?: string): TaskSnapshot {
    const task = this.requireTask(id);
    if (task.status !== "running") {
      throw new Error(`Task ${id} is not running (status: ${task.status})`);
    }
    task.remindAfterSeconds = validateRemindAfterSeconds(
      remindAfter,
      this.defaultRemindAfterSeconds,
    );
    task.remindedAt = Date.now();
    task.waitsFor = waitsFor ?? task.waitsFor;
    this.record(task);
    this.armReminderTimer(task);
    return toSnapshot(task);
  }

  public shutdown(): void {
    this.shuttingDown = true;
    for (const task of this.tasks.values()) {
      clearReminderTimer(task);
      if (task.status !== "running") continue;
      if (task.kept) {
        task.runner?.stdin?.end();
        task.runner?.unref();
      } else {
        this.stopNow(task);
        task.onForegroundEnd?.();
      }
    }
    this.syncPoller();
    this.emitRunningCount();
  }

  public run(options: RunBashOptions): Promise<BashExecutionResult> {
    if (options.signal?.aborted === true) {
      return Promise.reject(new Error("Command aborted"));
    }
    let foregroundTimeoutSeconds: number;
    let task: ManagedTask;
    try {
      ensureDirectoryExists(options.cwd);
      foregroundTimeoutSeconds = resolveForegroundTimeoutSeconds(
        options.timeout,
        this.defaultForegroundTimeoutSeconds,
      );
      const remindAfterSeconds = validateRemindAfterSeconds(
        options.remindAfter,
        this.defaultRemindAfterSeconds,
      );
      prepareTaskDir(this.root, this.insideChat);
      const id = this.allocateId();
      task = newTask({
        id,
        title: options.title,
        waitsFor: options.waitsFor,
        command: options.command,
        cwd: options.cwd,
        files: taskFiles(this.root, id),
        startedAt: Date.now(),
        remindAfterSeconds,
      });
      task.runner = startRunner({
        files: task.files,
        command: options.command,
        cwd: options.cwd,
        env: options.env,
        shellPath: options.shellPath,
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    this.tasks.set(task.id, task);
    task.pid = task.runner.pid;
    task.runner.once("exit", () => {
      this.observe(task);
    });
    task.runner.once("error", (error) => {
      task.errorMessage = error.message;
      this.observe(task);
    });
    this.syncPoller();

    if (options.runInBackground === true) {
      const snapshot = this.moveToBackground(task, "explicit");
      return Promise.resolve({
        kind: "backgrounded",
        task: snapshot,
        reason: "explicit",
        xml: formatBackgroundedXml(snapshot, "explicit"),
      });
    }

    this.emitRunningCount();
    return this.runForeground(task, foregroundTimeoutSeconds, options);
  }

  public getTaskLiveOutput(
    id: string,
  ): { readonly text: string; readonly truncated: boolean } | undefined {
    const task = this.tasks.get(id);
    if (task === undefined) return undefined;
    return {
      text: Buffer.concat(task.tailChunks).toString("utf8"),
      truncated: task.totalBytes > task.tailBytes,
    };
  }

  private runForeground(
    task: ManagedTask,
    timeoutSeconds: number,
    options: RunBashOptions,
  ): Promise<BashExecutionResult> {
    const startedPerf = performance.now();
    return new Promise<BashExecutionResult>((resolve, reject) => {
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let lastUpdateAt = 0;
      const foregroundTimer = setTimeout(
        () => {
          task.backgroundWaiter?.("timeout");
        },
        Math.round(timeoutSeconds * 1000),
      );
      foregroundTimer.unref();

      const collected = (): string => Buffer.concat(task.foregroundChunks).toString("utf8");

      const emitUpdate = (): void => {
        updateTimer = undefined;
        lastUpdateAt = Date.now();
        const hasFullOutput = task.totalBytes > DEFAULT_MAX_BYTES;
        const formatted = formatCompletedOutput(
          collected(),
          hasFullOutput ? task.files.log : undefined,
        );
        options.onUpdate?.({
          text: formatted.text,
          truncation: formatted.truncation,
          fullOutputPath:
            formatted.truncation !== undefined && hasFullOutput ? task.files.log : undefined,
        });
      };

      const scheduleUpdate = (): void => {
        if (options.onUpdate === undefined || updateTimer !== undefined) return;
        const delay = STREAM_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          emitUpdate();
          return;
        }
        updateTimer = setTimeout(emitUpdate, delay);
        updateTimer.unref();
      };

      const stopOnAbort = (): void => {
        this.readOutput(task);
        this.stopNow(task);
        this.emitRunningCount();
        this.pruneFinishedTasks();
        this.syncPoller();
        task.onForegroundEnd?.();
      };

      const detach = (): void => {
        clearTimeout(foregroundTimer);
        clearTimeout(updateTimer);
        task.backgroundWaiter = undefined;
        task.onForegroundOutput = undefined;
        task.onForegroundEnd = undefined;
        options.signal?.removeEventListener("abort", stopOnAbort);
      };

      const aborted = (): Error => {
        const partial = sanitizeOutput(collected()).trimEnd();
        return new Error(partial.length > 0 ? `${partial}\n\nCommand aborted` : "Command aborted");
      };

      const complete = (): void => {
        detach();
        if (task.status === "stopped") {
          reject(aborted());
          return;
        }
        const raw = collected();
        if (task.errorMessage !== undefined) {
          reject(new Error(task.errorMessage));
          return;
        }
        const exitCode = task.exitCode ?? 1;
        const full = formatCompletedOutput(raw, task.files.log);
        const keepLog = full.truncation !== undefined || task.totalBytes > DEFAULT_MAX_BYTES;
        const scriptOutput = readScriptOutput(task.files.log);
        if (!keepLog) rmSync(task.files.log, { force: true });
        resolve({
          kind: "completed",
          text: exitCode === 0 ? full.text : `${full.text}\n\nCommand exited with code ${exitCode}`,
          exitCode,
          isError: exitCode !== 0,
          truncation: full.truncation,
          fullOutputPath: full.truncation === undefined ? undefined : task.files.log,
          wallTimeSeconds: Math.round((performance.now() - startedPerf) / 100) / 10,
          scriptOutput,
        });
      };

      task.onForegroundOutput = scheduleUpdate;
      task.onForegroundEnd = complete;
      task.backgroundWaiter = (reason) => {
        detach();
        const snapshot = this.moveToBackground(task, reason);
        resolve({
          kind: "backgrounded",
          task: snapshot,
          reason,
          xml: formatBackgroundedXml(snapshot, reason),
        });
      };
      options.signal?.addEventListener("abort", stopOnAbort, { once: true });
    });
  }
}
