import { basename } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  effortMeter,
  fit,
  meter,
  shortModel,
  sparkline,
  spread,
  tokenCount,
  type Theme,
} from "./visuals.ts";

const GAP = "   ";
const SPARK_WIDTH = 8;
const METER_WIDE = 24;
const METER_NARROW = 10;
const QUIET_BRANCHES = new Set(["main", "master", "detached", "HEAD"]);

export interface ModelStatus {
  readonly tier: string | undefined;
  readonly fallback: number;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly warn: boolean;
  readonly fast: boolean;
}

export interface ContextStatus {
  readonly tokens: number | null;
  readonly window: number | undefined;
  readonly ratio: number | null;
  readonly shown: number;
}

export interface StatusLine {
  readonly context: ContextStatus;
  readonly profile: string | undefined;
  readonly cwd: string;
  readonly branch: string | null;
  readonly dream: "running" | "failed" | undefined;
  readonly notices: readonly string[];
  readonly rate: number | undefined;
  readonly rateSamples: readonly number[];
  readonly streaming: boolean;
  readonly cacheHitRatio: number | undefined;
  readonly cost: number;
  readonly model: ModelStatus;
}

function renderPlace(theme: Theme, status: StatusLine): string {
  const parts: string[] = [];
  if (status.profile !== undefined && !status.profile.startsWith("s-")) {
    parts.push(theme.bold(theme.fg("accent", status.profile)));
  }
  parts.push(theme.fg("text", basename(status.cwd) || "/"));
  if (status.branch !== null && status.branch.length > 0 && !QUIET_BRANCHES.has(status.branch)) {
    parts.push(theme.fg("success", ` ${status.branch}`));
  }
  if (status.dream === "running") parts.push(theme.fg("mdLink", "☾ dreaming"));
  if (status.dream === "failed") parts.push(theme.fg("error", "☾ dream failed"));
  return parts.join("  ");
}

function renderModel(theme: Theme, model: ModelStatus): string {
  const token = model.warn || model.fallback > 1 ? "warning" : "accent";
  const tier = model.tier === undefined ? "" : `${theme.fg("dim", model.tier)} `;
  const drop = model.fallback > 1 ? `${theme.fg("warning", `↓${model.fallback}`)} ` : "";
  const name =
    model.model === undefined ? "" : theme.bold(theme.fg(token, shortModel(model.model)));
  const fast = model.fast ? theme.fg("warning", " ⚡") : "";
  const effort = model.effort === undefined ? "" : ` ${effortMeter(theme, model.effort)}`;
  return `${tier}${drop}${name}${fast}${effort}`;
}

function measure(theme: Theme, value: string, unit: string, live = false): string {
  return `${theme.fg(live ? "accent" : "text", value)}${theme.fg("dim", ` ${unit}`)}`;
}

function renderRate(theme: Theme, status: StatusLine, withSparkline: boolean): string {
  const value =
    status.rate === undefined
      ? "–"
      : status.rate >= 10
        ? status.rate.toFixed(0)
        : status.rate.toFixed(1);
  const text = measure(theme, value, "tok/s", status.streaming);
  if (!withSparkline || status.rateSamples.length === 0) return text;
  return `${sparkline(theme, status.rateSamples, SPARK_WIDTH)} ${text}`;
}

function renderCache(theme: Theme, ratio: number | undefined): string {
  if (ratio === undefined) return measure(theme, "–", "CHR");
  const token = ratio >= 0.75 ? "success" : ratio >= 0.4 ? "warning" : "error";
  return `${theme.fg(token, `${Math.round(ratio * 100)}%`)}${theme.fg("dim", " CHR")}`;
}

function renderContext(theme: Theme, context: ContextStatus, width: number): string {
  const { tokens, window, ratio, shown } = context;
  const percent = (ratio ?? 0) * 100;
  const token = percent > 90 ? "error" : percent > 70 ? "warning" : "text";
  const value =
    ratio === null ? "–" : `${percent > 0 && percent < 1 ? "<1" : Math.round(percent)}%`;
  const used = tokens === null ? "–" : tokenCount(tokens);
  const amount = window === undefined ? "" : theme.fg("dim", ` ${used}/${tokenCount(window)}`);
  return `${theme.fg("dim", "ctx")} ${meter(theme, shown, width)} ${theme.fg(token, value)}${amount}`;
}

export function renderStatusLine(theme: Theme, status: StatusLine, width: number): string[] {
  if (width <= 0) return [];
  const margin = width >= 24 ? "  " : "";
  const inner = Math.max(1, width - margin.length * 2);
  const place = renderPlace(theme, status);
  const notices = status.notices.map((text) => theme.fg("warning", text)).join("  ");
  const model = renderModel(theme, status.model);
  const cost = theme.fg("text", `$${status.cost.toFixed(2)}`);
  const cache = renderCache(theme, status.cacheHitRatio);
  const context = (barWidth: number): string => renderContext(theme, status.context, barWidth);
  const join = (parts: readonly string[]): string =>
    parts.filter((part) => part.length > 0).join(GAP);
  const stats = (barWidth: number, withSparkline: boolean): string =>
    join([context(barWidth), renderRate(theme, status, withSparkline), cache, cost, model]);
  const left = join([place, notices]);

  const layouts = [stats(METER_WIDE, true), stats(METER_NARROW, true), stats(METER_NARROW, false)];
  const beside = (start: string): string | undefined =>
    layouts.find((right) => visibleWidth(start) + GAP.length + visibleWidth(right) <= inner);
  const single = beside(left);
  if (single !== undefined) return [`${margin}${spread(left, single, inner)}`];
  const quiet = beside(place);
  if (quiet !== undefined) {
    return [`${margin}${spread(place, quiet, inner)}`, `${margin}${fit(notices, inner)}`];
  }
  const usage = join([renderRate(theme, status, false), cache, cost]);
  const first = `${margin}${spread(left, model, inner)}`;
  const paired = spread(context(METER_NARROW), usage, inner);
  if (visibleWidth(context(METER_NARROW)) + GAP.length + visibleWidth(usage) <= inner) {
    return [first, `${margin}${paired}`];
  }
  return [first, ...[context(METER_NARROW), usage].map((row) => `${margin}${fit(row, inner)}`)];
}
