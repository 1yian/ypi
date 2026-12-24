import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  mixColors,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

export type Theme = ExtensionContext["ui"]["theme"];
export type ForegroundToken = Parameters<Theme["fg"]>[0];

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPARKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇"] as const;
const EFFORT_BARS = ["▂", "▄", "▆", "█"] as const;
const EFFORT_RANK = new Map([
  ["off", 0],
  ["minimal", 1],
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["xhigh", 4],
  ["max", 4],
]);

export function spinnerFrame(now: number = Date.now()): string {
  return SPINNER[Math.floor(now / 90) % SPINNER.length] ?? SPINNER[0];
}

export function thinkingToken(level: string): ForegroundToken {
  switch (level) {
    case "off":
      return "thinkingOff";
    case "minimal":
      return "thinkingMinimal";
    case "low":
      return "thinkingLow";
    case "medium":
      return "thinkingMedium";
    case "high":
      return "thinkingHigh";
    case "xhigh":
      return "thinkingXhigh";
    case "max":
      return "thinkingMax";
    default:
      return "accent";
  }
}

export function effortMeter(theme: Theme, level: string): string {
  const rank = EFFORT_RANK.get(level) ?? 0;
  const token = thinkingToken(level);
  return EFFORT_BARS.map((bar, index) =>
    index < rank ? theme.fg(token, bar) : theme.fg("border", bar),
  ).join("");
}

export type PaintColor = Theme["colors"][ForegroundToken];

export function blend(from: PaintColor, to: PaintColor, amount: number): PaintColor {
  return mixColors(from, to, Math.max(0, Math.min(1, amount)), "srgb");
}

function heatColor(theme: Theme, ratio: number) {
  const bounded = Math.max(0, Math.min(1, ratio));
  if (bounded <= 0.6) {
    return mixColors(theme.colors.success, theme.colors.warning, bounded / 0.6);
  }
  return mixColors(theme.colors.warning, theme.colors.error, (bounded - 0.6) / 0.4);
}

export function meter(theme: Theme, ratio: number, width: number): string {
  const bounded = Math.max(0, Math.min(1, ratio));
  const filled = bounded > 0 ? Math.max(0.6, bounded * width) : 0;
  const color = heatColor(theme, bounded);
  return Array.from({ length: width }, (_, index) =>
    theme.style("▄", { fg: blend(theme.colors.border, color, filled - index) }),
  ).join("");
}

export function tokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
}

export function remainingBar(theme: Theme, remainingPercent: number, width: number): string {
  const ratio = Math.max(0, Math.min(1, remainingPercent / 100));
  const filled = Math.round(ratio * width);
  const color = heatColor(theme, 1 - ratio);
  return (
    theme.style("━".repeat(filled), { fg: color }) +
    theme.fg("border", "─".repeat(Math.max(0, width - filled)))
  );
}

export function sparkline(theme: Theme, samples: readonly number[], width: number): string {
  const shown = samples.slice(-width);
  const peak = Math.max(1, ...shown);
  const bars = shown.map((value) => {
    const ratio = Math.max(0, Math.min(1, value / peak));
    const glyph = SPARKS[Math.round(ratio * (SPARKS.length - 1))] ?? SPARKS[0];
    return theme.style(glyph, {
      fg: blend(theme.colors.border, theme.colors.accent, 0.35 + ratio * 0.65),
    });
  });
  return theme.fg("border", "▁".repeat(width - shown.length)) + bars.join("");
}

export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  return truncateToWidth(text, width, "…");
}

export function pad(text: string, width: number): string {
  const fitted = fit(text, width);
  return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
}

export function highlight(theme: Theme, text: string): string {
  return theme.bg("selectedBg", text.replaceAll("\u001B[0m", "\u001B[39m"));
}

export function spread(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  if (rightWidth === 0) return pad(left, width);
  if (rightWidth >= width) return fit(right, width);
  const room = Math.max(0, width - rightWidth - 1);
  return `${pad(left, room)} ${right}`;
}

export function shortModel(id: string): string {
  const tail = id.split("/").at(-1) ?? id;
  return tail.replace(/^claude-/u, "").replace(/-(\d+)-(\d+)$/u, "-$1.$2");
}

export function shortDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours < 10 && minutes % 60 > 0 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = `${seconds % 60}`.padStart(2, "0");
  return hours > 0 ? `${hours}:${`${minutes}`.padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

export function oneLine(text: string): string {
  return stripTerminalSequences(text).replaceAll(/\s+/gu, " ").trim();
}

export function describeCommand(command: string): string {
  const flat = oneLine(command.replaceAll("\\\n", " ").split("\n").join("; "));
  return flat.replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/u, "");
}

export interface PanelFrame {
  readonly title: string;
  readonly badge?: string;
  readonly body: readonly string[];
  readonly keys: string;
}

export function renderPanel(theme: Theme, frame: PanelFrame, width: number): string[] {
  const border = (text: string): string => theme.fg("border", text);
  const inner = Math.max(1, width - 4);
  const hints = frame.keys.split("  ");
  while (hints.length > 1 && visibleWidth(hints.join("  ")) > width - 6) hints.splice(-2, 1);
  const keys = theme.fg("dim", hints.join("  "));
  const rule = (left: string, right: string): string => {
    const head = left.length > 0 ? ` ${left} ` : "";
    const tail = right.length > 0 ? ` ${right} ` : "";
    const fill = Math.max(0, width - 4 - visibleWidth(head) - visibleWidth(tail));
    return `${border("─")}${head}${border("─".repeat(fill))}${tail}${border("─")}`;
  };
  return [
    `${border("╭")}${fit(rule(frame.title, frame.badge ?? ""), width - 2)}${border("╮")}`,
    ...frame.body.map((line) => `${border("│")} ${pad(line, inner)} ${border("│")}`),
    `${border("╰")}${fit(rule("", keys), width - 2)}${border("╯")}`,
  ];
}
