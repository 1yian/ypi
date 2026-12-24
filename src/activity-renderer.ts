import { visibleWidth } from "@earendil-works/pi-tui";
import type { ActivityPhase, ActivitySnapshot } from "./activity.ts";
import { blend, clock, fit, type ForegroundToken, type Theme } from "./visuals.ts";

export const ACTIVITY_TICK_MS = 65;

const DWELL_STEPS = 3;
const WAIT_NOTICE_MS = 4000;
const DETACH_NOTICE_MS = 1500;
const GRAPHEMES = new Intl.Segmenter();

type ActivePhase = Exclude<ActivityPhase, "idle">;

export interface ActivityBorderOptions {
  readonly width: number;
  readonly theme: Theme;
  readonly snapshot: ActivitySnapshot;
  readonly provider: string | undefined;
  readonly detachable: boolean;
  readonly tick: number;
  readonly hiddenLineCount: number;
  readonly now?: number;
}

export function phaseRailToken(phase: ActivityPhase): ForegroundToken | undefined {
  if (phase === "idle") return undefined;
  if (phase === "thinking") return "accent";
  if (phase === "working") return "mdLink";
  if (phase === "command") return "warning";
  return "thinkingMedium";
}

function scannerIntensity(cell: number, cells: number, tick: number): number {
  const leg = cells + DWELL_STEPS;
  const cycle = leg * 2;
  const step = ((tick % cycle) + cycle) % cycle;
  const forward = step < leg;
  const offset = forward ? step : step - leg;
  const direction = forward ? 1 : -1;
  if (offset < cells) {
    const head = forward ? offset : cells - 1 - offset;
    const behind = (head - cell) * direction;
    if (behind === 0) return 1;
    if (behind > 0) return 0.56 ** behind;
    return behind === -1 ? 0.22 : 0;
  }
  const edge = forward ? cells - 1 : 0;
  const behind = (edge - cell) * direction + (offset - cells + 1) * 0.85;
  return behind <= 0 ? 0 : Math.max(0, 0.9 * 0.56 ** behind);
}

function renderScanner(cells: number, tick: number, token: ForegroundToken, theme: Theme): string {
  const primary = theme.colors[token];
  const peak = blend(primary, theme.colors.text, 0.44);
  let output = "";
  for (let i = 0; i < cells; i += 1) {
    const intensity = scannerIntensity(i, cells, tick);
    const color =
      intensity >= 0.72
        ? blend(primary, peak, (intensity - 0.72) / 0.28)
        : blend(theme.colors.border, primary, Math.min(1, intensity * 1.15));
    output += theme.style("━", { fg: color });
  }
  return output;
}

function renderShimmer(text: string, tick: number, token: ForegroundToken, theme: Theme): string {
  const primary = theme.colors[token];
  const base = blend(theme.colors.muted, primary, 0.38);
  const highlight = blend(primary, theme.colors.text, 0.58);
  const graphemes = [...GRAPHEMES.segment(text)];
  const sweep = ((tick * 0.44) % (graphemes.length + 14)) - 4;
  return graphemes
    .map(({ segment }, index) => {
      const distance = index - sweep;
      const glow = Math.exp(-(distance * distance) / 5.5);
      return theme.style(segment, { fg: blend(base, highlight, glow) });
    })
    .join("");
}

interface ActivityLabel {
  readonly text: string;
  readonly elapsed: number;
  readonly token: ForegroundToken;
}

function describeActivity(
  phase: ActivePhase,
  snapshot: ActivitySnapshot,
  provider: string | undefined,
  now: number,
): ActivityLabel {
  const elapsed = snapshot.startedAt > 0 ? now - snapshot.startedAt : 0;
  const waited = snapshot.waitingSince === undefined ? 0 : now - snapshot.waitingSince;
  if (phase === "thinking" && waited >= WAIT_NOTICE_MS) {
    const target = provider === undefined ? "" : ` on ${provider}`;
    return { text: `waiting${target}`, elapsed: waited, token: "warning" };
  }
  const token = phaseRailToken(phase) ?? "accent";
  if (phase === "thinking") return { text: "thinking", elapsed, token };
  if (phase === "working") return { text: "writing", elapsed, token };
  if (phase === "command") return { text: "running", elapsed, token };
  const detail = snapshot.detail === undefined ? "" : ` ${snapshot.detail}`;
  return { text: `remembering${detail}`, elapsed, token };
}

export function renderActivityBorder(options: ActivityBorderOptions): string {
  const { width, theme, snapshot, tick, hiddenLineCount } = options;
  if (width <= 0) return "";
  const border = (text: string): string => theme.fg("border", text);
  const overflow = hiddenLineCount > 0 ? ` ${theme.fg("muted", `↑${hiddenLineCount}`)} ` : "";
  if (snapshot.phase === "idle") {
    const fill = Math.max(0, width - visibleWidth(overflow));
    return fit(overflow + border("─".repeat(fill)), width);
  }

  const now = options.now ?? Date.now();
  const label = describeActivity(snapshot.phase, snapshot, options.provider, now);
  const cells = width >= 34 ? 8 : 4;
  const left = `${renderScanner(cells, tick, label.token, theme)} ${renderShimmer(label.text, tick, label.token, theme)} `;
  const detach =
    options.detachable && snapshot.phase === "command" && label.elapsed >= DETACH_NOTICE_MS
      ? "ctrl+b  "
      : "";
  const rights = [`${detach}${clock(label.elapsed)}`, clock(label.elapsed)].map(
    (text) => `${overflow} ${theme.fg("dim", text)} ${border("─")}`,
  );
  const right = rights.find((text) => visibleWidth(left) + visibleWidth(text) + 1 <= width) ?? "";
  const fill = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
  return fit(left + border("─".repeat(fill)) + right, width);
}
