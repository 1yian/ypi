import { existsSync, readFileSync } from "node:fs";
import type {
  AutocompleteProviderFactory,
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  visibleWidth,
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
import { createTiersTab } from "./hub-tiers.ts";
import type { HubTab } from "./hub-view.ts";
import { parseTiers, saveTiers, tiersPath } from "./tiers-doc.ts";
import { renderPanel, type Theme } from "./visuals.ts";

const TAB_IDS = ["dreams", "memory", "tiers"] as const;
type TabId = (typeof TAB_IDS)[number];
const TICK_MS = 250;
const TAB_GAP = 3;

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
  private tabStarts: readonly number[] = [];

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
    return Math.max(8, Math.min(34, Math.floor(this.tui.terminal.rows * 0.8) - 4));
  }

  public render(width: number): string[] {
    const tab = this.tabs[this.active];
    if (tab === undefined || width < 24) return [];
    const { theme } = this;
    const starts: number[] = [];
    let at = 3;
    const title = this.tabs
      .map(({ label }, index) => {
        starts.push(at);
        at += visibleWidth(label) + TAB_GAP;
        return index === this.active
          ? theme.bold(theme.fg("accent", label))
          : theme.fg("dim", label);
      })
      .join(" ".repeat(TAB_GAP));
    this.tabStarts = starts;
    const body = tab.render(theme, width - 4, this.bodyHeight());
    return renderPanel(theme, { title, body: ["", ...body, ""], keys: tab.keys(theme) }, width);
  }

  public handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }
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
    if (event.type === "click" && event.y === 0) {
      const hit = this.tabStarts.findLastIndex((start) => event.x >= start);
      if (hit !== -1) this.active = hit;
    } else {
      this.tabs[this.active]?.handleMouse({ ...event, x: event.x - 2, y: event.y - 2 });
    }
    this.tui.requestRender();
    return { handled: true };
  }
}

async function editFile(ctx: ExtensionCommandContext, path: string): Promise<boolean> {
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const after = await ctx.ui.editor(path.split("/").at(-1) ?? path, before);
  if (after === undefined || after === before) return false;
  if (path === tiersPath()) saveTiers(path, parseTiers(after));
  else writePrivateFileAtomic(path, after);
  return true;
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

export default function ypiHub(pi: ExtensionAPI): void {
  let runningTasks = 0;
  pi.events.on(TASKS_STATE_EVENT, (data: unknown) => {
    const state = parseTasksStateEvent(data);
    if (state !== undefined) runningTasks = state.runningBackground + state.runningForeground;
  });

  const applyTiers = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (ctx.isIdle() && runningTasks === 0) {
      await ctx.reload();
      return;
    }
    ctx.ui.notify("Tiers saved. /reload when this work is done to use them here.", "info");
  };

  const showHub = (
    ctx: ExtensionCommandContext,
    tab: TabId,
    onTiersSaved: () => void,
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
            currentTier: () => (ctx.model?.provider === "tier" ? ctx.model.id : undefined),
            useTier: (name) => {
              const model = ctx.modelRegistry.find("tier", name);
              if (model !== undefined) void pi.setModel(model);
            },
            editJson: edit("tiers"),
            onSaved: onTiersSaved,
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

  const openHub = async (ctx: ExtensionCommandContext, initial: TabId): Promise<void> => {
    let tiersChanged = false;
    const markTiersChanged = (): void => {
      tiersChanged = true;
    };
    let exit = await showHub(ctx, initial, markTiersChanged, undefined);
    while (exit.kind === "edit") {
      try {
        const saved = await editFile(ctx, exit.path);
        if (saved && exit.tab === "tiers") markTiersChanged();
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
      exit = await showHub(ctx, exit.tab, markTiersChanged, exit.path);
    }
    if (tiersChanged) await applyTiers(ctx);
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

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.addAutocompleteProvider(redirectTiersCommand);
  });
}
