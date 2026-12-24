import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Markdown, matchesKey, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { autoMemoryProfileDir, memoryDirPath, memoryIndexPath } from "./auto-memory.ts";
import { writePrivateFileAtomic } from "./dream-store.ts";
import { button, lineOf, SplitView, type HubTab, type Line, type ListRow } from "./hub-view.ts";
import { MEMORY_INDEX_NAME } from "./memory-prompts.ts";
import { shortDuration, spread, type ForegroundToken, type Theme } from "./visuals.ts";

const KIND_ORDER = ["rules", "user", "feedback", "project", "reference", "note"] as const;
type MemoryKind = (typeof KIND_ORDER)[number];

const KIND_COLOR: Readonly<Record<MemoryKind, ForegroundToken>> = {
  rules: "accent",
  user: "mdLink",
  feedback: "warning",
  project: "success",
  reference: "thinkingMedium",
  note: "muted",
};

export interface MemoryNote {
  readonly path: string;
  readonly name: string;
  readonly kind: MemoryKind;
  readonly description: string;
  readonly body: string;
  readonly changedAt: number;
}

export interface MemoryTabOptions {
  readonly editFile: (path: string) => void;
}

export interface MemoryTab extends HubTab {
  readonly reveal: (path: string) => void;
}

function frontmatterValue(header: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:\\s*(.+)$`, "mu").exec(header)?.[1]?.trim();
  return match?.replaceAll(/^["']|["']$/gu, "");
}

function readNote(path: string, kind?: MemoryKind): MemoryNote {
  const text = readFileSync(path, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  const header = match?.[1] ?? "";
  const declared = KIND_ORDER.find((known) => known === frontmatterValue(header, "type"));
  return {
    path,
    name: frontmatterValue(header, "name") ?? basename(path, ".md"),
    kind: kind ?? declared ?? "note",
    description: frontmatterValue(header, "description") ?? "",
    body: text.slice(match?.[0].length ?? 0).trim(),
    changedAt: statSync(path).mtimeMs,
  };
}

export function loadNotes(profileDir: string): readonly MemoryNote[] {
  const rulesPath = resolve(profileDir, "AGENTS.md");
  const rules = existsSync(rulesPath) ? [{ ...readNote(rulesPath, "rules"), name: "Rules" }] : [];
  const dir = memoryDirPath(profileDir);
  if (!existsSync(dir)) return rules;
  const indexPath = memoryIndexPath(profileDir);
  const index = existsSync(indexPath) ? [{ ...readNote(indexPath, "rules"), name: "Index" }] : [];
  const notes = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".md") && name !== MEMORY_INDEX_NAME)
    .map((name) => readNote(resolve(dir, name)));
  return [
    ...rules,
    ...index,
    ...notes.toSorted(
      (a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name),
    ),
  ];
}

function forgetNote(profileDir: string, note: MemoryNote): void {
  unlinkSync(note.path);
  const indexPath = memoryIndexPath(profileDir);
  if (!existsSync(indexPath)) return;
  const link = `(${relative(memoryDirPath(profileDir), note.path)})`;
  const lines = readFileSync(indexPath, "utf8").split("\n");
  const kept = lines.filter((line) => !line.includes(link));
  if (kept.length !== lines.length) writePrivateFileAtomic(indexPath, kept.join("\n"));
}

export function createMemoryTab(options: MemoryTabOptions): MemoryTab {
  const view = new SplitView();
  const profileDir = autoMemoryProfileDir();
  let notes = loadNotes(profileDir);
  let query = "";
  let searching = false;
  let forgetting: string | undefined;

  const visible = (): readonly MemoryNote[] =>
    query.length === 0
      ? notes
      : fuzzyFilter([...notes], query, (note) => `${note.name} ${note.kind} ${note.description}`);

  const forget = (note: MemoryNote): void => {
    if (forgetting !== note.path) {
      forgetting = note.path;
      return;
    }
    forgetNote(profileDir, note);
    forgetting = undefined;
    notes = loadNotes(profileDir);
    view.select(view.index, visible().length);
  };

  const noteButtons = (theme: Theme, note: MemoryNote): Line => {
    const forgetButton = button(theme, "forget", () => {
      forget(note);
    });
    if (forgetting === note.path) {
      const keep = button(theme, "keep", () => {
        forgetting = undefined;
      });
      return lineOf(theme.fg("warning", "forget this? "), keep, " ", forgetButton);
    }
    const edit = button(theme, "edit", () => {
      options.editFile(note.path);
    });
    return note.kind === "rules" ? lineOf(edit) : lineOf(edit, " ", forgetButton);
  };

  const detail = (
    theme: Theme,
    note: MemoryNote | undefined,
    width: number,
  ): readonly (string | Line)[] => {
    if (note === undefined) return [theme.fg("dim", query.length > 0 ? "no match" : "empty")];
    const render = (text: string): readonly string[] =>
      new Markdown(text, 0, 0, getMarkdownTheme()).render(width);
    const age = note.kind === "rules" ? "" : shortDuration(Date.now() - note.changedAt);
    return [
      spread(theme.bold(theme.fg(KIND_COLOR[note.kind], note.name)), theme.fg("dim", age), width),
      ...(note.description.length > 0
        ? render(note.description).map((line) => theme.fg("muted", line))
        : []),
      "",
      noteButtons(theme, note),
      "",
      ...render(note.body),
    ];
  };

  const handleSearch = (data: string): boolean => {
    if (matchesKey(data, "escape")) {
      query = "";
      searching = false;
    } else if (matchesKey(data, "return") || matchesKey(data, "down")) {
      searching = false;
    } else if (matchesKey(data, "backspace")) {
      query = query.slice(0, -1);
    } else if (/^[\u0020-\u007E]$/u.test(data)) {
      query += data;
    } else {
      return false;
    }
    view.select(0, visible().length);
    return true;
  };

  const handleNoteKey = (data: string, note: MemoryNote): boolean => {
    if (matchesKey(data, "e")) {
      options.editFile(note.path);
      return true;
    }
    if (!matchesKey(data, "d") || note.kind === "rules") return false;
    forget(note);
    return true;
  };

  const handleMove = (data: string): boolean => {
    const step = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
    if (step !== 0) {
      if (view.focus === "detail") view.scrollBy(step);
      else view.select(view.index + step, visible().length);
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
    if (query.length > 0 && matchesKey(data, "escape")) {
      query = "";
      return true;
    }
    return false;
  };

  return {
    id: "memory",
    label: "◈ memory",
    reveal(path) {
      notes = loadNotes(profileDir);
      query = "";
      searching = false;
      const index = notes.findIndex((note) => note.path === path);
      if (index === -1) return;
      view.select(index, notes.length);
      view.scroll = 0;
      view.focus = "detail";
    },
    render(theme, width, height) {
      const { list, detail: detailWidth } = SplitView.widths(width);
      const shown = visible();
      const search =
        searching || query.length > 0
          ? ` ${theme.fg("accent", "/")}${theme.fg("text", query)}${searching ? theme.fg("accent", "▏") : ""}`
          : undefined;
      const rows: ListRow[] = search === undefined ? [] : [{ text: search, index: undefined }];
      let kind: MemoryKind | undefined;
      for (const [index, note] of shown.entries()) {
        if (note.kind !== kind && kind !== undefined) rows.push({ text: "", index: undefined });
        const first = note.kind !== kind && note.kind !== "rules" && note.kind !== "note";
        kind = note.kind;
        const color = KIND_COLOR[note.kind];
        const left = ` ${theme.fg(color, "●")} ${theme.fg("text", note.name)}`;
        rows.push({
          text: spread(left, first ? `${theme.fg("dim", note.kind)} ` : "", list),
          index,
        });
      }
      return view.render(
        theme,
        { rows, detail: detail(theme, shown[view.index], detailWidth) },
        width,
        height,
      );
    },
    keys(theme) {
      if (forgetting !== undefined) return theme.fg("warning", "d again to forget");
      if (searching) return "⏎ done  esc clear";
      return view.focus === "detail"
        ? "↑↓ scroll  e edit  ← back"
        : "⏎ read  / find  e edit  d forget  esc";
    },
    handleInput(data) {
      if (searching) return handleSearch(data);
      const note = visible()[view.index];
      if (forgetting !== undefined && !matchesKey(data, "d")) {
        forgetting = undefined;
        if (matchesKey(data, "escape")) return true;
      }
      if (data === "/") {
        searching = true;
        view.focus = "list";
        return true;
      }
      return (note !== undefined && handleNoteKey(data, note)) || handleMove(data);
    },
    handleMouse(event: TuiMouseEvent) {
      const count = visible().length;
      if (view.handleWheel(event, count)) return true;
      if (event.type !== "click") return false;
      const run = view.actionAt(event);
      if (run !== undefined) {
        run();
        return true;
      }
      const hit = view.hit(event);
      if (hit === undefined) return false;
      forgetting = undefined;
      searching = false;
      view.select(hit, count);
      view.focus = "list";
      return true;
    },
  };
}
