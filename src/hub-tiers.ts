import {
  fuzzyFilter,
  Input,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { lineOf, SplitView, type HubTab, type Line, type ListRow, type Part } from "./hub-view.ts";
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

type Prompt =
  | { readonly kind: "name" | "description"; readonly input: Input }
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

const button = (theme: Theme, text: string, run: () => void): Part => ({
  text: theme.bg("selectedBg", theme.fg("accent", ` ${text} `)),
  run,
});

const icon = (theme: Theme, glyph: string, enabled: boolean, run: () => void): Part => ({
  text: theme.fg(enabled ? "accent" : "borderMuted", ` ${glyph} `),
  run: enabled ? run : undefined,
});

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

  const commit = (change: (doc: TiersDoc) => TiersDoc): boolean => {
    if (doc === undefined) return false;
    try {
      const next = change(doc);
      saveTiers(path, next);
      undo.push(doc);
      doc = next;
      notice = "";
      options.onSaved();
      return true;
    } catch (error) {
      notice = error instanceof Error ? error.message : String(error);
      return false;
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
    notice = "";
    rung = 0;
    view.select(view.index, names().length);
    options.onSaved();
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
    prompt = { kind: "description", input: textInput(text) };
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
    rung = target ?? rungs.length;
    setRungs(target === undefined ? [...rungs, picked] : rungs.with(target, picked));
  };

  const submitPrompt = (active: Prompt): void => {
    const text = active.input.getValue().trim();
    if (active.kind === "model") {
      const choice = matches(text)[active.index];
      if (choice !== undefined) pickModel(choice, active.rung);
      return;
    }
    if (active.kind === "description") {
      if (commit((value) => withDescription(value, tier(), text))) prompt = undefined;
      return;
    }
    if (!commit((value) => withNewTier(value, text, tier()))) return;
    view.select(names().indexOf(text), names().length);
    view.focus = "detail";
    rung = 0;
    openDescription();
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
      openPicker(rung);
    } else if (matchesKey(data, "a")) {
      openPicker(undefined);
    } else if (matchesKey(data, "d")) removeRung();
    else if (matchesKey(data, "e")) openDescription();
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
    else if (matchesKey(data, "n")) openName();
    else if (matchesKey(data, "d")) deleteTier();
    else if (matchesKey(data, "t")) commit((value) => withAutoToggled(value, tier()));
    else if (matchesKey(data, "e")) openDescription();
    else return false;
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

  const rungRow = (theme: Theme, entry: Rung, index: number, width: number): Line => {
    const { rungs, inherited } = chain();
    const active = view.focus === "detail" && index === rung;
    const on = (run: () => void) => (): void => {
      selectRung(index);
      run();
    };
    const named = width >= NARROW_DETAIL;
    const provider = width >= PROVIDER_DETAIL;
    const effortWidth = named ? EFFORT_NAME_WIDTH + 1 : 0;
    const fixed = 23 + effortWidth + (provider ? PROVIDER_WIDTH + 1 : 0);
    const modelWidth = Math.max(4, Math.min(26, width - fixed));
    const level = EFFORTS.indexOf(entry.effort);
    const effortName = named
      ? ` ${theme.fg(thinkingToken(entry.effort), pad(entry.effort, EFFORT_NAME_WIDTH))}`
      : "";
    const removable = !inherited && (rungs.length > 1 || scope !== undefined);
    const place = theme.fg(index === 0 ? "accent" : "dim", `${index + 1}`);
    const model = theme.fg("text", pad(shortModel(entry.model), modelWidth));
    const line = lineOf(
      {
        text: ` ${place}  `,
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
      icon(
        theme,
        "‹",
        level > 0,
        on(() => {
          changeEffort(-1);
        }),
      ),
      `${effortMeter(theme, entry.effort)}${effortName}`,
      icon(
        theme,
        "›",
        level < EFFORTS.length - 1,
        on(() => {
          changeEffort(1);
        }),
      ),
      icon(
        theme,
        "↑",
        index > 0,
        on(() => {
          moveRung(-1);
        }),
      ),
      icon(
        theme,
        "↓",
        index < rungs.length - 1,
        on(() => {
          moveRung(1);
        }),
      ),
      icon(theme, "✕", removable, on(removeRung)),
    );
    if (!active) return line;
    return { ...line, text: theme.bg("selectedBg", theme.bold(pad(line.text, width))) };
  };

  const noticeRows = (theme: Theme, width: number): readonly string[] =>
    notice.length > 0 ? ["", ...wrapTextWithAnsi(theme.fg("error", notice), width)] : [];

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
      description: `when to use ${tier()}`,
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
        lineOf(save, " ", cancel),
        ...noticeRows(theme, width),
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
        text: from + offset === active.index ? theme.bg("selectedBg", theme.bold(row)) : row,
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

  const tierButtons = (theme: Theme): Line => {
    if (deleting) {
      return lineOf(
        theme.fg("warning", `delete ${tier()}? `),
        button(theme, "keep", () => {
          deleting = false;
        }),
        " ",
        button(theme, "delete", deleteTier),
      );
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
    return lineOf(...buttons.flatMap((part, index) => (index === 0 ? [part] : [" ", part])));
  };

  const detail = (theme: Theme, width: number, height: number): readonly (string | Line)[] => {
    if (doc === undefined) return [theme.fg("error", notice)];
    if (prompt !== undefined) return promptRows(theme, prompt, width, height);
    const { rungs, inherited } = chain();
    const description = doc.tiers[tier()]?.description ?? "";
    const edit = theme.fg("accent", description.length > 0 ? "✎ edit" : "+ add description");
    const intro = wrapTextWithAnsi(
      [...(description.length > 0 ? [theme.fg("muted", description)] : []), edit].join(" "),
      width,
    );
    const quotas = quotaRows(theme, rungs, width);
    const title = theme.fg("accent", tier());
    return [
      spread(theme.bold(title), inherited ? theme.fg("dim", "same as base") : "", width),
      ...intro.map((text) => lineOf({ text, run: openDescription })),
      "",
      ...rungs.map((entry, index) => rungRow(theme, entry, index, width)),
      lineOf({
        text: theme.fg("accent", " +  add model"),
        run: () => {
          openPicker(undefined);
        },
      }),
      "",
      tierButtons(theme),
      ...noticeRows(theme, width),
      ...(quotas.length > 0 ? ["", ...quotas.map((row) => ` ${row}`)] : []),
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
        ...(doc === undefined
          ? []
          : [
              {
                text: lineOf({ text: pad(theme.fg("accent", " + new tier"), list), run: openName }),
                index: undefined,
              },
            ]),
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
      if (prompt?.kind === "model") return "↑↓ choose  ⏎ pick  esc";
      if (prompt !== undefined) return "⏎ save  esc";
      const scoped = (doc?.rules?.length ?? 0) > 0 ? "  s scope" : "";
      const undoKey = undo.length > 0 ? "  z undo" : "";
      return view.focus === "detail"
        ? `←→ effort  ⏎ model  a add  d remove  J/K order  e about${undoKey}  esc`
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
      if (prompt !== undefined) {
        if (event.type === "wheel") movePick(prompt, Math.sign(event.wheelDelta ?? 0));
        const { x, line } = view.detailPoint(event);
        if (line === 1 && x >= 0) prompt.input.handleMouse({ ...event, x, y: 0 });
      } else if (view.handleWheel(event, count)) return true;
      if (event.type !== "click") return prompt !== undefined;
      const typing = prompt !== undefined && prompt.kind !== "model";
      if (typing && view.detailPoint(event).x < 0) return true;
      const run = view.actionAt(event);
      if (run !== undefined) {
        if (run !== deleteTier) deleting = false;
        run();
        return true;
      }
      const hit = view.hit(event);
      if (hit === undefined) return false;
      if (hit !== view.index) rung = 0;
      deleting = false;
      prompt = undefined;
      notice = "";
      view.select(hit, count);
      view.focus = "list";
      return true;
    },
  };
}
