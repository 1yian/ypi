import { visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { fit, highlight, pad, type Theme } from "./visuals.ts";

export interface HubTab {
  readonly id: string;
  readonly label: string;
  readonly render: (theme: Theme, width: number, height: number) => string[];
  readonly keys: (theme: Theme) => string;
  readonly handleInput: (data: string) => boolean;
  readonly handleMouse: (event: TuiMouseEvent) => boolean;
}

export interface Part {
  readonly text: string;
  readonly run?: (() => void) | undefined;
}

interface Span {
  readonly from: number;
  readonly to: number;
  readonly run: () => void;
}

export interface Line {
  readonly text: string;
  readonly spans: readonly Span[];
}

export function lineOf(...parts: readonly (string | Part)[]): Line {
  const spans: Span[] = [];
  let text = "";
  let at = 0;
  for (const part of parts) {
    const { text: piece, run } = typeof part === "string" ? { text: part } : part;
    const to = at + visibleWidth(piece);
    if (run !== undefined) spans.push({ from: at, to, run });
    text += piece;
    at = to;
  }
  return { text, spans };
}

export function button(theme: Theme, text: string, run: () => void): Part {
  return { text: theme.bg("selectedBg", theme.fg("accent", ` ${text} `)), run };
}

export function flow(parts: readonly Part[], width: number): readonly Line[] {
  const rows: Part[][] = [];
  let room = 0;
  for (const part of parts) {
    const size = visibleWidth(part.text) + 1;
    const row = rows.at(-1);
    if (row === undefined || size > room) {
      rows.push([part]);
      room = width - size;
    } else {
      row.push(part);
      room -= size;
    }
  }
  return rows.map((row) =>
    lineOf(...row.flatMap((part, index) => (index === 0 ? [part] : [" ", part]))),
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const asLine = (line: string | Line): Line =>
  typeof line === "string" ? { text: line, spans: [] } : line;

export interface ListRow {
  readonly text: string | Line;
  readonly index: number | undefined;
}

export interface SplitContent {
  readonly rows: readonly ListRow[];
  readonly detail: readonly (string | Line)[];
  readonly picked?: number | undefined;
  readonly prompting?: boolean;
  readonly notice?: string;
}

const LIST_MAX = 38;
const LIST_MIN = 22;
const DIVIDER_WIDTH = 3;
const THUMB_WIDTH = 2;
const STACKED_BELOW = 60;

interface PaneWidths {
  readonly list: number;
  readonly detail: number;
  readonly stacked: boolean;
}

export class SplitView {
  public index = 0;
  public focus: "list" | "detail" = "list";
  public scroll = 0;
  private offset = 0;
  private maxScroll = 0;
  private detailLeft = 0;
  private detailTop = 0;
  private detailHeight = 0;
  private listShown = true;
  private stacked = false;
  private picked: number | undefined;
  private painted: readonly ListRow[] = [];
  private shown: readonly Line[] = [];

  public static widths(width: number): PaneWidths {
    if (width < STACKED_BELOW) {
      return { list: width, detail: Math.max(1, width - THUMB_WIDTH), stacked: true };
    }
    const list = Math.max(LIST_MIN, Math.min(LIST_MAX, Math.floor(width * 0.34)));
    return { list, detail: width - list - DIVIDER_WIDTH, stacked: false };
  }

  public select(index: number, count: number): void {
    const next = Math.max(0, Math.min(count - 1, index));
    if (next !== this.index) this.scroll = 0;
    this.index = next;
  }

  public openClicked(): void {
    this.focus = this.stacked ? "detail" : "list";
  }

  public scrollBy(delta: number): void {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta));
  }

  public movePick(index: number, step: number, count: number): number {
    const at = Math.max(0, Math.min(index, count - 1));
    const next = at + step;
    if (!this.pickHidden() && next >= 0 && next < count) return next;
    this.scrollBy(step);
    return at;
  }

  public revealPick(): boolean {
    if (this.picked === undefined || !this.pickHidden()) return false;
    this.scroll =
      this.picked < this.scroll ? this.picked : Math.max(0, this.picked - this.detailHeight + 1);
    return true;
  }

  private pickHidden(): boolean {
    if (this.picked === undefined) return false;
    return this.picked < this.scroll || this.picked >= this.scroll + this.detailHeight;
  }

  public render(theme: Theme, content: SplitContent, width: number, height: number): string[] {
    const notice =
      content.notice === undefined || content.notice.length === 0
        ? []
        : ["", ...wrapTextWithAnsi(theme.fg("error", content.notice), width)].slice(1 - height);
    const room = height - notice.length;
    const { list, detail, stacked } = SplitView.widths(width);
    const prompting = content.prompting === true;
    const back = stacked && !prompting;
    this.stacked = stacked;
    this.listShown = !stacked || (!prompting && this.focus === "list");
    this.detailLeft = stacked ? 0 : list + DIVIDER_WIDTH;
    this.detailTop = back ? 1 : 0;
    this.layoutList(content.rows, room);
    this.layoutDetail(content, room - this.detailTop);
    const thumb = this.thumb(content.detail.length);
    const isThumb = (line: number): boolean => line >= thumb.from && line < thumb.to;

    const paintRow = (line: number): string => {
      const row = this.painted[line];
      const text = pad(asLine(row?.text ?? "").text, list);
      if (row === undefined || row.index !== this.index) return text;
      return highlight(theme, this.focus === "list" ? theme.bold(text) : text);
    };
    const paintStacked = (line: number): string => {
      if (this.listShown) return paintRow(line);
      if (back && line === 0) return theme.fg("accent", "‹ back");
      const at = line - this.detailTop;
      const text = pad(this.shown[at]?.text ?? "", detail);
      return isThumb(at) ? `${text} ${theme.fg("accent", "│")}` : text;
    };
    const paintSplit = (line: number): string => {
      const divider = theme.fg(isThumb(line) ? "accent" : "borderMuted", "│");
      return `${paintRow(line)} ${divider} ${fit(this.shown[line]?.text ?? "", detail)}`;
    };
    const paint = stacked ? paintStacked : paintSplit;
    return [...Array.from({ length: room }, (_, line) => paint(line)), ...notice];
  }

  private layoutList(rows: readonly ListRow[], height: number): void {
    const selectedRow = Math.max(
      0,
      rows.findIndex((row) => row.index === this.index),
    );
    if (selectedRow < this.offset) this.offset = selectedRow;
    if (selectedRow >= this.offset + height) this.offset = selectedRow - height + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, rows.length - height)));
    this.painted = rows.slice(this.offset, this.offset + height);
  }

  private layoutDetail(content: SplitContent, height: number): void {
    const moved = content.picked !== this.picked || height !== this.detailHeight;
    this.picked = content.picked;
    this.detailHeight = height;
    this.maxScroll = Math.max(0, content.detail.length - height);
    this.scroll = Math.min(this.scroll, this.maxScroll);
    if (moved) this.revealPick();
    this.shown = content.detail
      .slice(this.scroll, this.scroll + height)
      .map((line) => asLine(line));
  }

  private thumb(total: number): { readonly from: number; readonly to: number } {
    const height = this.detailHeight;
    if (total <= height || height <= 0) return { from: 0, to: 0 };
    const size = Math.max(1, Math.round((height * height) / total));
    const from = Math.round((this.scroll / (total - height)) * (height - size));
    return { from, to: from + size };
  }

  private inList(event: TuiMouseEvent): boolean {
    return this.listShown && (this.stacked || event.x < this.detailLeft - DIVIDER_WIDTH);
  }

  public hit(event: TuiMouseEvent): number | undefined {
    return this.inList(event) ? this.painted[event.y]?.index : undefined;
  }

  public detailPoint(
    event: TuiMouseEvent,
  ): { readonly x: number; readonly line: number } | undefined {
    if (this.inList(event)) return undefined;
    return { x: event.x - this.detailLeft, line: event.y - this.detailTop + this.scroll };
  }

  public actionAt(event: TuiMouseEvent): (() => void) | undefined {
    const inList = this.inList(event);
    if (!inList && event.y < this.detailTop) {
      return () => {
        this.focus = "list";
      };
    }
    const line = inList
      ? asLine(this.painted[event.y]?.text ?? "")
      : this.shown[event.y - this.detailTop];
    const x = inList ? event.x : event.x - this.detailLeft;
    return line?.spans.find((span) => x >= span.from && x < span.to)?.run;
  }

  public handleWheel(event: TuiMouseEvent, select: (index: number) => void): boolean {
    if (event.type !== "wheel") return false;
    const delta = event.wheelDelta ?? 0;
    if (this.inList(event)) select(this.index + Math.sign(delta));
    else this.scrollBy(delta);
    return true;
  }
}
