import { homedir } from "node:os";
import { sep } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fit, meter, shortModel, spread, tokenCount, type Theme } from "./visuals.ts";

const GAP = "   ";
const METER_WIDE = 10;
const METER_NARROW = 6;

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
  readonly dream: "running" | "failed" | undefined;
  readonly notices: readonly string[];
  readonly rate: number | undefined;
  readonly streaming: boolean;
  readonly cacheHitRatio: number | undefined;
  readonly cost: number;
  readonly model: ModelStatus;
}

function homeRelative(path: string): string {
  const home = homedir();
  if (path === home) return "~";
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

function pathForms(path: string): readonly [string, ...string[]] {
  const folders = path.split(sep);
  const last = folders.findLast((folder) => folder.length > 0) ?? path;
  const tails = folders.slice(1, -1).map((_, i) => ["…", ...folders.slice(i + 2)].join(sep));
  return [path, ...tails.filter((tail) => visibleWidth(tail) < visibleWidth(path)), last];
}

function cutStart(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const characters = Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment);
  while (characters.length > 0 && visibleWidth(`…${characters.join("")}`) > width) {
    characters.shift();
  }
  return width > 0 ? `…${characters.join("")}` : "";
}

function renderPlace(theme: Theme, status: StatusLine, path: string): string {
  const parts: string[] = [];
  if (status.profile !== undefined && !status.profile.startsWith("s-")) {
    parts.push(theme.bold(theme.fg("accent", status.profile)));
  }
  const last = path.lastIndexOf(sep, path.length - 2) + 1;
  parts.push(theme.fg("muted", path.slice(0, last)) + theme.fg("text", path.slice(last)));
  if (status.dream === "running") parts.push(theme.fg("mdLink", "☾ dreaming"));
  if (status.dream === "failed") parts.push(theme.fg("error", "☾ dream failed"));
  return parts.join("  ");
}

function wholePlace(theme: Theme, status: StatusLine, width: number): string | undefined {
  return pathForms(homeRelative(status.cwd))
    .map((form) => renderPlace(theme, status, form))
    .find((place) => visibleWidth(place) <= width);
}

function cutPlace(theme: Theme, status: StatusLine, width: number): string {
  const last = pathForms(homeRelative(status.cwd)).at(-1) ?? "";
  const extra = visibleWidth(renderPlace(theme, status, last)) - visibleWidth(last);
  return renderPlace(theme, status, cutStart(last, width - extra));
}

function renderModel(theme: Theme, model: ModelStatus): string {
  const token = model.warn || model.fallback > 1 ? "warning" : "accent";
  const tier = model.tier === undefined ? "" : `${theme.fg("dim", model.tier)} `;
  const drop = model.fallback > 1 ? `${theme.fg("warning", `↓${model.fallback}`)} ` : "";
  const name =
    model.model === undefined ? "" : theme.bold(theme.fg(token, shortModel(model.model)));
  const fast = model.fast ? theme.fg("warning", " ⚡") : "";
  const effort = model.effort === undefined ? "" : ` ${theme.fg("muted", model.effort)}`;
  return `${tier}${drop}${name}${fast}${effort}`;
}

function measure(theme: Theme, value: string, unit: string, live = false): string {
  return `${theme.fg(live ? "accent" : "text", value)}${theme.fg("dim", ` ${unit}`)}`;
}

function renderRate(theme: Theme, status: StatusLine): string {
  const value =
    status.rate === undefined
      ? "–"
      : status.rate >= 10
        ? status.rate.toFixed(0)
        : status.rate.toFixed(1);
  return measure(theme, value, "tok/s", status.streaming);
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
  const notices = status.notices.map((text) => theme.fg("warning", text)).join("  ");
  const model = renderModel(theme, status.model);
  const cost = theme.fg("text", `$${status.cost.toFixed(2)}`);
  const cache = renderCache(theme, status.cacheHitRatio);
  const context = (barWidth: number): string => renderContext(theme, status.context, barWidth);
  const join = (parts: readonly string[]): string =>
    parts.filter((part) => part.length > 0).join(GAP);
  const stats = (barWidth: number): string =>
    join([context(barWidth), renderRate(theme, status), cache, cost, model]);

  const forms = pathForms(homeRelative(status.cwd));
  const roomy = forms.slice(0, Math.max(1, forms.length - 2));
  const layouts = [stats(METER_WIDE), stats(METER_NARROW)];
  const beside = (extra: string): string | undefined => {
    for (const form of roomy) {
      const start = join([renderPlace(theme, status, form), extra]);
      const right = layouts.find(
        (layout) => visibleWidth(start) + GAP.length + visibleWidth(layout) <= inner,
      );
      if (right !== undefined) return spread(start, right, inner);
    }
    return undefined;
  };
  const single = beside(notices);
  if (single !== undefined) return [`${margin}${single}`];
  const quiet = beside("");
  if (quiet !== undefined) return [`${margin}${quiet}`, `${margin}${fit(notices, inner)}`];

  const shared = wholePlace(theme, status, inner - GAP.length - visibleWidth(model));
  const own = (): string => wholePlace(theme, status, inner) ?? cutPlace(theme, status, inner);
  const first =
    shared === undefined
      ? [fit(join([own(), notices]), inner), fit(model, inner)]
      : [spread(join([shared, notices]), model, inner)];
  const usage = join([renderRate(theme, status), cache, cost]);
  const meters = context(METER_NARROW);
  const second =
    visibleWidth(meters) + GAP.length + visibleWidth(usage) <= inner
      ? [spread(meters, usage, inner)]
      : [fit(meters, inner), fit(usage, inner)];
  return [...first, ...second].map((row) => `${margin}${row}`);
}
