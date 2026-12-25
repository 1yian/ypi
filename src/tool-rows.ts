import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Box,
  Text,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { parseBackgroundedTaskDetails, type BackgroundedTaskDetails } from "./async-bash-ui.ts";
import type { ToolGroups } from "./tool-groups.ts";
import {
  clock,
  describeCommand,
  fit,
  oneLine,
  shortDuration,
  spinnerFrame,
  type Theme,
} from "./visuals.ts";

type ResolveToolRenderers = Parameters<ExtensionAPI["registerToolRenderer"]>[0];
type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];

const SHOWN_DURATION_MS = 1000;
const TOOL_NAMES = new Map([
  ["web_search", "search"],
  ["fetch_content", "fetch"],
  ["get_search_content", "fetch"],
  ["codex_generate_image", "image"],
]);

interface DiffCount {
  readonly added: number;
  readonly removed: number;
}

interface ToolRow {
  readonly id: string;
  readonly name: string;
  readonly startedAt: number;
  args: unknown;
  cwd: string;
  running: boolean;
  failed: boolean;
  durationMs: number | undefined;
  failure: string;
  diff: DiffCount | undefined;
  background: BackgroundedTaskDetails | undefined;
  open: boolean;
  renderFull: ((theme: Theme, width: number) => string[]) | undefined;
  invalidate: () => void;
}

export interface ToolRowsOptions {
  readonly isHidden: () => boolean;
  readonly isExporting: () => boolean;
  readonly groups: () => ToolGroups;
}

export interface ToolRows {
  readonly resolve: ResolveToolRenderers;
  readonly repaint: () => void;
  readonly clear: () => void;
}

const EMPTY: Component = { render: () => [], invalidate: () => undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readString(value: unknown, keys: readonly string[]): string {
  if (!isRecord(value)) return "";
  for (const key of keys) {
    const found = value[key];
    if (typeof found === "string" && found.trim().length > 0) return found.trim();
  }
  return "";
}

function shortenPath(path: string, cwd: string): string {
  const home = process.env["HOME"] ?? "";
  if (cwd.length > 0 && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  if (home.length > 0 && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

function describeScript(code: string): string {
  const used = new Set(Array.from(code.matchAll(/\btools\.(\w+)/gu), (match) => match[1] ?? ""));
  if (used.size > 0) return [...used].join(", ");
  return oneLine(code.split("\n").find((line) => !line.startsWith("//")) ?? "");
}

function describeCall(row: ToolRow): string {
  const lower = row.name.toLowerCase();
  if (lower === "bash") {
    const title = readString(row.args, ["title"]);
    return title.length > 0 ? title : describeCommand(readString(row.args, ["command", "cmd"]));
  }
  if (lower === "web_search" && isRecord(row.args) && Array.isArray(row.args["queries"])) {
    const first: unknown = row.args["queries"][0];
    if (typeof first === "string") return oneLine(first);
  }
  if (lower === "codemode") return describeScript(readString(row.args, ["code"]));
  const pattern = readString(row.args, ["pattern", "query"]);
  const path = readString(row.args, ["path", "file_path", "filePath"]);
  if (pattern.length > 0) {
    return oneLine(path.length > 0 ? `${pattern}  ${shortenPath(path, row.cwd)}` : pattern);
  }
  if (path.length > 0) return shortenPath(path, row.cwd);
  return oneLine(
    readString(row.args, ["url", "command", "title", "name", "action", "id", "prompt"]),
  );
}

function toolLabel(name: string): string {
  return (
    TOOL_NAMES.get(name) ??
    name
      .replace(/^mcp__/u, "")
      .replaceAll("_", " ")
      .toLowerCase()
  );
}

function resultText(content: Parameters<RenderResult>[0]["content"]): string {
  return content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n")
    .trim();
}

function describeFailure(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => oneLine(line))
    .filter((line) => line.length > 0);
  const exit = lines.findLast((line) => /exited with code \d+/u.test(line));
  const code = exit === undefined ? undefined : /code (\d+)/u.exec(exit)?.[1];
  const reason = lines.findLast((line) => line !== exit) ?? "";
  if (code === undefined) return lines[0] ?? "failed";
  return reason.length > 0 ? `exit ${code} · ${reason}` : `exit ${code}`;
}

function countDiff(details: unknown): DiffCount | undefined {
  if (!isRecord(details) || typeof details["diff"] !== "string") return undefined;
  let added = 0;
  let removed = 0;
  for (const line of details["diff"].split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return added + removed > 0 ? { added, removed } : undefined;
}

function diffText(theme: Theme, diff: DiffCount | undefined): string {
  if (diff === undefined) return "";
  const added = diff.added > 0 ? ` ${theme.fg("toolDiffAdded", `+${diff.added}`)}` : "";
  const removed = diff.removed > 0 ? ` ${theme.fg("toolDiffRemoved", `−${diff.removed}`)}` : "";
  return `${added}${removed}`;
}

function rowGlyph(theme: Theme, row: ToolRow): string {
  if (row.running) return theme.fg("accent", spinnerFrame());
  if (row.failed) return theme.fg("error", "✗");
  if (row.background !== undefined) return theme.fg("mdLink", "↳");
  return theme.fg("success", "✓");
}

function rowSuffix(theme: Theme, row: ToolRow): string {
  if (row.running) {
    const elapsed = Date.now() - row.startedAt;
    return elapsed >= SHOWN_DURATION_MS ? theme.fg("dim", `  ${clock(elapsed)}`) : "";
  }
  if (row.failed) return theme.fg("error", `  ${fit(row.failure, 64)}`);
  const took = row.durationMs ?? 0;
  const duration =
    took >= SHOWN_DURATION_MS && row.background === undefined
      ? theme.fg("dim", `  ${shortDuration(took)}`)
      : "";
  return `${diffText(theme, row.diff)}${duration}`;
}

function renderRow(theme: Theme, row: ToolRow, width: number, indent: string): string {
  const live = row.running || row.failed;
  const label = theme.fg(live ? "text" : "toolTitle", toolLabel(row.name));
  const head = `${indent}${rowGlyph(theme, row)} ${label}`;
  const suffix = rowSuffix(theme, row);
  const room = width - visibleWidth(head) - visibleWidth(suffix) - 3;
  const subject = room > 4 ? fit(describeCall(row), room) : "";
  const shown = subject.length > 0 ? `  ${theme.fg(live ? "muted" : "dim", subject)}` : "";
  return fit(`${head}${shown}${suffix}`, width);
}

function renderSummary(theme: Theme, rows: readonly ToolRow[], width: number, open: boolean) {
  const tallies = new Map<string, { count: number; added: number; removed: number }>();
  for (const row of rows) {
    const label = toolLabel(row.name);
    const tally = tallies.get(label) ?? { count: 0, added: 0, removed: 0 };
    tally.count += 1;
    tally.added += row.diff?.added ?? 0;
    tally.removed += row.diff?.removed ?? 0;
    tallies.set(label, tally);
  }
  const chips = [...tallies].map(([label, tally]) => {
    const times = tally.count > 1 ? theme.fg("dim", ` ×${tally.count}`) : "";
    const diff = tally.added + tally.removed > 0 ? diffText(theme, tally) : "";
    return `${theme.fg("toolTitle", label)}${times}${diff}`;
  });
  const glyph = open ? theme.fg("muted", "▾") : theme.fg("success", "✓");
  return fit(` ${glyph} ${chips.join("  ")}`, width);
}

interface PaintedLine {
  readonly text: string;
  readonly toggle: (() => void) | undefined;
}

const boxed = (theme: Theme, context: RenderContext, inner: Component): Component => {
  const token = context.isPartial
    ? "toolPendingBg"
    : context.isError
      ? "toolErrorBg"
      : "toolSuccessBg";
  const box = new Box(1, 0, (text) => theme.bg(token, text));
  box.addChild(inner);
  return box;
};

const expanded = (context: RenderContext): RenderContext => ({
  ...context,
  expanded: true,
  lastComponent: undefined,
});

const lazily = (build: (theme: Theme) => readonly Component[]): ToolRow["renderFull"] => {
  let built: readonly Component[] | undefined;
  return (theme, width) => {
    built ??= build(theme);
    return built.flatMap((component) => component.render(width));
  };
};

const isQuiet = (row: ToolRow): boolean =>
  !row.running && !row.failed && row.background === undefined;

export function createToolRows(options: ToolRowsOptions): ToolRows {
  const rows = new Map<string, ToolRow>();
  const openGroups = new Set<string>();

  const membersOf = (id: string): readonly string[] => {
    const groups = options.groups();
    const leader = groups.leaderOf.get(id) ?? id;
    return leader === id ? (groups.membersOf.get(id) ?? [id]) : [];
  };

  const paintRow = (theme: Theme, row: ToolRow, width: number, indent: string): PaintedLine[] => {
    const toggle = (): void => {
      row.open = !row.open;
    };
    const line = { text: renderRow(theme, row, width, indent), toggle };
    if (!row.open || row.renderFull === undefined) return [line];
    return [line, ...row.renderFull(theme, width).map((text) => ({ text, toggle }))];
  };

  const paintGroup = (theme: Theme, leader: string, width: number): PaintedLine[] => {
    const members = membersOf(leader)
      .map((id) => rows.get(id))
      .filter((row): row is ToolRow => row !== undefined);
    const quiet = members.filter((row) => isQuiet(row));
    const open = openGroups.has(leader);
    if (quiet.length < 2) return members.flatMap((row) => paintRow(theme, row, width, " "));
    const summary: PaintedLine = {
      text: renderSummary(theme, quiet, width, open),
      toggle: () => {
        if (!openGroups.delete(leader)) openGroups.add(leader);
      },
    };
    const visible = open ? members : members.filter((row) => !isQuiet(row));
    return [summary, ...visible.flatMap((row) => paintRow(theme, row, width, open ? "   " : " "))];
  };

  const groupComponent = (theme: Theme, id: string): Component => {
    let painted: readonly PaintedLine[] = [];
    return {
      invalidate: () => undefined,
      render(width) {
        painted = width <= 0 || options.isHidden() ? [] : paintGroup(theme, id, width);
        return painted.map((line) => line.text);
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (event.type !== "click" || event.button !== "left") return undefined;
        const toggle = painted[event.y]?.toggle;
        if (toggle === undefined) return undefined;
        toggle();
        rows.get(id)?.invalidate();
        return { handled: true };
      },
    };
  };

  const rowFor = (name: string, args: unknown, context: RenderContext): ToolRow => {
    const known = rows.get(context.toolCallId);
    const row: ToolRow = known ?? {
      id: context.toolCallId,
      name,
      startedAt: Date.now(),
      args,
      cwd: context.cwd,
      running: true,
      failed: false,
      durationMs: undefined,
      failure: "",
      diff: undefined,
      background: undefined,
      open: false,
      renderFull: undefined,
      invalidate: context.invalidate,
    };
    row.args = args;
    row.cwd = context.cwd;
    row.running = context.isPartial;
    row.failed = context.isError;
    row.durationMs = context.durationMs;
    row.invalidate = context.invalidate;
    rows.set(row.id, row);
    return row;
  };

  const resolve: ResolveToolRenderers = (toolName, resolveNext): ToolRenderers => {
    const base = resolveNext();
    const frame = (theme: Theme, context: RenderContext, inner: Component): Component =>
      base?.renderShell === "self" ? inner : boxed(theme, context, inner);

    const fullCall = (args: unknown, theme: Theme, context: RenderContext): Component =>
      base?.renderCall === undefined
        ? new Text(renderRow(theme, rowFor(toolName, args, context), 200, " "), 0, 0)
        : frame(theme, context, base.renderCall(args, theme, expanded(context)));

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const row = rowFor(toolName, args, context);
        if (options.isHidden()) return EMPTY;
        if (context.expanded || options.isExporting()) return fullCall(args, theme, context);
        row.renderFull = lazily((active) => [fullCall(args, active, context)]);
        const id = context.toolCallId;
        return groupComponent(theme, id);
      },
      renderResult(result, resultOptions, theme, context) {
        const row = rowFor(toolName, context.args, context);
        const text = resultText(result.content);
        row.running = resultOptions.isPartial;
        row.failure = context.isError ? describeFailure(text) : "";
        row.diff = countDiff(result.details);
        row.background = parseBackgroundedTaskDetails(result.details);
        const fullResult = (activeTheme: Theme): Component => {
          if (base?.renderResult !== undefined) {
            const full = { ...resultOptions, expanded: true };
            return frame(
              activeTheme,
              context,
              base.renderResult(result, full, activeTheme, expanded(context)),
            );
          }
          return boxed(activeTheme, context, new Text(activeTheme.fg("toolOutput", text), 0, 0));
        };
        row.renderFull = lazily((active) => [
          fullCall(context.args, active, context),
          fullResult(active),
        ]);
        const exposed = resultOptions.expanded || options.isExporting();
        return exposed && !options.isHidden() ? fullResult(theme) : EMPTY;
      },
    };
  };

  return {
    resolve,
    repaint() {
      for (const row of rows.values()) row.invalidate();
    },
    clear() {
      rows.clear();
      openGroups.clear();
    },
  };
}
