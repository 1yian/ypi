import {
  fuzzyFilter,
  matchesKey,
  wrapTextWithAnsi,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { SplitView, type HubTab, type ListRow } from "./hub-view.ts";
import {
  chainFor,
  EFFORTS,
  isAutoTier,
  loadTiers,
  readQuota,
  saveTiers,
  tiersPath,
  withAutoToggled,
  withChain,
  withDescription,
  withNewTier,
  withoutOverride,
  withoutTier,
  type Rung,
  type Scope,
  type TiersDoc,
} from "./tiers-doc.ts";
import {
  effortMeter,
  fit,
  pad,
  remainingBar,
  shortDuration,
  shortModel,
  spread,
  thinkingToken,
  type Theme,
} from "./visuals.ts";

const QUOTA_BAR_WIDTH = 16;
const NARROW_DETAIL = 52;
const NARROW_LIST = 30;

interface AvailableModel {
  readonly provider: string;
  readonly id: string;
}

export interface TiersTabOptions {
  readonly models: () => readonly AvailableModel[];
  readonly currentTier: () => string | undefined;
  readonly useTier: (name: string) => void;
  readonly editJson: (path: string) => void;
  readonly onSaved: () => void;
}

type Prompt =
  | { readonly kind: "name" | "description"; readonly label: string; text: string }
  | {
      readonly kind: "model";
      readonly rung: number;
      readonly adding: boolean;
      text: string;
      index: number;
    };

function modelChoices(doc: TiersDoc, models: readonly AvailableModel[]): readonly string[] {
  const groups = new Map(
    Object.entries(doc.accounts ?? {}).flatMap(([group, members]) =>
      members.map((member) => [member, group] as const),
    ),
  );
  const names = models
    .filter((model) => model.provider !== "tier")
    .map((model) => `${groups.get(model.provider) ?? model.provider}/${model.id}`);
  return [...new Set(names)].toSorted();
}

function resetText(resetAtMs: number): string {
  return `  resets ${shortDuration(resetAtMs - Date.now())}`;
}

function move<T>(items: readonly T[], from: number, to: number): readonly T[] {
  const next = [...items];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

export function createTiersTab(options: TiersTabOptions): HubTab {
  const view = new SplitView();
  const path = tiersPath();
  const undo: TiersDoc[] = [];
  let doc: TiersDoc | undefined;
  let notice = "";
  let scope: Scope;
  let rung = 0;
  let prompt: Prompt | undefined;
  let deleting = false;
  let rungLine = 0;

  try {
    doc = loadTiers(path);
    if (doc === undefined) notice = `no ${path}`;
  } catch (error) {
    notice = error instanceof Error ? error.message : String(error);
  }

  const names = (): readonly string[] => Object.keys(doc?.tiers ?? {});
  const current = options.currentTier();
  view.select(Math.max(0, names().indexOf(current ?? "")), Math.max(1, names().length));

  const tier = (): string => names()[view.index] ?? "";
  const chain = () =>
    doc === undefined ? { rungs: [], inherited: false } : chainFor(doc, scope, tier());

  const commit = (change: (doc: TiersDoc) => TiersDoc): void => {
    if (doc === undefined) return;
    try {
      const next = change(doc);
      saveTiers(path, next);
      undo.push(doc);
      doc = next;
      notice = "";
      options.onSaved();
    } catch (error) {
      notice = error instanceof Error ? error.message : String(error);
    }
  };

  const setRungs = (rungs: readonly Rung[]): void => {
    commit((value) => withChain(value, scope, tier(), rungs));
  };

  const undoLast = (): void => {
    const previous = undo.pop();
    if (previous === undefined) return;
    saveTiers(path, previous);
    doc = previous;
    view.select(view.index, names().length);
    options.onSaved();
  };

  const matches = (text: string): readonly string[] => {
    if (doc === undefined) return [];
    const choices = [...modelChoices(doc, options.models())];
    const exact = choices.filter((name) => name.includes(text.trim().toLowerCase()));
    return exact.length > 0 ? exact : fuzzyFilter(choices, text, (name) => name);
  };

  const pickModel = (active: Extract<Prompt, { kind: "model" }>): void => {
    const choice = matches(active.text)[active.index];
    if (choice === undefined) return;
    const slash = choice.indexOf("/");
    const { rungs } = chain();
    const picked: Rung = {
      provider: choice.slice(0, slash),
      model: choice.slice(slash + 1),
      effort: active.adding ? "medium" : (rungs[active.rung]?.effort ?? "medium"),
    };
    if (active.adding) {
      setRungs([...rungs, picked]);
      rung = rungs.length;
    } else {
      setRungs(rungs.with(active.rung, picked));
    }
  };

  const submitPrompt = (active: Prompt): void => {
    prompt = undefined;
    if (active.kind === "model") {
      pickModel(active);
      return;
    }
    const text = active.text.trim();
    if (active.kind === "description") {
      commit((value) => withDescription(value, tier(), text));
      return;
    }
    commit((value) => withNewTier(value, text, tier()));
    const created = names().indexOf(text);
    if (created !== -1) view.select(created, names().length);
  };

  const handlePrompt = (data: string, active: Prompt): boolean => {
    if (matchesKey(data, "escape")) prompt = undefined;
    else if (matchesKey(data, "return")) submitPrompt(active);
    else if (matchesKey(data, "backspace")) active.text = active.text.slice(0, -1);
    else if (active.kind === "model" && (matchesKey(data, "up") || matchesKey(data, "down"))) {
      const last = Math.max(0, matches(active.text).length - 1);
      const step = matchesKey(data, "up") ? -1 : 1;
      active.index = Math.max(0, Math.min(last, active.index + step));
      return true;
    } else {
      const typed = data
        .replaceAll("\u001B[200~", "")
        .replaceAll("\u001B[201~", "")
        .replaceAll(/\s+/gu, " ");
      if (typed.length === 0 || typed.includes("\u001B")) return true;
      active.text += typed;
    }
    if (active.kind === "model") active.index = 0;
    return true;
  };

  const changeEffort = (step: number): void => {
    const { rungs } = chain();
    const selected = rungs[rung];
    if (selected === undefined) return;
    const effort = EFFORTS[EFFORTS.indexOf(selected.effort) + step];
    if (effort === undefined) return;
    setRungs(rungs.with(rung, { ...selected, effort }));
  };

  const moveRung = (step: number): void => {
    const { rungs } = chain();
    const to = rung + step;
    if (to < 0 || to >= rungs.length) return;
    setRungs(move(rungs, rung, to));
    rung = to;
  };

  const removeRung = (): void => {
    const { rungs, inherited } = chain();
    if (inherited) return;
    if (rungs.length > 1) {
      setRungs(rungs.filter((_, index) => index !== rung));
      rung = Math.min(rung, rungs.length - 2);
    } else if (scope !== undefined) {
      const rule = scope;
      commit((value) => withoutOverride(value, rule, tier()));
    } else notice = "a tier needs one model";
  };

  const handleChain = (data: string): boolean => {
    const { rungs } = chain();
    if (matchesKey(data, "escape")) view.focus = "list";
    else if (matchesKey(data, "shift+up") || data === "K") moveRung(-1);
    else if (matchesKey(data, "shift+down") || data === "J") moveRung(1);
    else if (matchesKey(data, "up")) rung = Math.max(0, rung - 1);
    else if (matchesKey(data, "down")) rung = Math.min(rungs.length - 1, rung + 1);
    else if (matchesKey(data, "left")) changeEffort(-1);
    else if (matchesKey(data, "right")) changeEffort(1);
    else if (matchesKey(data, "return")) {
      prompt = { kind: "model", rung, adding: false, text: "", index: 0 };
    } else if (matchesKey(data, "a")) {
      prompt = { kind: "model", rung, adding: true, text: "", index: 0 };
    } else if (matchesKey(data, "d")) removeRung();
    else return false;
    return true;
  };

  const deleteTier = (): void => {
    if (!deleting) {
      deleting = true;
      return;
    }
    deleting = false;
    commit((value) => withoutTier(value, tier()));
    view.select(view.index, names().length);
  };

  const handleList = (data: string): boolean => {
    if (matchesKey(data, "up")) view.select(view.index - 1, names().length);
    else if (matchesKey(data, "down")) view.select(view.index + 1, names().length);
    else if (matchesKey(data, "return") || matchesKey(data, "right")) {
      view.focus = "detail";
      rung = 0;
    } else if (matchesKey(data, "u")) options.useTier(tier());
    else if (matchesKey(data, "n")) prompt = { kind: "name", label: "name", text: "" };
    else if (matchesKey(data, "d")) deleteTier();
    else if (matchesKey(data, "t")) commit((value) => withAutoToggled(value, tier()));
    else if (matchesKey(data, "e")) {
      const text = doc?.tiers[tier()]?.description ?? "";
      prompt = { kind: "description", label: "for", text };
    } else return false;
    return true;
  };

  const handleShared = (data: string): boolean => {
    if (matchesKey(data, "z")) undoLast();
    else if (matchesKey(data, "j")) options.editJson(path);
    else if (matchesKey(data, "s")) {
      const count = doc?.rules?.length ?? 0;
      const next = scope === undefined ? 0 : scope + 1;
      scope = next < count ? next : undefined;
      rung = 0;
    } else return false;
    return true;
  };

  const quotaRows = (theme: Theme, rungs: readonly Rung[], width: number): readonly string[] => {
    const active = doc;
    if (active === undefined) return [];
    const providers = [
      ...new Set(rungs.flatMap((entry) => active.accounts?.[entry.provider] ?? [entry.provider])),
    ];
    const quotas = providers
      .map((provider) => readQuota(active, provider))
      .filter((quota) => quota !== undefined);
    const nameWidth = Math.max(0, ...quotas.map((quota) => quota.provider.length));
    return quotas.map((quota) => {
      const left = Math.round(quota.remaining);
      const reset =
        quota.resetAtMs === undefined || width < NARROW_DETAIL
          ? ""
          : theme.fg("dim", resetText(quota.resetAtMs));
      const barWidth = Math.min(QUOTA_BAR_WIDTH, width - nameWidth - 10);
      const bar = remainingBar(theme, left, barWidth);
      const amount = theme.fg("text", `${left}%`.padStart(4));
      return `${theme.fg("muted", quota.provider.padEnd(nameWidth))}  ${bar} ${amount}${reset}`;
    });
  };

  const rungRow = (theme: Theme, entry: Rung, index: number, width: number): string => {
    const active = view.focus === "detail" && index === rung;
    const place = theme.fg(index === 0 ? "accent" : "dim", `${index + 1}`);
    const narrow = width < NARROW_DETAIL;
    const modelWidth = narrow ? width - 10 : Math.min(26, width - 32);
    const model = theme.fg("text", pad(shortModel(entry.model), modelWidth));
    if (narrow) {
      const row = pad(` ${place}  ${model} ${effortMeter(theme, entry.effort)}`, width);
      return active ? theme.bg("selectedBg", theme.bold(row)) : row;
    }
    const provider = theme.fg("dim", pad(entry.provider, 14));
    const effort = `${effortMeter(theme, entry.effort)} ${theme.fg(thinkingToken(entry.effort), entry.effort)}`;
    const row = pad(` ${place}  ${model} ${provider} ${effort}`, width);
    return active ? theme.bg("selectedBg", theme.bold(row)) : row;
  };

  const pickerRows = (theme: Theme, width: number, height: number): readonly string[] => {
    if (prompt?.kind !== "model") return [];
    const { text, index: selected } = prompt;
    const found = matches(text);
    const middle = selected - Math.floor(height / 2);
    const from = Math.max(0, Math.min(middle, found.length - height));
    return [
      `${theme.fg("accent", "/")}${theme.fg("text", text)}${theme.fg("accent", "▏")}`,
      "",
      ...found.slice(from, from + height).map((name, index) => {
        const slash = name.indexOf("/");
        const modelName = shortModel(name.slice(slash + 1));
        const row = spread(
          ` ${theme.fg("text", modelName)}`,
          `${theme.fg("dim", name.slice(0, slash))} `,
          width,
        );
        return from + index === selected ? theme.bg("selectedBg", theme.bold(row)) : row;
      }),
    ];
  };

  const detail = (theme: Theme, width: number, height: number): readonly string[] => {
    if (doc === undefined) return [theme.fg("error", notice)];
    if (prompt?.kind === "model") return pickerRows(theme, width, height - 2);
    const { rungs, inherited } = chain();
    const promptLine = [
      theme.fg("accent", `${prompt?.label ?? ""} `),
      theme.fg("text", prompt?.text ?? ""),
      theme.fg("accent", "▏"),
    ].join("");
    const description = prompt === undefined ? (doc.tiers[tier()]?.description ?? "") : promptLine;
    const intro = wrapTextWithAnsi(theme.fg("muted", description), width);
    const tags = [
      isAutoTier(doc, tier()) ? theme.fg("mdLink", "auto") : "",
      inherited ? theme.fg("dim", "same as base") : "",
    ].filter((tag) => tag.length > 0);
    rungLine = intro.length + 2;
    const quotas = quotaRows(theme, rungs, width);
    const heading = theme.fg("accent", tier());
    return [
      spread(theme.bold(heading), tags.join("  "), width),
      ...intro,
      "",
      ...rungs.map((entry, index) => rungRow(theme, entry, index, width)),
      ...(quotas.length > 0 ? ["", ...quotas.map((row) => ` ${row}`)] : []),
      ...(notice.length > 0 ? ["", theme.fg("error", notice)] : []),
    ];
  };

  return {
    id: "tiers",
    label: "⇅ tiers",
    render(theme, width, height) {
      const { list, detail: detailWidth } = SplitView.widths(width);
      const active = options.currentTier();
      const scopes = ["base", ...(doc?.rules ?? []).map((rule, i) => rule.name ?? `rule ${i + 1}`)];
      const chosen = scope === undefined ? 0 : scope + 1;
      const scopeRow = scopes
        .map((name, index) =>
          index === chosen ? theme.bold(theme.fg("accent", name)) : theme.fg("dim", name),
        )
        .join("  ");
      const rows: ListRow[] = [
        ...(scopes.length > 1
          ? [
              { text: ` ${scopeRow}`, index: undefined },
              { text: "", index: undefined },
            ]
          : []),
        ...names().map((name, index) => {
          const first = doc === undefined ? undefined : chainFor(doc, scope, name).rungs[0];
          const mark = name === active ? theme.fg("success", "●") : " ";
          const lead =
            first === undefined || list < NARROW_LIST
              ? ""
              : theme.fg("dim", `${shortModel(first.model)} `);
          return { text: spread(` ${mark} ${theme.fg("text", name)}`, lead, list), index };
        }),
      ];
      return view.render(
        theme,
        { rows, detail: detail(theme, detailWidth, height) },
        width,
        height,
      );
    },
    keys(theme) {
      if (deleting) return theme.fg("warning", `d again to delete ${tier()}`);
      if (prompt?.kind === "model") return "⏎ pick  esc";
      if (prompt !== undefined) return "⏎ save  esc";
      const scoped = (doc?.rules?.length ?? 0) > 0 ? "  s scope" : "";
      const undoKey = undo.length > 0 ? "  z undo" : "";
      return view.focus === "detail"
        ? `←→ effort  ⏎ model  a add  d remove  J/K order${undoKey}  esc`
        : fit(
            `⏎ edit  u use  n new  e about  t auto  d delete${scoped}  j json${undoKey}  esc`,
            90,
          );
    },
    handleInput(data) {
      if (prompt !== undefined) return handlePrompt(data, prompt);
      if (doc === undefined) return false;
      if (deleting && !matchesKey(data, "d")) {
        deleting = false;
        return true;
      }
      return (view.focus === "detail" ? handleChain(data) : handleList(data)) || handleShared(data);
    },
    handleMouse(event: TuiMouseEvent) {
      const count = names().length;
      if (view.handleWheel(event, count)) return true;
      if (event.type !== "click" || prompt !== undefined) return false;
      const hit = view.hit(event);
      if (hit !== undefined) {
        view.select(hit, count);
        view.focus = "list";
        return true;
      }
      const row = event.y + view.scroll - rungLine;
      if (row < 0 || row >= chain().rungs.length) return false;
      view.focus = "detail";
      rung = row;
      return true;
    },
  };
}
