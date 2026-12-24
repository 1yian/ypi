import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { autoMemoryProfileDir } from "./auto-memory.ts";
import { loadOptChatConfig } from "./config.ts";
import {
  formatLocalDate,
  msUntilNextDream,
  readActiveDreamLock,
  readDreamRuns,
  type DreamRunRecord,
} from "./dream-store.ts";
import { SplitView, type HubTab, type ListRow } from "./hub-view.ts";
import {
  clock,
  pad,
  shortDuration,
  shortModel,
  spinnerFrame,
  spread,
  type Theme,
} from "./visuals.ts";

const MAX_NIGHTS = 14;
const DAY_MS = 86_400_000;
const REFRESH_MS = 1000;

export interface DreamsTabOptions {
  readonly startDream: () => void;
}

interface DreamChange {
  readonly mark: "+" | "~" | "−" | "!";
  readonly file: string;
}

function changesOf(run: DreamRunRecord): readonly DreamChange[] {
  const { merge } = run;
  if (merge === undefined) return [];
  const mark = (files: readonly string[], sign: DreamChange["mark"]): DreamChange[] =>
    files.map((file) => ({ mark: sign, file }));
  const rules: DreamChange[] =
    merge.agentsMdStatus === "unchanged"
      ? []
      : [{ mark: merge.agentsMdStatus === "deferred" ? "!" : "~", file: "AGENTS.md" }];
  return [
    ...rules,
    ...mark(merge.added, "+"),
    ...mark([...new Set([...merge.updated, ...merge.merged])], "~"),
    ...mark(merge.deleted, "−"),
    ...mark(merge.deferred, "!"),
  ];
}

function paintMark(theme: Theme, mark: DreamChange["mark"], text: string): string {
  if (mark === "+") return theme.fg("success", text);
  if (mark === "~") return theme.fg("warning", text);
  return theme.fg("error", text);
}

function runGlyph(theme: Theme, run: DreamRunRecord): string {
  if (run.status === "ok") return theme.fg("success", "✓");
  if (run.status === "skipped") return theme.fg("dim", "–");
  return theme.fg("error", "✗");
}

function nightStrip(theme: Theme, runs: readonly DreamRunRecord[], nights: number): string {
  const byDate = new Map<string, DreamRunRecord>();
  for (const run of runs.toReversed()) byDate.set(formatLocalDate(new Date(run.startedAt)), run);
  return Array.from({ length: nights }, (_, index) => {
    const day = formatLocalDate(new Date(Date.now() - (nights - 1 - index) * DAY_MS));
    const run = byDate.get(day);
    if (run === undefined) return theme.fg("border", "·");
    return theme.fg(run.status === "ok" ? "success" : "error", "●");
  }).join(" ");
}

function changeTally(theme: Theme, run: DreamRunRecord): string {
  const changes = changesOf(run);
  return (["+", "~", "−", "!"] as const)
    .map((mark) => ({ mark, count: changes.filter((change) => change.mark === mark).length }))
    .filter(({ count }) => count > 0)
    .map(({ mark, count }) => paintMark(theme, mark, `${mark}${count}`))
    .join(" ");
}

function nightSky(theme: Theme, width: number, caption: string): string[] {
  const star = (text: string): string => theme.fg("dim", text);
  const sky = [
    `        ${star("✦")}               ${star("·")}`,
    `  ${star("·")}          ${theme.fg("warning", "☾")}            ${star("✦")}`,
    `       ${star("·")}            ${star("·")}`,
  ];
  return ["", ...sky.map((line) => pad(line, width)), "", `  ${theme.fg("muted", caption)}`];
}

export function createDreamsTab(options: DreamsTabOptions): HubTab {
  const view = new SplitView();
  const profileDir = autoMemoryProfileDir();
  const schedule = loadOptChatConfig()?.dream;
  let runs = readDreamRuns(profileDir);
  let readAt = Date.now();

  const refresh = (): void => {
    if (Date.now() - readAt < REFRESH_MS) return;
    readAt = Date.now();
    runs = readDreamRuns(profileDir);
  };

  const nextDream = (): string => {
    if (schedule === undefined || !schedule.enabled) return "off";
    const at = Date.now() + msUntilNextDream(new Date(), schedule.hour, schedule.minute);
    return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  };

  const detail = (theme: Theme, width: number): readonly string[] => {
    const run = runs[view.index];
    if (run === undefined) return nightSky(theme, width, `next ${nextDream()}`);
    const at = new Date(run.startedAt).toLocaleString([], {
      weekday: "long",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    const reviewed =
      run.reviewFromId === undefined || run.reviewToId === undefined
        ? undefined
        : `${(run.reviewToId - run.reviewFromId + 1).toLocaleString()} messages`;
    const facts = [
      shortDuration(run.durationMs),
      run.model === undefined ? undefined : shortModel(run.model),
      reviewed,
    ].filter((fact) => fact !== undefined);
    const markdown = (text: string): readonly string[] =>
      new Markdown(text, 0, 0, getMarkdownTheme()).render(width);
    const changes = changesOf(run).map(
      ({ mark, file }) => `${paintMark(theme, mark, mark)} ${theme.fg("text", file)}`,
    );
    return [
      `${runGlyph(theme, run)} ${theme.bold(theme.fg("text", at))}`,
      theme.fg("dim", facts.join("  ")),
      "",
      ...(changes.length > 0 ? [...changes, ""] : []),
      ...(run.error === undefined
        ? []
        : markdown(run.error).map((line) => theme.fg("error", line))),
      ...markdown(run.summary ?? ""),
    ];
  };

  return {
    id: "dreams",
    label: "☾ dreams",
    render(theme, width, height) {
      refresh();
      const { list, detail: detailWidth } = SplitView.widths(width);
      const lock = readActiveDreamLock(profileDir);
      const status =
        lock === undefined
          ? theme.fg("dim", nextDream())
          : theme.fg(
              "accent",
              `${spinnerFrame()} ${clock(Date.now() - Date.parse(lock.startedAt))}`,
            );
      const nights = Math.min(MAX_NIGHTS, Math.floor((list - visibleWidth(status) - 3) / 2));
      const rows: ListRow[] = [
        {
          text: spread(` ${nightStrip(theme, runs, nights)}`, `${status} `, list),
          index: undefined,
        },
        { text: "", index: undefined },
        ...runs.map((run, index) => {
          const day = new Date(run.startedAt).toLocaleDateString([], {
            month: "short",
            day: "numeric",
          });
          const left = ` ${runGlyph(theme, run)} ${theme.fg("text", day)}`;
          return { text: spread(left, `${changeTally(theme, run)} `, list), index };
        }),
      ];
      return view.render(theme, { rows, detail: detail(theme, detailWidth) }, width, height);
    },
    keys: () => (view.focus === "detail" ? "↑↓ scroll  ← back" : "⏎ read  r dream now  esc"),
    handleInput(data) {
      const step = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
      if (step !== 0) {
        if (view.focus === "detail") view.scrollBy(step);
        else view.select(view.index + step, runs.length);
        return true;
      }
      if (matchesKey(data, "return") || matchesKey(data, "right")) {
        view.focus = "detail";
        return true;
      }
      if (view.focus === "detail" && (matchesKey(data, "left") || matchesKey(data, "escape"))) {
        view.focus = "list";
        return true;
      }
      if (matchesKey(data, "r")) {
        if (readActiveDreamLock(profileDir) === undefined) options.startDream();
        return true;
      }
      return false;
    },
    handleMouse(event: TuiMouseEvent) {
      if (view.handleWheel(event, runs.length)) return true;
      const hit = event.type === "click" ? view.hit(event) : undefined;
      if (hit !== undefined) view.select(hit, runs.length);
      return hit !== undefined;
    },
  };
}
