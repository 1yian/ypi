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
import { describeRepeat, formatMoment, nextFire, type ScheduleEntry } from "./schedule.ts";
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
  readonly listScheduled: () => readonly ScheduleEntry[];
  readonly isSelected?: () => boolean;
  readonly onOpenTasks?: () => void;
}

const SCHEDULED_GLYPH = "◷";
const MAX_NAME_COLUMN = 28;

function untilNext(entry: ScheduleEntry, now: number): string {
  const wait = nextFire(entry.when, new Date(now)).getTime() - now;
  return `in ${shortDuration(Math.max(0, wait))}`;
}

interface Chip {
  readonly glyph: string;
  readonly name: string;
  readonly time: string;
}

function renderChips(
  chips: readonly Chip[],
  selected: boolean,
  theme: Theme,
  width: number,
): string {
  const share = Math.floor(width / Math.min(3, chips.length)) - 12;
  const nameWidth = Math.max(12, Math.min(40, share));
  let line = "";
  for (const [index, chip] of chips.entries()) {
    const name = theme.fg(selected ? "text" : "muted", fit(chip.name, nameWidth));
    const text = `${chip.glyph} ${name} ${theme.fg("dim", chip.time)}`;
    const next = line.length > 0 ? `${line}   ${text}` : text;
    const left = chips.length - index - 1;
    const room = width - (left > 0 ? 2 + String(left).length : 0);
    if (visibleWidth(next) > room && line.length > 0) {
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
      const now = Date.now();
      const chipList: readonly Chip[] = [
        ...provider
          .listTasks()
          .filter((task) => belongsInTasksBar(task))
          .map((task) => ({
            glyph: theme.fg("accent", spinnerFrame(now)),
            name: taskName(task),
            time: shortDuration(now - task.startedAt),
          })),
        ...provider.listScheduled().map((entry) => ({
          glyph: theme.fg("mdLink", SCHEDULED_GLYPH),
          name: entry.name,
          time: untilNext(entry, now),
        })),
      ];
      if (width <= 0 || chipList.length === 0) return [];
      const selected = provider.isSelected?.() === true;
      const inner = Math.max(1, width - 4);
      const chips = renderChips(chipList, selected, theme, inner);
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
  readonly listScheduled: () => readonly ScheduleEntry[];
  readonly removeScheduled: (name: string) => void;
  readonly stopTask: (id: string) => TaskSnapshot;
  readonly getLiveOutput?: (id: string) => TaskLiveOutput | undefined;
  readonly subscribeOutput?: (listener: (taskId: string) => void) => () => void;
}

type PanelItem =
  | { readonly id: string; readonly task: TaskSnapshot; readonly entry?: undefined }
  | { readonly id: string; readonly task?: undefined; readonly entry: ScheduleEntry };

const canRemove = (item: PanelItem | undefined): boolean =>
  item !== undefined && (item.entry !== undefined || item.task.status === "running");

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
  private readonly listScheduled: () => readonly ScheduleEntry[];
  private readonly removeScheduled: (name: string) => void;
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
    this.listScheduled = options.listScheduled;
    this.removeScheduled = options.removeScheduled;
    this.getLiveOutput = options.getLiveOutput;
    this.tui = tui;
    this.theme = theme;
    this.done = done;

    const initial = this.items();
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

  private items(): readonly PanelItem[] {
    return [
      ...this.listTasks()
        .filter((task) => task.mode === "background")
        .map((task) => ({ id: task.id, task })),
      ...this.listScheduled().map((entry) => ({ id: `schedule:${entry.name}`, entry })),
    ];
  }

  private resolveSelected(items: readonly PanelItem[]): {
    readonly index: number;
    readonly item: PanelItem | undefined;
  } {
    if (items.length === 0) {
      this.selectedId = undefined;
      return { index: -1, item: undefined };
    }
    const found = items.findIndex((item) => item.id === this.selectedId);
    const index = Math.max(found, 0);
    const item = items[index];
    this.selectedId = item?.id;
    return { index, item };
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
    const items = this.items();
    if (items.length === 0) return;
    const { index } = this.resolveSelected(items);
    const next = Math.max(0, Math.min(items.length - 1, index + delta));
    const target = items[next];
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
    this.followTail = this.resolveSelected(this.items()).item?.entry === undefined;
    this.scrollTop = 0;
    this.cachedLog = undefined;
    this.tui.requestRender();
  }

  private handleStopKey(item: PanelItem | undefined): void {
    if (item === undefined || !canRemove(item)) return;
    if (this.confirmStopId === item.id) {
      try {
        this.notice = this.remove(item);
      } catch (error) {
        this.notice = error instanceof Error ? error.message : String(error);
      }
      this.confirmStopId = undefined;
    } else {
      this.confirmStopId = item.id;
      this.notice = undefined;
    }
    this.tui.requestRender();
  }

  private remove(item: PanelItem): string {
    if (item.entry === undefined) {
      this.stopTask(item.task.id);
      return `Stopped task ${item.task.id}.`;
    }
    this.removeScheduled(item.entry.name);
    this.view = "list";
    return `Removed ${item.entry.name}.`;
  }

  private scrollDetail(delta: number): void {
    const maxOffset = Math.max(0, this.lastOutputTotal - this.lastOutputViewport);
    const current = this.followTail ? maxOffset : Math.min(this.scrollTop, maxOffset);
    const next = Math.max(0, Math.min(maxOffset, current + delta));
    this.scrollTop = next;
    this.followTail = next >= maxOffset;
    this.tui.requestRender();
  }

  private handleDetailInput(data: string, item: PanelItem | undefined): void {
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
      this.handleStopKey(item);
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
    items: readonly PanelItem[],
    item: PanelItem | undefined,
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
      this.moveSelection(-items.length);
    } else if (matchesKey(data, "end")) {
      this.moveSelection(items.length);
    } else if ((matchesKey(data, "return") || matchesKey(data, "space")) && item !== undefined) {
      this.openDetail();
    } else if (matchesKey(data, "k") || matchesKey(data, "x")) {
      this.handleStopKey(item);
    }
  }

  public handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.done();
      return;
    }
    const items = this.items();
    const { item } = this.resolveSelected(items);
    if (this.view === "detail") {
      this.handleDetailInput(data, item);
      return;
    }
    this.handleListInput(data, items, item);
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

  private renderRow(item: PanelItem, isSelected: boolean, inner: number, now: number): string {
    const paint = (text: string): string => this.theme.fg(isSelected ? "text" : "muted", text);
    let left: string;
    let right: string;
    if (item.entry === undefined) {
      const { task } = item;
      left = ` ${statusGlyph(task, this.theme)} ${paint(taskName(task))}`;
      right = formatTaskDuration((task.endedAt ?? now) - task.startedAt);
    } else {
      const { entry } = item;
      const about = this.theme.fg("dim", oneLine(entry.message));
      const names = this.listScheduled().map((other) => other.name.length);
      const column = Math.min(MAX_NAME_COLUMN, Math.max(...names));
      const name = paint(pad(entry.name, column));
      left = ` ${this.theme.fg("mdLink", SCHEDULED_GLYPH)} ${name}  ${about}`;
      const at = formatMoment(nextFire(entry.when, new Date(now)), new Date(now));
      right = `${at} · ${untilNext(entry, now)}`;
    }
    const row = spread(left, this.theme.fg("dim", ` ${right} `), inner);
    return isSelected ? this.theme.bg("selectedBg", pad(row, inner)) : row;
  }

  private renderPreview(item: PanelItem, inner: number): string[] {
    const rule = this.theme.fg("border", "─".repeat(inner));
    if (item.entry === undefined) {
      const tail = this.readCachedOutput(item.task);
      const wrapped = wrapOutputLines(tail.lines, false, inner, this.theme);
      if (wrapped.length === 0) return ["", rule, this.theme.fg("dim", "…")];
      return ["", rule, ...wrapped.slice(-LIST_PREVIEW_LINES)];
    }
    const wrapped = wrapOutputLines(item.entry.message.split("\n"), false, inner, this.theme);
    const more = wrapped.length > LIST_PREVIEW_LINES ? [this.theme.fg("dim", "…")] : [];
    return ["", rule, ...wrapped.slice(0, LIST_PREVIEW_LINES), ...more];
  }

  private renderListView(
    items: readonly PanelItem[],
    selectedIndex: number,
    selected: PanelItem | undefined,
    inner: number,
    now: number,
  ): PanelContent {
    const header = this.theme.bold(this.theme.fg("accent", "tasks"));

    if (items.length === 0) {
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
    const maxOffset = Math.max(0, items.length - visibleRows);
    this.listOffset = Math.max(0, Math.min(maxOffset, this.listOffset));

    const slice = items.slice(this.listOffset, this.listOffset + visibleRows);
    this.visibleRowIds = slice.map((item) => item.id);
    this.listRowStartY = 2;

    const rows = slice.map((item, index) =>
      this.renderRow(item, this.listOffset + index === selectedIndex, inner, now),
    );
    const preview = selected !== undefined ? this.renderPreview(selected, inner) : [];
    const badge =
      items.length > visibleRows
        ? this.theme.fg("dim", `${selectedIndex + 1} of ${items.length}`)
        : "";
    const footer = this.renderFooterHint(selected, "list");
    return { header, badge, body: [...rows, ...preview], footer };
  }

  private renderScheduledView(entry: ScheduleEntry, inner: number, now: number): PanelContent {
    const room = Math.max(8, inner - 24);
    const name = this.theme.bold(this.theme.fg("accent", fit(entry.name, room)));
    const title = `${this.theme.fg("mdLink", SCHEDULED_GLYPH)} ${name}${this.theme.fg("dim", " · scheduled")}`;
    const at = formatMoment(nextFire(entry.when, new Date(now)), new Date(now));
    const wrapped = wrapOutputLines(entry.message.split("\n"), false, inner, this.theme);
    const viewport = Math.max(
      MIN_VIEWPORT_LINES,
      Math.min(MAX_VIEWPORT_LINES, this.tui.terminal.rows - 12),
    );
    this.lastOutputViewport = viewport;
    this.lastOutputTotal = wrapped.length;
    const maxOffset = Math.max(0, wrapped.length - viewport);
    const start = Math.max(0, Math.min(maxOffset, this.scrollTop));
    const end = Math.min(wrapped.length, start + viewport);
    const badge =
      maxOffset > 0 ? this.theme.fg("dim", `${start + 1}-${end} of ${wrapped.length}`) : "";
    const meta = [
      fit(this.theme.fg("muted", `next ${at} · ${untilNext(entry, now)}`), inner),
      fit(this.theme.fg("dim", describeRepeat(entry.when)), inner),
      "",
    ];
    return {
      header: title,
      badge,
      body: [...meta, ...wrapped.slice(start, end)],
      footer: this.renderFooterHint({ id: `schedule:${entry.name}`, entry }, "detail"),
    };
  }

  private renderDetailView(task: TaskSnapshot, inner: number, now: number): PanelContent {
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

    const footer = this.renderFooterHint({ id: task.id, task }, "detail");
    return {
      header: title,
      badge,
      body: [...metaLines, ...outputLines],
      footer,
    };
  }

  private renderFooterHint(item: PanelItem | undefined, mode: "list" | "detail"): string {
    const scheduled = item?.entry !== undefined;
    const verb = scheduled ? "remove" : "stop";
    if (this.confirmStopId !== undefined) return this.theme.fg("warning", `k again to ${verb}`);
    if (this.notice !== undefined) return this.theme.fg("muted", this.notice);
    const stop = canRemove(item) ? `k ${verb}  ` : "";
    const open = scheduled ? "details" : "output";
    return mode === "detail" ? `↑↓ scroll  ${stop}← back` : `⏎ ${open}  ${stop}esc`;
  }

  private renderContent(inner: number, now: number): PanelContent {
    const items = this.items();
    const { index, item } = this.resolveSelected(items);
    if (this.view === "detail" && item !== undefined) {
      return item.entry === undefined
        ? this.renderDetailView(item.task, inner, now)
        : this.renderScheduledView(item.entry, inner, now);
    }
    this.view = "list";
    return this.renderListView(items, index, item, inner, now);
  }

  public render(width: number): string[] {
    if (width <= 0) return [];
    const inner = Math.max(1, width - 4);
    const content = this.renderContent(inner, Date.now());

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
