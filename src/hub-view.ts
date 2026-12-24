import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { fit, pad, type Theme } from "./visuals.ts";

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

const asLine = (line: string | Line): Line =>
  typeof line === "string" ? { text: line, spans: [] } : line;

export interface ListRow {
  readonly text: string | Line;
  readonly index: number | undefined;
}

export interface SplitContent {
  readonly rows: readonly ListRow[];
  readonly detail: readonly (string | Line)[];
}

const LIST_MAX = 38;
const LIST_MIN = 22;
const DIVIDER_WIDTH = 3;

export class SplitView {
  public index = 0;
  public focus: "list" | "detail" = "list";
  public scroll = 0;
  private offset = 0;
  private listWidth = LIST_MIN;
  private maxScroll = 0;
  private painted: readonly ListRow[] = [];
  private shown: readonly Line[] = [];

  public static widths(width: number): { readonly list: number; readonly detail: number } {
    const list = Math.max(LIST_MIN, Math.min(LIST_MAX, Math.floor(width * 0.34)));
    return { list, detail: Math.max(1, width - list - DIVIDER_WIDTH) };
  }

  public select(index: number, count: number): void {
    const next = Math.max(0, Math.min(count - 1, index));
    if (next !== this.index) this.scroll = 0;
    this.index = next;
  }

  public scrollBy(delta: number): void {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta));
  }

  public render(theme: Theme, content: SplitContent, width: number, height: number): string[] {
    const { list, detail } = SplitView.widths(width);
    this.listWidth = list;
    const selectedRow = Math.max(
      0,
      content.rows.findIndex((row) => row.index === this.index),
    );
    if (selectedRow < this.offset) this.offset = selectedRow;
    if (selectedRow >= this.offset + height) this.offset = selectedRow - height + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, content.rows.length - height)));
    this.painted = content.rows.slice(this.offset, this.offset + height);
    this.maxScroll = Math.max(0, content.detail.length - height);
    this.scroll = Math.min(this.scroll, this.maxScroll);
    this.shown = content.detail
      .slice(this.scroll, this.scroll + height)
      .map((line) => asLine(line));
    const thumb = this.thumb(content.detail.length, height);

    return Array.from({ length: height }, (_, line) => {
      const row = this.painted[line];
      const text = pad(asLine(row?.text ?? "").text, list);
      const active = row !== undefined && row.index === this.index;
      const left = active
        ? theme.bg("selectedBg", this.focus === "list" ? theme.bold(text) : text)
        : text;
      const onThumb = line >= thumb.from && line < thumb.to;
      const divider = theme.fg(onThumb ? "accent" : "borderMuted", "│");
      return `${left} ${divider} ${fit(this.shown[line]?.text ?? "", detail)}`;
    });
  }

  private thumb(total: number, height: number): { readonly from: number; readonly to: number } {
    if (total <= height || height <= 0) return { from: 0, to: 0 };
    const size = Math.max(1, Math.round((height * height) / total));
    const from = Math.round((this.scroll / (total - height)) * (height - size));
    return { from, to: from + size };
  }

  public hit(event: TuiMouseEvent): number | undefined {
    return event.x < this.listWidth ? this.painted[event.y]?.index : undefined;
  }

  public detailPoint(event: TuiMouseEvent): { readonly x: number; readonly line: number } {
    return { x: event.x - this.listWidth - DIVIDER_WIDTH, line: event.y + this.scroll };
  }

  public actionAt(event: TuiMouseEvent): (() => void) | undefined {
    const inList = event.x < this.listWidth;
    const line = inList ? asLine(this.painted[event.y]?.text ?? "") : this.shown[event.y];
    const x = inList ? event.x : this.detailPoint(event).x;
    return line?.spans.find((span) => x >= span.from && x < span.to)?.run;
  }

  public handleWheel(event: TuiMouseEvent, count: number): boolean {
    if (event.type !== "wheel") return false;
    const delta = event.wheelDelta ?? 0;
    if (event.x < this.listWidth) this.select(this.index + Math.sign(delta), count);
    else this.scrollBy(delta);
    return true;
  }
}
