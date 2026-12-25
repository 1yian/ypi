import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  stripTerminalSequences,
  Text,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { BackgroundReason, TaskSnapshot } from "./async-bash-manager.ts";
import {
  describeCommand,
  fit,
  oneLine,
  pad,
  renderPanel,
  shortDuration,
  spinnerFrame,
  spread,
  type Theme,
} from "./visuals.ts";

export const TASKS_OPEN_EVENT = "ypi:tasks-open";
export const TASKS_BACKGROUND_FOREGROUND_EVENT = "ypi:tasks-background-foreground";
export const TASKS_STATE_EVENT = "ypi:tasks-state";
export const TASKS_BAR_SELECT_EVENT = "ypi:tasks-bar-select";
export const TASKS_WIDGET_KEY = "ypi-tasks";

const LOG_TAIL_MAX_BYTES = 64 * 1024;
const WIDGET_TICK_MS = 1000;
const PANEL_TICK_MS = 1000;
const OUTPUT_RENDER_THROTTLE_MS = 50;
const MAX_LIST_VISIBLE = 6;
const LIST_PREVIEW_LINES = 5;
const MIN_VIEWPORT_LINES = 6;
const MAX_VIEWPORT_LINES = 18;

export interface TasksStateEvent {
  readonly runningBackground: number;
  readonly shownInBar: number;
  readonly runningForeground: number;
  readonly total: number;
}

export interface TasksBarSelectEvent {
  readonly selected: boolean;
}

interface TaskLiveOutput {
  readonly text: string;
  readonly truncated: boolean;
}

export interface BackgroundedTaskDetails {
  readonly id: string;
  readonly reason: BackgroundReason;
  readonly outputFile: string;
  readonly remindAfterSeconds: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBackgroundReason(value: unknown): value is BackgroundReason {
  return value === "explicit" || value === "timeout" || value === "user_input";
}

export function belongsInTasksBar(task: TaskSnapshot): boolean {
  return task.status === "running" && task.backgroundReason === "explicit";
}

export function parseTasksStateEvent(data: unknown): TasksStateEvent | undefined {
  if (!isRecord(data)) return undefined;
  const runningBackground = data["runningBackground"];
  const shownInBar = data["shownInBar"];
  const runningForeground = data["runningForeground"];
  const total = data["total"];
  if (
    typeof runningBackground !== "number" ||
    typeof shownInBar !== "number" ||
    typeof runningForeground !== "number" ||
    typeof total !== "number"
  ) {
    return undefined;
  }
  return { runningBackground, shownInBar, runningForeground, total };
}

export function parseTasksBarSelectEvent(data: unknown): TasksBarSelectEvent | undefined {
  if (!isRecord(data)) return undefined;
  const selected = data["selected"];
  if (typeof selected !== "boolean") return undefined;
  return { selected };
}

export function parseBackgroundedTaskDetails(
  details: unknown,
): BackgroundedTaskDetails | undefined {
  if (!isRecord(details)) return undefined;
  const raw = details["backgroundedTask"];
  if (!isRecord(raw)) return undefined;
  const id = raw["id"];
  const reason = raw["reason"];
  const outputFile = raw["outputFile"];
  const remindAfterSeconds = raw["remindAfterSeconds"];
  if (
    typeof id !== "string" ||
    !isBackgroundReason(reason) ||
    typeof outputFile !== "string" ||
    (remindAfterSeconds !== null && typeof remindAfterSeconds !== "number")
  ) {
    return undefined;
  }
  return { id, reason, outputFile, remindAfterSeconds };
}

function formatBackgroundReason(reason: BackgroundReason): string {
  if (reason === "timeout") return "backgrounded on timeout";
  if (reason === "user_input") return "backgrounded on input";
  return "backgrounded";
}

export function formatTaskDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h${minutes < 10 ? "0" : ""}${minutes}m`;
  }
  return `${minutes}m${seconds < 10 ? "0" : ""}${seconds}s`;
}

function splitOutputLines(
  rawText: string,
  truncated: boolean,
): { readonly lines: readonly string[]; readonly truncated: boolean } {
  if (rawText.length === 0) return { lines: [], truncated: false };
  let text = rawText;
  if (truncated) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline !== -1) {
      text = text.slice(firstNewline + 1);
    }
  }
  const rawLines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  if (rawLines.at(-1) === "") rawLines.pop();
  return {
    lines: rawLines.map((line) => stripTerminalSequences(line)),
    truncated,
  };
}

function readLogTail(filePath: string): {
  readonly lines: readonly string[];
  readonly truncated: boolean;
} {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return { lines: [], truncated: false };
    const start = Math.max(0, size - LOG_TAIL_MAX_BYTES);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buffer, offset, length - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    return splitOutputLines(text, start > 0);
  } catch {
    return { lines: [], truncated: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
}

function readTaskOutput(
  task: TaskSnapshot,
  getLiveOutput: ((id: string) => TaskLiveOutput | undefined) | undefined,
): { readonly lines: readonly string[]; readonly truncated: boolean } {
  if (getLiveOutput !== undefined) {
    const live = getLiveOutput(task.id);
    if (live !== undefined && (live.text.length > 0 || task.status === "running")) {
      return splitOutputLines(live.text, live.truncated);
    }
  }
  return readLogTail(task.outputFile);
}

export function renderBackgroundedResult(
  details: BackgroundedTaskDetails,
  expanded: boolean,
  theme: Theme,
): Component {
  const reasonLabel = formatBackgroundReason(details.reason);
  if (!expanded) {
    const line = `${theme.fg("mdLink", "↳")} ${theme.fg("dim", `${reasonLabel} (${details.id})`)}`;
    return new Text(line, 0, 0);
  }
  const remindLabel =
    details.remindAfterSeconds === null ? "off" : `every ${details.remindAfterSeconds}s`;
  const lines = [
    `${theme.fg("mdLink", "↳")} ${theme.fg("muted", reasonLabel)} ${theme.fg("dim", `· task ${details.id}`)}`,
    theme.fg("dim", `  output: ${details.outputFile}`),
    theme.fg("dim", `  reminders: ${remindLabel}`),
  ];
  return new Text(lines.join("\n"), 0, 0);
}

export function taskName(task: TaskSnapshot): string {
  return task.title ?? describeCommand(task.command);
}

export interface WidgetStateProvider {
  readonly listTasks: () => readonly TaskSnapshot[];
  readonly isSelected?: () => boolean;
  readonly onOpenTasks?: () => void;
}

function renderTaskChips(
  tasks: readonly TaskSnapshot[],
  selected: boolean,
  theme: Theme,
  width: number,
): string {
  const now = Date.now();
  const share = Math.floor(width / Math.min(3, tasks.length)) - 12;
  const nameWidth = Math.max(12, Math.min(40, share));
  let line = "";
  for (const [index, task] of tasks.entries()) {
    const name = theme.fg(selected ? "text" : "muted", fit(taskName(task), nameWidth));
    const runtime = theme.fg("dim", shortDuration(now - task.startedAt));
    const chip = `${theme.fg("accent", spinnerFrame(now))} ${name} ${runtime}`;
    const next = line.length > 0 ? `${line}   ${chip}` : chip;
    const left = tasks.length - index - 1;
    if (visibleWidth(next) > width - (left > 0 ? 5 : 0)) {
      return `${line} ${theme.fg("dim", `+${left + 1}`)}`;
    }
    line = next;
  }
  return line;
}

export function createTasksStatusWidget(
  provider: WidgetStateProvider,
  tui: TUI,
  theme: Theme,
): Component & { readonly dispose: () => void } {
  const timer = setInterval(() => {
    tui.requestRender();
  }, WIDGET_TICK_MS);
  timer.unref();

  return {
    invalidate: () => undefined,
    dispose() {
      clearInterval(timer);
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.button !== "left") return undefined;
      if (event.type === "press") return { handled: true, render: false };
      if (event.type !== "click") return undefined;
      provider.onOpenTasks?.();
      return { handled: true };
    },
    render(width: number): string[] {
      const running = provider.listTasks().filter((task) => belongsInTasksBar(task));
      if (width <= 0 || running.length === 0) return [];
      const selected = provider.isSelected?.() === true;
      const inner = Math.max(1, width - 4);
      const chips = renderTaskChips(running, selected, theme, inner);
      if (!selected) return [`  ${chips}`];
      return [` ${theme.bg("selectedBg", ` ${spread(chips, theme.fg("dim", "⏎"), inner)} `)}`];
    },
  };
}

function statusGlyph(task: TaskSnapshot, theme: Theme): string {
  if (task.status === "running") return theme.fg("accent", "●");
  if (task.status === "completed") return theme.fg("success", "✓");
  if (task.status === "failed" || task.status === "lost") return theme.fg("error", "✗");
  return theme.fg("muted", "■");
}

function statusText(task: TaskSnapshot): string {
  if (task.status === "running") return "running";
  if (task.status === "stopped") return "stopped";
  if (task.exitCode !== undefined) return `exit ${task.exitCode}`;
  return task.status;
}

function wrapOutputLines(
  lines: readonly string[],
  truncated: boolean,
  inner: number,
  theme: Theme,
): string[] {
  const wrapped: string[] = [];
  if (truncated) {
    wrapped.push(theme.fg("dim", "… earlier output omitted (open output file for full log)"));
  }
  const wrapWidth = Math.max(1, inner);
  for (const line of lines) {
    const chunks = wrapTextWithAnsi(line, wrapWidth);
    if (chunks.length === 0) {
      wrapped.push("");
    } else {
      for (const chunk of chunks) {
        wrapped.push(theme.fg("toolOutput", chunk));
      }
    }
  }
  return wrapped;
}

export interface TasksPanelOptions {
  readonly listTasks: () => readonly TaskSnapshot[];
  readonly stopTask: (id: string) => TaskSnapshot;
  readonly getLiveOutput?: (id: string) => TaskLiveOutput | undefined;
  readonly subscribeOutput?: (listener: (taskId: string) => void) => () => void;
}

interface PanelContent {
  readonly header: string;
  readonly badge?: string;
  readonly body: readonly string[];
  readonly footer: string;
}

class TasksPanel implements Component {
  public readonly capturesViewportInput = true;

  private readonly listTasks: () => readonly TaskSnapshot[];
  private readonly stopTask: (id: string) => TaskSnapshot;
  private readonly getLiveOutput: ((id: string) => TaskLiveOutput | undefined) | undefined;
  private readonly unsubscribeOutput: (() => void) | undefined;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly done: () => void;
  private readonly timer: ReturnType<typeof setInterval>;

  private outputRenderTimer: ReturnType<typeof setTimeout> | undefined;
  private lastOutputRenderAt = 0;

  private view: "list" | "detail" = "list";
  private selectedId: string | undefined;
  private listOffset = 0;
  private visibleRowIds: string[] = [];
  private listRowStartY = 2;
  private confirmStopId: string | undefined;
  private notice: string | undefined;
  private scrollTop = 0;
  private followTail = true;
  private lastOutputTotal = 0;
  private lastOutputViewport = MIN_VIEWPORT_LINES;
  private cachedLog:
    | { readonly taskId: string; readonly lines: readonly string[]; readonly truncated: boolean }
    | undefined;

  public constructor(options: TasksPanelOptions, tui: TUI, theme: Theme, done: () => void) {
    this.listTasks = options.listTasks;
    this.stopTask = options.stopTask;
    this.getLiveOutput = options.getLiveOutput;
    this.tui = tui;
    this.theme = theme;
    this.done = done;

    const initial = this.tasks();
    this.selectedId = initial[0]?.id;

    this.unsubscribeOutput = options.subscribeOutput?.((taskId) => {
      this.handleTaskOutput(taskId);
    });

    this.timer = setInterval(() => {
      this.cachedLog = undefined;
      this.tui.requestRender();
    }, PANEL_TICK_MS);
    this.timer.unref();
  }

  public dispose(): void {
    clearInterval(this.timer);
    if (this.outputRenderTimer !== undefined) {
      clearTimeout(this.outputRenderTimer);
      this.outputRenderTimer = undefined;
    }
    this.unsubscribeOutput?.();
  }

  public invalidate(): void {
    this.cachedLog = undefined;
  }

  private handleTaskOutput(taskId: string): void {
    if (this.selectedId !== undefined && taskId !== this.selectedId) return;
    this.cachedLog = undefined;
    const now = Date.now();
    const elapsed = now - this.lastOutputRenderAt;
    if (elapsed >= OUTPUT_RENDER_THROTTLE_MS) {
      this.lastOutputRenderAt = now;
      if (this.outputRenderTimer !== undefined) {
        clearTimeout(this.outputRenderTimer);
        this.outputRenderTimer = undefined;
      }
      this.tui.requestRender();
      return;
    }
    if (this.outputRenderTimer === undefined) {
      this.outputRenderTimer = setTimeout(() => {
        this.outputRenderTimer = undefined;
        this.lastOutputRenderAt = Date.now();
        this.cachedLog = undefined;
        this.tui.requestRender();
      }, OUTPUT_RENDER_THROTTLE_MS - elapsed);
      this.outputRenderTimer.unref();
    }
  }

  private tasks(): readonly TaskSnapshot[] {
    return this.listTasks().filter((t) => t.mode === "background");
  }

  private resolveSelected(tasks: readonly TaskSnapshot[]): {
    readonly index: number;
    readonly task: TaskSnapshot | undefined;
  } {
    if (tasks.length === 0) {
      this.selectedId = undefined;
      return { index: -1, task: undefined };
    }
    const found =
      this.selectedId !== undefined ? tasks.findIndex((t) => t.id === this.selectedId) : -1;
    const index = Math.max(found, 0);
    const task = tasks[index];
    this.selectedId = task?.id;
    return { index, task };
  }

  private readCachedOutput(task: TaskSnapshot): {
    readonly lines: readonly string[];
    readonly truncated: boolean;
  } {
    if (this.cachedLog?.taskId === task.id) {
      return this.cachedLog;
    }
    const read = readTaskOutput(task, this.getLiveOutput);
    this.cachedLog = { taskId: task.id, ...read };
    return this.cachedLog;
  }

  private moveSelection(delta: number): void {
    const tasks = this.tasks();
    if (tasks.length === 0) return;
    const { index } = this.resolveSelected(tasks);
    const next = Math.max(0, Math.min(tasks.length - 1, index + delta));
    const target = tasks[next];
    if (target !== undefined) {
      this.selectedId = target.id;
      this.confirmStopId = undefined;
      this.notice = undefined;
      this.cachedLog = undefined;
    }
    this.tui.requestRender();
  }

  private openDetail(): void {
    this.view = "detail";
    this.confirmStopId = undefined;
    this.notice = undefined;
    this.followTail = true;
    this.scrollTop = 0;
    this.cachedLog = undefined;
    this.tui.requestRender();
  }

  private handleStopKey(task: TaskSnapshot | undefined): void {
    if (task === undefined || task.status !== "running") return;
    if (this.confirmStopId === task.id) {
      try {
        this.stopTask(task.id);
        this.notice = `Stopped task ${task.id}.`;
      } catch (error) {
        this.notice = error instanceof Error ? error.message : String(error);
      }
      this.confirmStopId = undefined;
    } else {
      this.confirmStopId = task.id;
      this.notice = undefined;
    }
    this.tui.requestRender();
  }

  private scrollDetail(delta: number): void {
    const maxOffset = Math.max(0, this.lastOutputTotal - this.lastOutputViewport);
    const current = this.followTail ? maxOffset : Math.min(this.scrollTop, maxOffset);
    const next = Math.max(0, Math.min(maxOffset, current + delta));
    this.scrollTop = next;
    this.followTail = next >= maxOffset;
    this.tui.requestRender();
  }

  private handleDetailInput(data: string, task: TaskSnapshot | undefined): void {
    if (matchesKey(data, "escape")) {
      if (this.confirmStopId !== undefined) {
        this.confirmStopId = undefined;
      } else {
        this.view = "list";
        this.notice = undefined;
      }
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "left") || matchesKey(data, "backspace")) {
      this.confirmStopId = undefined;
      this.notice = undefined;
      this.view = "list";
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "q")) {
      this.done();
      return;
    }
    if (matchesKey(data, "k") || matchesKey(data, "x")) {
      this.handleStopKey(task);
      return;
    }
    if (matchesKey(data, "up")) {
      this.scrollDetail(-1);
    } else if (matchesKey(data, "down")) {
      this.scrollDetail(1);
    } else if (matchesKey(data, "pageUp")) {
      this.scrollDetail(-Math.max(1, this.lastOutputViewport - 1));
    } else if (matchesKey(data, "pageDown")) {
      this.scrollDetail(Math.max(1, this.lastOutputViewport - 1));
    } else if (matchesKey(data, "home")) {
      this.followTail = false;
      this.scrollTop = 0;
      this.tui.requestRender();
    } else if (matchesKey(data, "end")) {
      this.followTail = true;
      this.tui.requestRender();
    }
  }

  private handleListInput(
    data: string,
    tasks: readonly TaskSnapshot[],
    task: TaskSnapshot | undefined,
  ): void {
    if (matchesKey(data, "escape")) {
      if (this.confirmStopId !== undefined) {
        this.confirmStopId = undefined;
        this.tui.requestRender();
        return;
      }
      this.done();
      return;
    }
    if (matchesKey(data, "q")) {
      this.done();
      return;
    }
    if (matchesKey(data, "up")) {
      this.moveSelection(-1);
    } else if (matchesKey(data, "down")) {
      this.moveSelection(1);
    } else if (matchesKey(data, "pageUp")) {
      this.moveSelection(-MAX_LIST_VISIBLE);
    } else if (matchesKey(data, "pageDown")) {
      this.moveSelection(MAX_LIST_VISIBLE);
    } else if (matchesKey(data, "home")) {
      this.moveSelection(-tasks.length);
    } else if (matchesKey(data, "end")) {
      this.moveSelection(tasks.length);
    } else if ((matchesKey(data, "return") || matchesKey(data, "space")) && task !== undefined) {
      this.openDetail();
    } else if (matchesKey(data, "k") || matchesKey(data, "x")) {
      this.handleStopKey(task);
    }
  }

  public handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.done();
      return;
    }
    const tasks = this.tasks();
    const { task } = this.resolveSelected(tasks);
    if (this.view === "detail") {
      this.handleDetailInput(data, task);
      return;
    }
    this.handleListInput(data, tasks, task);
  }

  public handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      if (delta === 0) return { handled: true, render: false };
      if (this.view === "detail") {
        this.scrollDetail(delta);
        return { handled: true };
      }
      this.moveSelection(delta > 0 ? 1 : -1);
      return { handled: true };
    }
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click" || this.view !== "list") return undefined;
    const rowIdx = event.y - this.listRowStartY;
    const clickedId = this.visibleRowIds[rowIdx];
    if (clickedId === undefined) return { handled: true, render: false };
    const openNow = clickedId === this.selectedId || (event.clickCount ?? 1) >= 2;
    this.selectedId = clickedId;
    if (openNow) {
      this.openDetail();
    } else {
      this.confirmStopId = undefined;
      this.notice = undefined;
      this.cachedLog = undefined;
      this.tui.requestRender();
    }
    return { handled: true };
  }

  private renderLivePreview(task: TaskSnapshot, inner: number): string[] {
    const tail = this.readCachedOutput(task);
    const wrapped = wrapOutputLines(tail.lines, false, inner, this.theme);
    const rule = this.theme.fg("border", "─".repeat(inner));
    if (wrapped.length === 0) return ["", rule, this.theme.fg("dim", "…")];
    return ["", rule, ...wrapped.slice(-LIST_PREVIEW_LINES)];
  }

  private renderListView(
    tasks: readonly TaskSnapshot[],
    selectedIndex: number,
    selected: TaskSnapshot | undefined,
    inner: number,
    now: number,
  ): PanelContent {
    const header = this.theme.bold(this.theme.fg("accent", "tasks"));

    if (tasks.length === 0) {
      this.visibleRowIds = [];
      return {
        header,
        body: [this.theme.fg("dim", "none")],
        footer: "esc",
      };
    }

    const visibleRows = Math.min(
      MAX_LIST_VISIBLE,
      Math.max(3, Math.floor(this.tui.terminal.rows * 0.25)),
    );
    if (selectedIndex < this.listOffset) {
      this.listOffset = selectedIndex;
    } else if (selectedIndex >= this.listOffset + visibleRows) {
      this.listOffset = selectedIndex - visibleRows + 1;
    }
    const maxOffset = Math.max(0, tasks.length - visibleRows);
    this.listOffset = Math.max(0, Math.min(maxOffset, this.listOffset));

    const slice = tasks.slice(this.listOffset, this.listOffset + visibleRows);
    this.visibleRowIds = slice.map((t) => t.id);
    this.listRowStartY = 2;

    const rows = slice.map((task, idx) => {
      const isSelected = this.listOffset + idx === selectedIndex;
      const glyph = statusGlyph(task, this.theme);
      const runtime = formatTaskDuration((task.endedAt ?? now) - task.startedAt);
      const right = this.theme.fg("dim", `${runtime} `);
      const name = this.theme.fg(isSelected ? "text" : "muted", taskName(task));
      const left = ` ${glyph} ${name}`;
      const row = spread(left, right, inner);
      return isSelected ? this.theme.bg("selectedBg", pad(row, inner)) : row;
    });

    const preview = selected !== undefined ? this.renderLivePreview(selected, inner) : [];
    const footer = this.renderFooterHint(selected, "list");
    return { header, body: [...rows, ...preview], footer };
  }

  private renderDetailView(
    task: TaskSnapshot | undefined,
    inner: number,
    now: number,
  ): PanelContent {
    if (task === undefined) {
      this.view = "list";
      return this.renderListView([], -1, undefined, inner, now);
    }

    const runtime = formatTaskDuration((task.endedAt ?? now) - task.startedAt);
    const state = ` · ${statusText(task)} · ${runtime}`;
    const name = this.theme.fg(
      "accent",
      fit(taskName(task), Math.max(8, inner - state.length - 24)),
    );
    const title = `${statusGlyph(task, this.theme)} ${this.theme.bold(name)}${this.theme.fg("dim", state)}`;

    const tail = this.readCachedOutput(task);
    const wrapped = wrapOutputLines(tail.lines, tail.truncated, inner, this.theme);

    const viewport = Math.max(
      MIN_VIEWPORT_LINES,
      Math.min(MAX_VIEWPORT_LINES, this.tui.terminal.rows - 12),
    );
    this.lastOutputViewport = viewport;
    this.lastOutputTotal = wrapped.length;

    const maxOffset = Math.max(0, wrapped.length - viewport);
    const start = this.followTail ? maxOffset : Math.max(0, Math.min(maxOffset, this.scrollTop));
    this.scrollTop = start;
    const end = Math.min(wrapped.length, start + viewport);
    const badge = this.followTail
      ? ""
      : this.theme.fg("dim", `${start + 1}-${end} of ${wrapped.length}`);
    const remindPart =
      task.status === "running"
        ? task.remindAfterSeconds === null
          ? " · remind off"
          : ` · remind ${task.remindAfterSeconds}s`
        : "";
    const metaLines = [
      fit(this.theme.fg("muted", `$ ${oneLine(task.command)}`), inner),
      fit(this.theme.fg("dim", `${task.outputFile}${remindPart}`), inner),
      "",
    ];
    const outputLines =
      wrapped.length === 0 ? [this.theme.fg("dim", "…")] : wrapped.slice(start, end);

    const footer = this.renderFooterHint(task, "detail");
    return {
      header: title,
      badge,
      body: [...metaLines, ...outputLines],
      footer,
    };
  }

  private renderFooterHint(task: TaskSnapshot | undefined, mode: "list" | "detail"): string {
    if (this.confirmStopId !== undefined) return this.theme.fg("warning", "k again to stop");
    if (this.notice !== undefined) return this.theme.fg("muted", this.notice);
    const stop = task?.status === "running" ? "k stop  " : "";
    return mode === "detail" ? `↑↓ scroll  ${stop}← back` : `⏎ output  ${stop}esc`;
  }

  public render(width: number): string[] {
    if (width <= 0) return [];
    const inner = Math.max(1, width - 4);
    const now = Date.now();
    const tasks = this.tasks();
    const { index, task } = this.resolveSelected(tasks);
    const content =
      this.view === "detail"
        ? this.renderDetailView(task, inner, now)
        : this.renderListView(tasks, index, task, inner, now);

    return renderPanel(
      this.theme,
      {
        title: content.header,
        badge: content.badge ?? "",
        body: ["", ...content.body, ""],
        keys: content.footer,
      },
      width,
    );
  }
}

export async function showTasksPanel(
  ctx: ExtensionContext,
  options: TasksPanelOptions,
): Promise<void> {
  await ctx.ui.custom<undefined>(
    (tui, theme, _keys, done) =>
      new TasksPanel(options, tui, theme, () => {
        done(undefined);
      }),
  );
}
