import { existsSync, readFileSync } from "node:fs";
import {
  fuzzyFilter,
  Input,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  button,
  errorMessage,
  flow,
  lineOf,
  SplitView,
  type HubTab,
  type Line,
  type ListRow,
  type Part,
  type SplitContent,
} from "./hub-view.ts";
import {
  chainFor,
  checkedTiersText,
  checkNewTierName,
  EFFORTS,
  hasTier,
  isAutoTier,
  parseTiers,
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
  highlight,
  pad,
  remainingBar,
  shortDuration,
  shortModel,
  spread,
  type Theme,
} from "./visuals.ts";

const QUOTA_BAR_WIDTH = 16;
const MIN_QUOTA_BAR_WIDTH = 4;
const TIGHT_DETAIL = 34;
const NARROW_DETAIL = 52;
const NARROW_LIST = 30;
const PROVIDER_DETAIL = 66;
const PROVIDER_WIDTH = 14;
const EFFORT_NAME_WIDTH = 7;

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

type DetailContent = Omit<SplitContent, "rows" | "notice">;

type Prompt =
  | { readonly kind: "name"; readonly input: Input }
  | {
      readonly kind: "description";
      readonly tier: string;
      readonly copyOf: string | undefined;
      readonly input: Input;
    }
  | {
      readonly kind: "model";
      readonly rung: number | undefined;
      readonly input: Input;
      index: number;
    };

function textInput(text: string): Input {
  const input = new Input();
  input.focused = true;
  if (text.length > 0) input.handleInput(`\u001B[200~${text}\u001B[201~`);
  return input;
}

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

const icon = (theme: Theme, glyph: string, enabled: boolean, run: () => void): Part => ({
  text: theme.fg(enabled ? "accent" : "borderMuted", glyph),
  run: enabled ? run : undefined,
});

function resetText(resetAtMs: number): string {
  return `  resets ${shortDuration(resetAtMs - Date.now())}`;
}

const later =
  (run: (value: number) => void, value: number): (() => void) =>
  () => {
    run(value);
  };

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
  let source: string | undefined;
  let doc: TiersDoc | undefined;
  let notice = "";
  let scope: Scope;
  let rung = 0;
  let prompt: Prompt | undefined;
  let deleting = false;

  const names = (): readonly string[] => Object.keys(doc?.tiers ?? {});
  const tier = (): string => names()[view.index] ?? "";
  const chain = () =>
    doc === undefined ? { rungs: [], inherited: false } : chainFor(doc, scope, tier());

  const selectTier = (index: number): void => {
    view.select(index, Math.max(1, names().length));
    rung = 0;
    deleting = false;
    notice = "";
  };

  const selectNamed = (name: string): void => {
    const index = names().indexOf(name);
    selectTier(index === -1 ? view.index : index);
  };

  const survivesReload = (open: Prompt | undefined): boolean => {
    if (open === undefined || open.kind === "model" || doc === undefined) return false;
    return open.kind === "name" || hasTier(doc, open.copyOf ?? open.tier);
  };

  const reloadIfChanged = (): boolean => {
    let text = "";
    let next: TiersDoc | undefined;
    let problem = "";
    try {
      text = readFileSync(path, "utf8");
      if (text !== source) next = parseTiers(text);
    } catch (error) {
      problem = existsSync(path) ? errorMessage(error) : `no ${path}`;
    }
    if (text === source) return false;
    const selected = tier();
    source = text;
    doc = next;
    undo.length = 0;
    if (scope !== undefined && doc?.rules?.[scope] === undefined) scope = undefined;
    if (!survivesReload(prompt)) prompt = undefined;
    selectNamed(selected);
    notice = problem;
    return true;
  };

  reloadIfChanged();
  if (doc !== undefined) selectNamed(options.currentTier() ?? "");

  const write = (change: (doc: TiersDoc) => TiersDoc): boolean => {
    if (reloadIfChanged()) {
      notice = "tiers.json was changed somewhere else, check it and try again";
      return false;
    }
    if (doc === undefined) return false;
    try {
      source = saveTiers(path, change(doc), options.currentTier());
      doc = parseTiers(source);
      notice = "";
      options.onSaved();
      return true;
    } catch (error) {
      notice = errorMessage(error);
      return false;
    }
  };

  const commit = (change: (doc: TiersDoc) => TiersDoc): boolean => {
    const before = doc;
    if (before === undefined || !write(change)) return false;
    undo.push(before);
    return true;
  };

  const setRungs = (rungs: readonly Rung[]): boolean =>
    commit((value) => withChain(value, scope, tier(), rungs));

  const undoLast = (): void => {
    const previous = undo.at(-1);
    const selected = tier();
    if (previous === undefined || !write(() => previous)) return;
    undo.pop();
    selectNamed(selected);
  };

  const matches = (text: string): readonly string[] => {
    if (doc === undefined) return [];
    const choices = [...modelChoices(doc, options.models())];
    const exact = choices.filter((name) => name.includes(text.trim().toLowerCase()));
    return exact.length > 0 ? exact : fuzzyFilter(choices, text, (name) => name);
  };

  const openName = (): void => {
    notice = "";
    view.scroll = 0;
    prompt = { kind: "name", input: textInput("") };
  };

  const openDescription = (): void => {
    notice = "";
    view.scroll = 0;
    const text = doc?.tiers[tier()]?.description ?? "";
    prompt = { kind: "description", tier: tier(), copyOf: undefined, input: textInput(text) };
  };

  const openPicker = (target: number | undefined): void => {
    notice = "";
    view.scroll = 0;
    view.focus = "detail";
    prompt = { kind: "model", rung: target, input: textInput(""), index: 0 };
  };

  const cancelPrompt = (): void => {
    prompt = undefined;
    notice = "";
  };

  const pickModel = (choice: string, target: number | undefined): void => {
    prompt = undefined;
    const slash = choice.indexOf("/");
    const { rungs } = chain();
    const replaced = target === undefined ? undefined : rungs[target];
    const picked: Rung = {
      provider: choice.slice(0, slash),
      model: choice.slice(slash + 1),
      effort: replaced?.effort ?? "medium",
    };
    const next = target === undefined ? [...rungs, picked] : rungs.with(target, picked);
    if (setRungs(next)) rung = target ?? rungs.length;
  };

  const submitPrompt = (active: Prompt): void => {
    const text = active.input.getValue().trim();
    if (active.kind === "model") {
      const choice = matches(text)[active.index];
      if (choice !== undefined) pickModel(choice, active.rung);
      return;
    }
    if (active.kind === "name") {
      if (doc === undefined) return;
      try {
        checkNewTierName(doc, text);
        prompt = { kind: "description", tier: text, copyOf: tier(), input: textInput("") };
        notice = "";
      } catch (error) {
        notice = errorMessage(error);
      }
      return;
    }
    const { tier: name, copyOf } = active;
    const saved = commit((value) =>
      copyOf === undefined
        ? withDescription(value, name, text)
        : withNewTier(value, name, copyOf, text),
    );
    if (!saved) return;
    prompt = undefined;
    if (copyOf === undefined) return;
    selectNamed(name);
    view.focus = "detail";
  };

  const movePick = (active: Prompt, step: number): void => {
    if (active.kind !== "model") return;
    const last = Math.max(0, matches(active.input.getValue()).length - 1);
    active.index = Math.max(0, Math.min(last, active.index + step));
  };

  const handlePrompt = (data: string, active: Prompt): boolean => {
    if (matchesKey(data, "ctrl+c")) return false;
    if (matchesKey(data, "escape")) cancelPrompt();
    else if (matchesKey(data, "return")) submitPrompt(active);
    else if (matchesKey(data, "up")) movePick(active, -1);
    else if (matchesKey(data, "down")) movePick(active, 1);
    else {
      const before = active.input.getValue();
      active.input.handleInput(data);
      if (active.input.getValue() === before) return true;
      notice = "";
      if (active.kind === "model") active.index = 0;
    }
    return true;
  };

  const selectRung = (index: number): void => {
    view.focus = "detail";
    rung = index;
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
    if (setRungs(move(rungs, rung, to))) rung = to;
  };

  const removeRung = (): void => {
    const { rungs, inherited } = chain();
    if (inherited) return;
    if (rungs.length > 1) {
      const kept = rungs.filter((_, index) => index !== rung);
      if (setRungs(kept)) rung = Math.min(rung, kept.length - 1);
    } else if (scope !== undefined) {
      const rule = scope;
      commit((value) => withoutOverride(value, rule, tier()));
    } else notice = "a tier needs one model";
  };

  const rungEdit = (data: string): (() => void) | undefined => {
    if (matchesKey(data, "shift+up") || data === "K") return later(moveRung, -1);
    if (matchesKey(data, "shift+down") || data === "J") return later(moveRung, 1);
    if (matchesKey(data, "left")) return later(changeEffort, -1);
    if (matchesKey(data, "right")) return later(changeEffort, 1);
    if (matchesKey(data, "return")) return later(openPicker, rung);
    return matchesKey(data, "d") ? removeRung : undefined;
  };

  const handleChain = (data: string): boolean => {
    const { length } = chain().rungs;
    if (matchesKey(data, "escape")) view.focus = "list";
    else if (matchesKey(data, "up")) rung = view.movePick(rung, -1, length);
    else if (matchesKey(data, "down")) rung = view.movePick(rung, 1, length);
    else if (matchesKey(data, "a")) openPicker(undefined);
    else if (matchesKey(data, "e")) openDescription();
    else {
      const edit = rungEdit(data);
      if (edit === undefined) return false;
      if (!view.revealPick()) edit();
    }
    return true;
  };

  const deleteTier = (): void => {
    if (doc === undefined) return;
    if (deleting) {
      deleting = false;
      if (commit((value) => withoutTier(value, tier()))) selectTier(view.index);
      return;
    }
    try {
      checkedTiersText(withoutTier(doc, tier()), options.currentTier());
      deleting = true;
    } catch (error) {
      notice = errorMessage(error);
    }
  };

  const handleList = (data: string): boolean => {
    if (matchesKey(data, "up")) selectTier(view.index - 1);
    else if (matchesKey(data, "down")) selectTier(view.index + 1);
    else if (matchesKey(data, "return") || matchesKey(data, "right")) {
      view.focus = "detail";
      rung = 0;
    } else if (matchesKey(data, "u")) options.useTier(tier());
    else if (matchesKey(data, "n")) openName();
    else if (matchesKey(data, "d")) deleteTier();
    else if (matchesKey(data, "t")) commit((value) => withAutoToggled(value, tier()));
    else if (matchesKey(data, "e")) openDescription();
    else return false;
    return true;
  };

  const editJson = (): void => {
    options.editJson(path);
  };

  const handleShared = (data: string): boolean => {
    if (matchesKey(data, "z")) undoLast();
    else if (matchesKey(data, "j")) editJson();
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
      const name = theme.fg("muted", quota.provider.padEnd(nameWidth));
      const amount = theme.fg("text", `${left}%`.padStart(4));
      const barWidth = Math.min(QUOTA_BAR_WIDTH, width - nameWidth - 10);
      if (barWidth < MIN_QUOTA_BAR_WIDTH) return spread(name, amount, width - 1);
      return `${name}  ${remainingBar(theme, left, barWidth)} ${amount}${reset}`;
    });
  };

  const rungRow = (theme: Theme, entry: Rung, index: number, width: number): Line => {
    const { rungs, inherited } = chain();
    const active = view.focus === "detail" && index === rung;
    const on = (run: () => void) => (): void => {
      selectRung(index);
      run();
    };
    const provider = width >= PROVIDER_DETAIL;
    const gap = width < TIGHT_DETAIL ? "" : " ";
    const effortWidth =
      width >= NARROW_DETAIL
        ? EFFORT_NAME_WIDTH
        : Math.max(...rungs.map((other) => other.effort.length));
    const fixed = 11 + effortWidth + 8 * gap.length + (provider ? PROVIDER_WIDTH + 1 : 0);
    const modelWidth = Math.max(4, Math.min(26, width - fixed));
    const level = EFFORTS.indexOf(entry.effort);
    const lead = Math.floor((effortWidth - entry.effort.length) / 2);
    const centeredEffort = `${" ".repeat(Math.max(0, lead))}${entry.effort}`;
    const removable = !inherited && (rungs.length > 1 || scope !== undefined);
    const place = theme.fg(index === 0 ? "accent" : "dim", `${index + 1}`.padEnd(2));
    const model = theme.fg("text", pad(shortModel(entry.model), modelWidth));
    const line = lineOf(
      {
        text: ` ${place} `,
        run: () => {
          selectRung(index);
        },
      },
      {
        text: [
          model,
          provider ? ` ${theme.fg("dim", pad(entry.provider, PROVIDER_WIDTH))}` : "",
        ].join(""),
        run: on(() => {
          openPicker(index);
        }),
      },
      " ",
      icon(
        theme,
        `‹${gap}`,
        level > 0,
        on(() => {
          changeEffort(-1);
        }),
      ),
      theme.fg("muted", pad(centeredEffort, effortWidth)),
      icon(
        theme,
        `${gap}›${gap}`,
        level < EFFORTS.length - 1,
        on(() => {
          changeEffort(1);
        }),
      ),
      icon(
        theme,
        ` ↑${gap}`,
        index > 0,
        on(() => {
          moveRung(-1);
        }),
      ),
      icon(
        theme,
        `${gap}↓${gap}`,
        index < rungs.length - 1,
        on(() => {
          moveRung(1);
        }),
      ),
      icon(theme, `${gap}✕${gap}`, removable, on(removeRung)),
    );
    if (!active) return line;
    return { ...line, text: highlight(theme, theme.bold(pad(line.text, width))) };
  };

  const promptRows = (
    theme: Theme,
    active: Prompt,
    width: number,
    height: number,
  ): readonly (string | Line)[] => {
    const cancel = button(theme, "cancel", cancelPrompt);
    const text = active.input.getValue();
    const titles = {
      name: "new tier",
      description: active.kind === "description" ? `when to use ${active.tier}` : "",
      model: active.kind === "model" && active.rung !== undefined ? "swap model" : "add model",
    };
    const head = [
      theme.bold(theme.fg("accent", titles[active.kind])),
      active.input.render(width)[0] ?? "",
      "",
    ];
    if (active.kind !== "model") {
      const hint = active.kind === "name" ? `starts with the models in ${tier()}` : text;
      const save = button(theme, active.kind === "name" ? "create" : "save", () => {
        submitPrompt(active);
      });
      const more = active.kind === "name" || visibleWidth(text) > width - 3;
      return [
        ...head,
        ...(more ? [...wrapTextWithAnsi(theme.fg("muted", hint), width), ""] : []),
        ...flow([save, cancel], width),
      ];
    }
    const found = matches(text);
    const room = Math.max(1, height - 5);
    const middle = active.index - Math.floor(room / 2);
    const from = Math.max(0, Math.min(middle, found.length - room));
    const choices = found.slice(from, from + room).map((name, offset) => {
      const slash = name.indexOf("/");
      const model = shortModel(name.slice(slash + 1));
      const row = spread(
        ` ${theme.fg("text", model)}`,
        `${theme.fg("dim", name.slice(0, slash))} `,
        width,
      );
      return lineOf({
        text: from + offset === active.index ? highlight(theme, theme.bold(row)) : row,
        run: () => {
          pickModel(name, active.rung);
        },
      });
    });
    return [
      ...head,
      ...(choices.length > 0 ? choices : [theme.fg("dim", " no match")]),
      "",
      lineOf(cancel),
    ];
  };

  const tierButtons = (theme: Theme, width: number): readonly Line[] => {
    if (deleting) {
      const keep = button(theme, "keep", () => {
        deleting = false;
      });
      const question = { text: theme.fg("warning", `delete ${tier()}?`) };
      return flow([question, keep, button(theme, "delete", deleteTier)], width);
    }
    const auto = doc !== undefined && isAutoTier(doc, tier());
    const buttons = [
      button(theme, "use", () => {
        options.useTier(tier());
      }),
      ...(doc?.auto === undefined
        ? []
        : [
            button(theme, auto ? "auto: on" : "auto: off", () => {
              commit((value) => withAutoToggled(value, tier()));
            }),
          ]),
      button(theme, "delete", deleteTier),
      ...(undo.length > 0 ? [button(theme, "undo", undoLast)] : []),
    ];
    return flow(buttons, width);
  };

  const detail = (theme: Theme, width: number, height: number): DetailContent => {
    if (doc === undefined) return { detail: [] };
    if (prompt !== undefined) {
      return { detail: promptRows(theme, prompt, width, height), prompting: true };
    }
    const { rungs, inherited } = chain();
    const description = doc.tiers[tier()]?.description ?? "";
    const edit = theme.fg(
      "accent",
      description.length > 0 ? "✎\u00A0edit" : "+\u00A0add\u00A0description",
    );
    const intro = wrapTextWithAnsi(
      [...(description.length > 0 ? [theme.fg("muted", description)] : []), edit].join(" "),
      width,
    );
    const quotas = quotaRows(theme, rungs, width);
    const title = theme.fg("accent", tier());
    const head = [
      spread(theme.bold(title), inherited ? theme.fg("dim", "same as base") : "", width),
      ...intro.map((text) => lineOf({ text, run: openDescription })),
      "",
    ];
    return {
      picked: view.focus === "detail" ? head.length + rung : undefined,
      detail: [
        ...head,
        ...rungs.map((entry, index) => rungRow(theme, entry, index, width)),
        lineOf({
          text: theme.fg("accent", " +  add model"),
          run: () => {
            openPicker(undefined);
          },
        }),
        "",
        ...tierButtons(theme, width),
        ...(quotas.length > 0 ? ["", ...quotas.map((row) => ` ${row}`)] : []),
      ],
    };
  };

  return {
    id: "tiers",
    label: "⇅ tiers",
    render(theme, width, height) {
      reloadIfChanged();
      const { list, detail: detailWidth } = SplitView.widths(width);
      const active = options.currentTier();
      const scopes = ["base", ...(doc?.rules ?? []).map((rule, i) => rule.name ?? `rule ${i + 1}`)];
      const chosen = scope === undefined ? 0 : scope + 1;
      const scopeLine = lineOf(
        " ",
        ...scopes.map((name, index) => ({
          text: `${index === chosen ? theme.bold(theme.fg("accent", name)) : theme.fg("dim", name)}  `,
          run: () => {
            scope = index === 0 ? undefined : index - 1;
            rung = 0;
          },
        })),
      );
      const rows: ListRow[] = [
        ...(scopes.length > 1
          ? [
              { text: scopeLine, index: undefined },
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
        {
          text:
            doc === undefined
              ? lineOf(" ", button(theme, "edit json", editJson))
              : lineOf({ text: pad(theme.fg("accent", " + new tier"), list), run: openName }),
          index: undefined,
        },
      ];
      return view.render(
        theme,
        { rows, notice, ...detail(theme, detailWidth, height) },
        width,
        height,
      );
    },
    keys(theme) {
      if (doc === undefined) return "j json  esc";
      if (deleting) return theme.fg("warning", `d again to delete ${tier()}`);
      if (prompt?.kind === "model") return "↑↓ choose  ⏎ pick  esc";
      if (prompt !== undefined) return "⏎ save  esc";
      const scoped = (doc?.rules?.length ?? 0) > 0 ? "  s scope" : "";
      const undoKey = undo.length > 0 ? "  z undo" : "";
      return view.focus === "detail"
        ? `←→ effort  ⏎ model  a add  d remove  J/K order  e about${undoKey}  esc`
        : `⏎ edit  u use  n new  e about  t auto  d delete${scoped}  j json${undoKey}  esc`;
    },
    handleInput(data) {
      if (prompt !== undefined) return handlePrompt(data, prompt);
      if (doc === undefined) {
        if (!matchesKey(data, "j")) return false;
        editJson();
        return true;
      }
      notice = "";
      if (deleting) {
        if (matchesKey(data, "d")) deleteTier();
        else deleting = false;
        return true;
      }
      return (view.focus === "detail" ? handleChain(data) : handleList(data)) || handleShared(data);
    },
    handleMouse(event: TuiMouseEvent) {
      const point = view.detailPoint(event);
      if (prompt !== undefined) {
        if (event.type === "wheel") movePick(prompt, Math.sign(event.wheelDelta ?? 0));
        if (point?.line === 1) prompt.input.handleMouse({ ...event, x: point.x, y: 0 });
      } else if (view.handleWheel(event, selectTier)) return true;
      if (event.type !== "click") return prompt !== undefined;
      if (prompt !== undefined && prompt.kind !== "model" && point === undefined) return true;
      const run = view.actionAt(event);
      if (run !== undefined) {
        if (run !== deleteTier) deleting = false;
        notice = "";
        run();
        return true;
      }
      const hit = view.hit(event);
      if (hit === undefined) return false;
      prompt = undefined;
      selectTier(hit);
      view.openClicked();
      return true;
    },
  };
}
