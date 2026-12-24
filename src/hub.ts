import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  AutocompleteProviderFactory,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { parseTasksStateEvent, TASKS_STATE_EVENT } from "./async-bash-ui.ts";
import { resolveMemoryHome } from "./config.ts";
import { readDreamIndicator, writePrivateFileAtomic } from "./dream-store.ts";
import { spawnDreamWorker } from "./dream-worker.ts";
import { createDreamsTab } from "./hub-dreams.ts";
import { createMemoryTab } from "./hub-memory.ts";
import { createTiersTab, type TiersTabOptions } from "./hub-tiers.ts";
import { errorMessage, lineOf, type HubTab, type Line } from "./hub-view.ts";
import {
  hasTier,
  loadTiers,
  parseTiers,
  saveTiers,
  tiersPath,
  type TiersDoc,
} from "./tiers-doc.ts";
import { renderPanel, type Theme } from "./visuals.ts";

const TAB_IDS = ["dreams", "memory", "tiers"] as const;
type TabId = (typeof TAB_IDS)[number];
const TICK_MS = 250;
const TAB_GAP = "   ";
const TITLE_LEFT = 3;
const MIN_WIDTH = 24;
const MIN_BODY_HEIGHT = 5;

type HubExit =
  | { readonly kind: "close" }
  | { readonly kind: "edit"; readonly tab: TabId; readonly path: string };

class Hub implements Component {
  public readonly capturesViewportInput = true;
  private readonly tabs: readonly HubTab[];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly close: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private active: number;
  private title: Line = lineOf();
  private fits = true;

  public constructor(
    tabs: readonly HubTab[],
    active: number,
    tui: TUI,
    theme: Theme,
    close: () => void,
  ) {
    this.tabs = tabs;
    this.active = active;
    this.tui = tui;
    this.theme = theme;
    this.close = close;
    this.timer = setInterval(() => {
      tui.requestRender();
    }, TICK_MS);
    this.timer.unref();
  }

  public show(id: TabId): void {
    this.active = TAB_IDS.indexOf(id);
  }

  public dispose(): void {
    clearInterval(this.timer);
  }

  public invalidate(): void {
    this.tui.requestRender();
  }

  private bodyHeight(): number {
    return Math.min(34, Math.floor(this.tui.terminal.rows * 0.8) - 4);
  }

  private titleLine(shortened: boolean): Line {
    const { theme } = this;
    const labels = this.tabs.map(({ label }, index) => {
      const active = index === this.active;
      const text = shortened && !active ? label.slice(0, label.indexOf(" ")) : label;
      return {
        text: active ? theme.bold(theme.fg("accent", text)) : theme.fg("dim", text),
        run: () => {
          this.active = index;
        },
      };
    });
    return lineOf(...labels.flatMap((part, index) => (index === 0 ? [part] : [TAB_GAP, part])));
  }

  public render(width: number): string[] {
    const tab = this.tabs[this.active];
    if (tab === undefined) return [];
    const { theme } = this;
    const height = this.bodyHeight();
    this.fits = width >= MIN_WIDTH && height >= MIN_BODY_HEIGHT;
    if (!this.fits) return wrapTextWithAnsi(theme.fg("warning", "too small, esc closes"), width);
    const full = this.titleLine(false);
    this.title = visibleWidth(full.text) <= width - TITLE_LEFT * 2 ? full : this.titleLine(true);
    const body = tab.render(theme, width - 4, height);
    return renderPanel(
      theme,
      { title: this.title.text, body: ["", ...body, ""], keys: tab.keys(theme) },
      width,
    );
  }

  public handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c") || (!this.fits && matchesKey(data, "escape"))) {
      this.close();
      return;
    }
    if (!this.fits) return;
    if (this.tabs[this.active]?.handleInput(data) !== true) {
      if (matchesKey(data, "tab")) this.active = (this.active + 1) % this.tabs.length;
      else if (matchesKey(data, "shift+tab")) {
        this.active = (this.active + this.tabs.length - 1) % this.tabs.length;
      } else if (matchesKey(data, "escape") || matchesKey(data, "q")) {
        this.close();
        return;
      }
    }
    this.tui.requestRender();
  }

  public handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (!this.fits) return { handled: true };
    if (event.type === "click" && event.y === 0) {
      const x = event.x - TITLE_LEFT;
      this.title.spans.find((span) => x >= span.from && x < span.to)?.run();
    } else {
      this.tabs[this.active]?.handleMouse({ ...event, x: event.x - 2, y: event.y - 2 });
    }
    this.tui.requestRender();
    return { handled: true };
  }
}

const readIfPresent = (path: string): string =>
  existsSync(path) ? readFileSync(path, "utf8") : "";

const bothVersions = (mine: string, theirs: string): string =>
  ["<<<<<<< your edit", mine, "=======", theirs, ">>>>>>> saved meanwhile", ""].join("\n");

async function editFile(
  ctx: ExtensionCommandContext,
  path: string,
  write: (text: string) => void,
): Promise<boolean> {
  let saved = readIfPresent(path);
  let draft = saved;
  let title = basename(path);
  for (;;) {
    const edited = await ctx.ui.editor(title, draft);
    const latest = readIfPresent(path);
    if (edited === undefined || edited === latest) return false;
    if (latest !== saved) {
      title = `${basename(path)} changed while you were editing, keep what you want from both`;
      draft = bothVersions(edited, latest);
      saved = latest;
      continue;
    }
    try {
      write(edited);
      return true;
    } catch (error) {
      title = `${basename(path)} is not saved: ${errorMessage(error)}`;
      draft = edited;
    }
  }
}

function forgetRemovedTiers(pi: ExtensionAPI, ctx: ExtensionContext): void {
  let doc: TiersDoc | undefined;
  try {
    doc = loadTiers(tiersPath());
  } catch {
    doc = undefined;
  }
  if (doc === undefined) return;
  for (const { provider, id } of ctx.modelRegistry.getAll()) {
    if (provider === "tier" && !hasTier(doc, id)) pi.unregisterVirtualModel(provider, id);
  }
}

const redirectTiersCommand: AutocompleteProviderFactory = (inner) => ({
  ...(inner.triggerCharacters === undefined ? {} : { triggerCharacters: inner.triggerCharacters }),
  async getSuggestions(lines, line, column, options) {
    const found = await inner.getSuggestions(lines, line, column, options);
    if (found === null || !found.prefix.startsWith("/")) return found;
    const items = found.items.map((item) =>
      item.value === "tiers" ? { ...item, description: "Edit tiers" } : item,
    );
    return { ...found, items };
  },
  applyCompletion: (lines, line, column, item, prefix) =>
    inner.applyCompletion(
      lines,
      line,
      column,
      item.value === "tiers" && prefix.startsWith("/") ? { ...item, value: "ypi tiers" } : item,
      prefix,
    ),
  shouldTriggerFileCompletion: (lines, line, column) =>
    inner.shouldTriggerFileCompletion?.(lines, line, column) ?? true,
});

const startDream = (ctx: ExtensionCommandContext): void => {
  spawnDreamWorker(resolveMemoryHome(), ["--force"], (code, stdout, stderr) => {
    if (code === 0 || readDreamIndicator() === "failed") return;
    ctx.ui.notify(stderr || stdout || "Dream failed", "error");
  });
};

const showHub = (
  ctx: ExtensionCommandContext,
  tab: TabId,
  tiers: Pick<TiersTabOptions, "currentTier" | "useTier" | "onSaved">,
  editedPath: string | undefined,
): Promise<HubExit> =>
  ctx.ui.custom<HubExit>(
    (tui, theme, _keys, done) => {
      const edit = (id: TabId) => (path: string) => {
        done({ kind: "edit", tab: id, path });
      };
      const hub: { current?: Hub } = {};
      const memory = createMemoryTab({ editFile: edit("memory") });
      if (editedPath !== undefined) memory.reveal(editedPath);
      const tabs = [
        createDreamsTab({
          startDream: () => {
            startDream(ctx);
          },
          openMemory: (path) => {
            memory.reveal(path);
            hub.current?.show("memory");
          },
        }),
        memory,
        createTiersTab({
          models: () => ctx.modelRegistry.getAvailable(),
          editJson: edit("tiers"),
          ...tiers,
        }),
      ];
      hub.current = new Hub(tabs, TAB_IDS.indexOf(tab), tui, theme, () => {
        done({ kind: "close" });
      });
      return hub.current;
    },
    {
      overlay: true,
      overlayOptions: { width: "84%", minWidth: 76, maxHeight: "94%", anchor: "center" },
    },
  );

export default function ypiHub(pi: ExtensionAPI): void {
  let runningTasks = 0;
  pi.events.on(TASKS_STATE_EVENT, (data: unknown) => {
    const state = parseTasksStateEvent(data);
    if (state !== undefined) runningTasks = state.runningBackground + state.runningForeground;
  });

  const applyTiers = async (
    ctx: ExtensionCommandContext,
    wanted: string | undefined,
  ): Promise<void> => {
    if (!ctx.isIdle() || runningTasks > 0) {
      const next = wanted === undefined ? "to use them here" : `and then pick ${wanted}`;
      ctx.ui.notify(`Tiers saved. /reload when this work is done ${next}.`, "info");
      return;
    }
    if (wanted !== undefined) process.env["YPI_TIER_AFTER_RELOAD"] = wanted;
    try {
      await ctx.reload();
    } finally {
      delete process.env["YPI_TIER_AFTER_RELOAD"];
    }
  };

  const openHub = async (ctx: ExtensionCommandContext, initial: TabId): Promise<void> => {
    let tiersChanged = false;
    let wanted: string | undefined;
    const tiers = {
      currentTier: () => wanted ?? (ctx.model?.provider === "tier" ? ctx.model.id : undefined),
      useTier: (name: string) => {
        const model = ctx.modelRegistry.find("tier", name);
        wanted = model === undefined ? name : undefined;
        if (model !== undefined) void pi.setModel(model);
      },
      onSaved: () => {
        tiersChanged = true;
      },
    };
    let exit = await showHub(ctx, initial, tiers, undefined);
    while (exit.kind === "edit") {
      const { path, tab } = exit;
      const write = (text: string): void => {
        if (tab === "tiers") saveTiers(path, parseTiers(text), tiers.currentTier());
        else writePrivateFileAtomic(path, text);
      };
      try {
        const saved = await editFile(ctx, path, write);
        if (saved && tab === "tiers") tiersChanged = true;
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
      }
      exit = await showHub(ctx, tab, tiers, path);
    }
    if (tiersChanged || wanted !== undefined) await applyTiers(ctx, wanted);
  };

  const register = (name: string, description: string, tab: TabId): void => {
    pi.registerCommand(name, {
      description,
      getArgumentCompletions: (prefix) => {
        if (name !== "ypi" || TAB_IDS.some((id) => id === prefix)) return null;
        return TAB_IDS.filter((id) => id.startsWith(prefix)).map((id) => ({
          value: id,
          label: id,
        }));
      },
      handler: async (args, ctx) => {
        if (ctx.mode !== "tui") {
          ctx.ui.notify(`/${name} needs the terminal UI`, "warning");
          return;
        }
        const wanted = TAB_IDS.find((id) => id === args.trim());
        await openHub(ctx, wanted ?? tab);
      },
    });
  };
  register("ypi", "Dreams, memory and tiers", "dreams");
  register("dream", "What each night's dream changed", "dreams");
  register("memory", "Browse and edit what I remember", "memory");

  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "reload") {
      forgetRemovedTiers(pi, ctx);
      const wanted = ctx.modelRegistry.find("tier", process.env["YPI_TIER_AFTER_RELOAD"] ?? "");
      if (wanted !== undefined) await pi.setModel(wanted);
    }
    if (ctx.mode === "tui") ctx.ui.addAutocompleteProvider(redirectTiersCommand);
  });
}
