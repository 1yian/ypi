import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  Input,
  Markdown,
  matchesKey,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { autoMemoryProfileDir, memoryDirPath, memoryIndexPath } from "./auto-memory.ts";
import { writePrivateFileAtomic } from "./dream-store.ts";
import {
  button,
  errorMessage,
  flow,
  SplitView,
  type HubTab,
  type Line,
  type ListRow,
} from "./hub-view.ts";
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
  readonly fileId: string;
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

function readNote(path: string, rulesName?: string): readonly MemoryNote[] {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return [];
    const text = readFileSync(path, "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
    const header = match?.[1] ?? "";
    const declared = KIND_ORDER.find((known) => known === frontmatterValue(header, "type"));
    return [
      {
        path,
        fileId: `${stats.dev}:${stats.ino}`,
        name: rulesName ?? frontmatterValue(header, "name") ?? basename(path, ".md"),
        kind: rulesName === undefined ? (declared ?? "note") : "rules",
        description: frontmatterValue(header, "description") ?? "",
        body: text.slice(match?.[0].length ?? 0).trim(),
        changedAt: stats.mtimeMs,
      },
    ];
  } catch {
    return [];
  }
}

function markdownPaths(dir: string): readonly string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".md"))
      .map((name) => resolve(dir, name));
  } catch {
    return [];
  }
}

export function loadNotes(profileDir: string): readonly MemoryNote[] {
  const rules = readNote(resolve(profileDir, "AGENTS.md"), "Rules");
  const index = readNote(memoryIndexPath(profileDir), "Index");
  const notes = markdownPaths(memoryDirPath(profileDir))
    .flatMap((path) => readNote(path))
    .filter((note) => note.fileId !== index[0]?.fileId);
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
  rmSync(note.path, { force: true });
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
  const search = new Input({ prompt: "/ " });
  search.focused = true;
  let searching = false;
  let forgetting: string | undefined;
  let notice = "";

  const visible = (): readonly MemoryNote[] => {
    const query = search.getValue();
    return query.length === 0
      ? notes
      : fuzzyFilter([...notes], query, (note) => `${note.name} ${note.kind} ${note.description}`);
  };

  const clearSearch = (): void => {
    search.setValue("");
    searching = false;
  };

  const selectNote = (index: number): void => {
    forgetting = undefined;
    notice = "";
    view.select(index, visible().length);
  };

  const reload = (): void => {
    notes = loadNotes(profileDir);
    selectNote(view.index);
  };

  const edit = (note: MemoryNote): void => {
    if (existsSync(note.path)) options.editFile(note.path);
    else reload();
  };

  const forget = (note: MemoryNote): void => {
    if (forgetting !== note.path) {
      forgetting = note.path;
      return;
    }
    let problem = "";
    try {
      forgetNote(profileDir, note);
    } catch (error) {
      problem = errorMessage(error);
    }
    reload();
    notice = problem;
  };

  const noteButtons = (theme: Theme, note: MemoryNote, width: number): readonly Line[] => {
    const forgetButton = button(theme, "forget", () => {
      forget(note);
    });
    if (forgetting === note.path) {
      const keep = button(theme, "keep", () => {
        forgetting = undefined;
      });
      const question = { text: theme.fg("warning", "forget this?") };
      return flow([question, keep, forgetButton], width);
    }
    const editButton = button(theme, "edit", () => {
      edit(note);
    });
    return flow(note.kind === "rules" ? [editButton] : [editButton, forgetButton], width);
  };

  const detail = (
    theme: Theme,
    note: MemoryNote | undefined,
    width: number,
  ): readonly (string | Line)[] => {
    if (note === undefined)
      return [theme.fg("dim", search.getValue().length > 0 ? "no match" : "empty")];
    const render = (text: string): readonly string[] =>
      new Markdown(text, 0, 0, getMarkdownTheme()).render(width);
    const age = note.kind === "rules" ? "" : shortDuration(Date.now() - note.changedAt);
    return [
      spread(theme.bold(theme.fg(KIND_COLOR[note.kind], note.name)), theme.fg("dim", age), width),
      ...(note.description.length > 0
        ? render(note.description).map((line) => theme.fg("muted", line))
        : []),
      "",
      ...noteButtons(theme, note, width),
      "",
      ...render(note.body),
    ];
  };

  const handleSearch = (data: string): boolean => {
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) return false;
    if (matchesKey(data, "escape")) clearSearch();
    else if (matchesKey(data, "return") || matchesKey(data, "down")) searching = false;
    else search.handleInput(data);
    selectNote(0);
    return true;
  };

  const handleNoteKey = (data: string, note: MemoryNote): boolean => {
    if (matchesKey(data, "e")) {
      edit(note);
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
      else selectNote(view.index + step);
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
    if (search.getValue().length > 0 && matchesKey(data, "escape")) {
      clearSearch();
      return true;
    }
    return false;
  };

  return {
    id: "memory",
    label: "◈ memory",
    reveal(path) {
      notes = loadNotes(profileDir);
      clearSearch();
      const index = notes.findIndex((note) => note.path === path);
      if (index === -1) return;
      selectNote(index);
      view.scroll = 0;
      view.focus = "detail";
    },
    render(theme, width, height) {
      const { list, detail: detailWidth } = SplitView.widths(width);
      const shown = visible();
      const query = search.getValue();
      const searchRow = searching
        ? ` ${search.render(list - 1)[0] ?? ""}`
        : ` ${theme.fg("dim", "/")} ${theme.fg("text", query)}`;
      const rows: ListRow[] =
        searching || query.length > 0 ? [{ text: searchRow, index: undefined }] : [];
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
        { rows, notice, detail: detail(theme, shown[view.index], detailWidth) },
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
      notice = "";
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
      if (view.handleWheel(event, selectNote)) return true;
      if (event.type !== "click") return false;
      const run = view.actionAt(event);
      if (run !== undefined) {
        notice = "";
        run();
        return true;
      }
      const hit = view.hit(event);
      if (hit === undefined) return false;
      searching = false;
      selectNote(hit);
      view.openClicked();
      return true;
    },
  };
}
