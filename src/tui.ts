import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text } from "@earendil-works/pi-tui";
import { ACTIVITY_TICK_MS } from "./activity-renderer.ts";
import {
  createActivityTracker,
  OPTCHAT_COMPACTING_EVENT,
  parseCompactingEvent,
} from "./activity.ts";
import {
  parseTasksBarSelectEvent,
  parseTasksStateEvent,
  TASKS_BACKGROUND_FOREGROUND_EVENT,
  TASKS_BAR_SELECT_EVENT,
  TASKS_OPEN_EVENT,
  TASKS_STATE_EVENT,
  type TasksStateEvent,
} from "./async-bash-ui.ts";
import { createAutoExitController } from "./auto-exit.ts";
import { isAutoMemoryProfile } from "./auto-memory.ts";
import { CALM_EVENT, LEGACY_CALM_EVENT, loadCalmPreference, parseCalmEvent } from "./calm-state.ts";
import { readDreamIndicator } from "./dream-store.ts";
import { YpiEditor } from "./editor.ts";
import { createShip, SHIP_TICK_MS } from "./ship.ts";
import {
  type ContextStatus,
  renderStatusLine,
  type ModelStatus,
  type StatusLine,
} from "./status-line.ts";
import { markAssistantMessages } from "./message-marks.ts";
import { groupToolCalls, type ToolGroups } from "./tool-groups.ts";
import { createToolRows } from "./tool-rows.ts";

interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

interface UsageLike {
  readonly input?: number | undefined;
  readonly output?: number | undefined;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly cost?: { readonly total?: number | undefined } | number | undefined;
}

interface TierRoute {
  readonly selected: string;
  readonly tier: string;
  readonly auto?: { readonly confidence?: number; readonly unsure: boolean };
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly position: number;
  readonly warn: boolean;
}

const CONTINUE_MESSAGE_TYPE = "ypi-continue";

type PendingInterruptAction =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "continue" };

const FAST_MODE_KEY = "codex-fast-mode";
const OPTCHAT_CONTEXT_EVENT = "ypi:optchat-context";
const TIERS_KEY = "pi-tiers";
const HIDDEN_STATUS_KEYS = new Set(["tokens-per-second", FAST_MODE_KEY, TIERS_KEY]);
const TIERS_PROVIDER = "tier";
const RATE_SAMPLE_MS = 250;
const RATE_SAMPLES = 24;
const GAUGE_EASE = 0.22;
const GAUGE_SETTLED = 0.002;
const DREAM_POLL_MS = 5000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseUsage(value: unknown): UsageLike | undefined {
  if (!isRecord(value)) return undefined;
  return {
    input: readNumber(value["input"]),
    output: readNumber(value["output"]),
    cacheRead: readNumber(value["cacheRead"]),
    cacheWrite: readNumber(value["cacheWrite"]),
    cost:
      typeof value["cost"] === "number"
        ? value["cost"]
        : isRecord(value["cost"])
          ? { total: readNumber(value["cost"]["total"]) }
          : undefined,
  };
}

function addUsage(totals: Totals, usage: UsageLike | undefined): void {
  if (usage === undefined) return;
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
  totals.cacheWrite += usage.cacheWrite ?? 0;
  totals.cost += typeof usage.cost === "number" ? usage.cost : (usage.cost?.total ?? 0);
}

function isAbortedOrErrorAssistant(message: AgentMessage): boolean {
  return (
    message.role === "assistant" &&
    (message.stopReason === "aborted" || message.stopReason === "error")
  );
}

function isContinueTriggerMessage(message: AgentMessage): boolean {
  return message.role === "custom" && message.customType === CONTINUE_MESSAGE_TYPE;
}

function stripContinueMessages(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
  let changed = false;
  const result: AgentMessage[] = [];
  for (const message of messages) {
    if (isContinueTriggerMessage(message)) {
      changed = true;
      while (result.length > 0) {
        const prev = result.at(-1);
        if (prev !== undefined && isAbortedOrErrorAssistant(prev)) {
          result.pop();
        } else {
          break;
        }
      }
      continue;
    }
    result.push(message);
  }
  return changed ? result : undefined;
}

function hasSessionHistory(branch: readonly SessionEntry[]): boolean {
  return branch.some((entry) => {
    if (entry.type === "message") return true;
    return entry.type === "custom_message" && entry.customType !== CONTINUE_MESSAGE_TYPE;
  });
}

function canContinuePlainBranch(branch: readonly SessionEntry[]): boolean {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry === undefined) continue;
    if (entry.type === "custom_message") {
      if (entry.customType === CONTINUE_MESSAGE_TYPE) continue;
      return true;
    }
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role === "assistant") {
      if (msg.stopReason === "aborted" || msg.stopReason === "error") continue;
      return false;
    }
    if (msg.role === "user" || msg.role === "toolResult") return true;
  }
  return false;
}

function parseOptchatContextEvent(data: unknown): { readonly tokens: number | null } | undefined {
  if (!isRecord(data)) return undefined;
  const raw = data["tokens"];
  if (raw === null) return { tokens: null };
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return { tokens: Math.round(raw) };
  }
  return undefined;
}

function resolveContextUsage(
  ctx: ExtensionContext,
  optchatActive: boolean,
  optchatContextTokens: number | undefined,
): ReturnType<ExtensionContext["getContextUsage"]> {
  const piUsage = ctx.getContextUsage();
  if (!optchatActive || optchatContextTokens === undefined) {
    return piUsage;
  }
  const contextWindow = piUsage?.contextWindow ?? ctx.model?.contextWindow;
  if (contextWindow === undefined || contextWindow <= 0) {
    return undefined;
  }
  return {
    tokens: optchatContextTokens,
    contextWindow,
    percent: (optchatContextTokens / contextWindow) * 100,
  };
}

function parseTierRoute(data: unknown): TierRoute | null {
  if (!isRecord(data)) return null;
  const selected = data["selected"];
  const tier = data["tier"];
  const provider = data["provider"];
  const model = data["model"];
  const thinking = data["thinking"];
  const position = data["position"];
  const warn = data["warn"];
  if (
    typeof selected !== "string" ||
    typeof tier !== "string" ||
    typeof provider !== "string" ||
    typeof model !== "string" ||
    typeof thinking !== "string" ||
    typeof position !== "number" ||
    typeof warn !== "boolean"
  ) {
    return null;
  }
  const autoRaw = data["auto"];
  const auto =
    isRecord(autoRaw) && typeof autoRaw["unsure"] === "boolean"
      ? {
          unsure: autoRaw["unsure"],
          ...(typeof autoRaw["confidence"] === "number"
            ? { confidence: autoRaw["confidence"] }
            : {}),
        }
      : undefined;
  return {
    selected,
    tier,
    provider,
    model,
    thinking,
    position,
    warn,
    ...(auto !== undefined ? { auto } : {}),
  };
}

interface SessionStats {
  readonly key: string;
  readonly totals: Totals;
  readonly profile: string | undefined;
}

function collectSessionStats(entries: readonly SessionEntry[]): Omit<SessionStats, "key"> {
  const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let profile: string | undefined;
  for (const entry of entries) {
    if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "assistant" || message.role === "toolResult") {
        addUsage(totals, parseUsage(Reflect.get(message, "usage")));
      }
    } else if (entry.type === "custom" && entry.customType === "optchat.profile") {
      const data: unknown = entry.data;
      if (isRecord(data) && typeof data["name"] === "string") profile = data["name"];
    } else {
      addUsage(totals, parseUsage(Reflect.get(entry, "usage")));
    }
  }
  return { totals, profile };
}

function readableNotice(text: string): string {
  return text
    .replace(/(?:\d{3}: )?\{.*"message":\s*"([^"]+)".*\}/u, "$1")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

const ROUTINE_TIER_ENTRY_PREFIXES = [
  "tier: auto ",
  "tier: quota ",
  "tier: model override ",
] as const;

function isRoutineTierEntry(text: string): boolean {
  return ROUTINE_TIER_ENTRY_PREFIXES.some((prefix) => text.startsWith(prefix));
}

interface TierEntryData {
  readonly text?: string;
}

const THINKING_LABEL = "▸ thinking";

export default function ypiTui(pi: ExtensionAPI): void {
  let speed:
    | { readonly start: number; chars: number; sampledAt: number; sampledChars: number }
    | undefined;
  let rateSamples: number[] = [];
  let lastRate: number | undefined;
  let tierRoute: TierRoute | null = null;
  let requestFooterRender: (() => void) | undefined;
  let requestEditorRender: (() => void) | undefined;
  let invalidateStats: (() => void) | undefined;
  let calmActive = false;
  let stockExportRendering = false;
  let exportWindow = false;
  let optchatActive = false;
  let optchatContextTokens: number | undefined;
  let animationTick = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const queuedPrompts: string[] = [];
  let pendingInterruptAction: PendingInterruptAction | undefined;
  const ship = createShip();
  let shipTickedAt = 0;
  let shownRatio = 0;
  let streamingMessage: AgentMessage | undefined;
  let activeCtx: ExtensionContext | undefined;

  const triggerContinue = (ctx: ExtensionContext): void => {
    const branch = ctx.sessionManager.getBranch();
    if (!optchatActive && !canContinuePlainBranch(branch)) {
      ctx.ui.notify("Nothing interrupted to continue.", "info");
      return;
    }
    if (
      optchatActive &&
      !hasSessionHistory(branch) &&
      (optchatContextTokens === undefined || optchatContextTokens === 0)
    ) {
      ctx.ui.notify("Nothing to continue.", "info");
      return;
    }
    pi.sendMessage(
      {
        customType: CONTINUE_MESSAGE_TYPE,
        content: "",
        display: false,
      },
      { triggerTurn: true },
    );
  };

  const flushPendingInterruptAction = (ctx: ExtensionContext): boolean => {
    const action = pendingInterruptAction;
    if (action === undefined) return false;
    pendingInterruptAction = undefined;
    if (action.kind === "continue") {
      triggerContinue(ctx);
      return true;
    }
    pi.sendUserMessage(action.text);
    return true;
  };

  const requestAllRender = (): void => {
    requestEditorRender?.();
    requestFooterRender?.();
  };

  const isHidingTools = (): boolean => calmActive && !stockExportRendering && !exportWindow;

  let groupCache: { readonly key: string; readonly groups: ToolGroups } | undefined;
  const toolGroups = (): ToolGroups => {
    const session = activeCtx?.sessionManager;
    const streamed =
      streamingMessage?.role === "assistant"
        ? streamingMessage.content.map((block) => block.type).join(",")
        : "";
    const key = `${session?.getSessionId() ?? ""}:${session?.getLeafId() ?? ""}:${streamed}`;
    if (groupCache?.key !== key) {
      groupCache = { key, groups: groupToolCalls(session?.getBranch() ?? [], streamingMessage) };
    }
    return groupCache.groups;
  };

  markAssistantMessages(() => activeCtx?.ui.theme);

  const toolRows = createToolRows({
    isHidden: isHidingTools,
    isExporting: () => exportWindow || stockExportRendering,
    groups: toolGroups,
  });
  const labelThinking = (): void => {
    activeCtx?.ui.setHiddenThinkingLabel(isHidingTools() ? "" : THINKING_LABEL);
  };
  const repaintToolRows = (): void => {
    labelThinking();
    toolRows.repaint();
    requestAllRender();
  };

  const stopTicker = (): void => {
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };

  const tickerSync: { run?: () => void } = {};

  const activity = createActivityTracker(() => {
    tickerSync.run?.();
  });

  const contextStatus = (): ContextStatus => {
    const usage =
      activeCtx === undefined
        ? undefined
        : resolveContextUsage(activeCtx, optchatActive, optchatContextTokens);
    if (usage === undefined || usage.contextWindow <= 0) {
      return { tokens: null, window: undefined, ratio: null, shown: 0 };
    }
    return {
      tokens: usage.tokens,
      window: usage.contextWindow,
      ratio: usage.percent === null ? null : Math.max(0, Math.min(1, usage.percent / 100)),
      shown: shownRatio,
    };
  };

  const contextRatio = (): number | null => contextStatus().ratio;

  const gaugeMoving = (): boolean => Math.abs((contextRatio() ?? 0) - shownRatio) > GAUGE_SETTLED;

  const working = (): boolean => activity.snapshot().phase !== "idle";

  const animate = (): void => {
    animationTick += 1;
    const target = contextRatio() ?? 0;
    shownRatio = gaugeMoving() ? shownRatio + (target - shownRatio) * GAUGE_EASE : target;
    const now = Date.now();
    if (calmActive && now - shipTickedAt >= SHIP_TICK_MS) {
      shipTickedAt = now;
      ship.tick(working());
    }
    if (!working() && !gaugeMoving() && !(calmActive && ship.moving())) stopTicker();
    requestEditorRender?.();
  };

  const syncTicker = (): void => {
    requestEditorRender?.();
    if (ticker !== undefined) return;
    if (!working() && !gaugeMoving()) return;
    ticker = setInterval(animate, ACTIVITY_TICK_MS);
    ticker.unref();
  };

  tickerSync.run = syncTicker;

  const applyCalmEvent = (data: unknown): void => {
    const parsed = parseCalmEvent(data);
    if (parsed === undefined) return;
    if (parsed.active === calmActive && parsed.stockExportRendering === stockExportRendering) {
      return;
    }
    calmActive = parsed.active;
    stockExportRendering = parsed.stockExportRendering;
    syncTicker();
    repaintToolRows();
  };

  pi.events.on("ypi:optchat-active", (data: unknown) => {
    if (isRecord(data) && typeof data["active"] === "boolean") {
      optchatActive = data["active"];
      if (!optchatActive) {
        optchatContextTokens = undefined;
      }
      invalidateStats?.();
      requestFooterRender?.();
    }
  });

  pi.events.on(OPTCHAT_CONTEXT_EVENT, (data: unknown) => {
    const parsed = parseOptchatContextEvent(data);
    if (parsed === undefined) return;
    optchatContextTokens = parsed.tokens ?? undefined;
    invalidateStats?.();
    syncTicker();
    requestFooterRender?.();
  });

  pi.events.on(OPTCHAT_COMPACTING_EVENT, (data: unknown) => {
    const parsed = parseCompactingEvent(data);
    if (parsed === undefined) return;
    if (parsed.active) {
      activity.startCompacting("optchat", parsed.detail);
    } else {
      activity.stopCompacting("optchat");
    }
  });

  pi.events.on("pi-tiers:route", (data: unknown) => {
    tierRoute = parseTierRoute(data);
    requestFooterRender?.();
  });

  let tasksState: TasksStateEvent = { runningBackground: 0, runningForeground: 0, total: 0 };
  let tasksBarSelected = false;
  let unsubscribeTerminalInput: (() => void) | undefined;

  pi.events.on(TASKS_STATE_EVENT, (data: unknown) => {
    const parsed = parseTasksStateEvent(data);
    if (parsed === undefined) return;
    tasksState = parsed;
    if (tasksState.runningBackground <= 0 && tasksBarSelected) {
      tasksBarSelected = false;
    }
  });

  pi.events.on(TASKS_BAR_SELECT_EVENT, (data: unknown) => {
    const parsed = parseTasksBarSelectEvent(data);
    if (parsed === undefined) return;
    tasksBarSelected = parsed.selected;
  });

  pi.events.on(CALM_EVENT, applyCalmEvent);
  pi.events.on(LEGACY_CALM_EVENT, applyCalmEvent);

  pi.registerEntryRenderer<TierEntryData>("pi-tiers", (entry, options, theme) => {
    const text = entry.data?.text?.trim() ?? "";
    if (text.length === 0) return undefined;
    if (!options.expanded) {
      if (isRoutineTierEntry(text)) return undefined;
      if (isHidingTools()) return undefined;
    }
    return new Text(theme.fg("dim", text), 1, 0);
  });

  pi.registerToolRenderer(toolRows.resolve);

  function installEditor(ctx: ExtensionContext): void {
    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
      requestEditorRender = () => {
        tui.requestRender();
      };
      return new YpiEditor(tui, editorTheme, keybindings, {
        getTheme: () => ctx.ui.theme,
        getThinkingLevel: () => pi.getThinkingLevel(),
        getActivitySnapshot: () => activity.snapshot(),
        getShip: () => (calmActive && (working() || ship.moving()) ? ship : undefined),
        getProvider: () => tierRoute?.provider ?? ctx.model?.provider,
        canDetachCommand: () => tasksState.runningForeground > 0,
        getAnimationTick: () => animationTick,
        canInterruptAndSend: () => !ctx.isIdle() && ctx.hasPendingMessages(),
        onInterruptAndSend: (readEditorText, clearEditor) => {
          if (ctx.isIdle() || !ctx.hasPendingMessages()) return false;
          ctx.abort();
          const restored = readEditorText().trim();
          if (restored.length > 0) clearEditor();
          const promptText = restored.length > 0 ? restored : queuedPrompts.join("\n\n").trim();
          queuedPrompts.length = 0;
          if (promptText.length === 0) return false;
          pendingInterruptAction = { kind: "user", text: promptText };
          if (ctx.isIdle()) {
            queueMicrotask(() => {
              flushPendingInterruptAction(ctx);
            });
          }
          requestEditorRender?.();
          return true;
        },
        onContinueShortcut: () => {
          if (ctx.isIdle()) {
            triggerContinue(ctx);
            return;
          }
          pendingInterruptAction = { kind: "continue" };
          ctx.abort();
          if (ctx.isIdle()) {
            queueMicrotask(() => {
              flushPendingInterruptAction(ctx);
            });
          }
        },
        onCompactCommand: () => {
          if (!optchatActive) return false;
          pi.events.emit("ypi:optchat-fold", { ctx });
          return true;
        },
        onExportCommand: () => {
          exportWindow = true;
          repaintToolRows();
          setTimeout(() => {
            exportWindow = false;
            repaintToolRows();
          }, 0);
        },
        isTasksBarSelected: () => tasksBarSelected,
        onSelectTasksBar: (selected) => {
          if (selected && tasksState.runningBackground <= 0) return false;
          if (tasksBarSelected === selected) return selected;
          tasksBarSelected = selected;
          pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected });
          return true;
        },
        onOpenTasks: () => {
          if (tasksState.runningBackground <= 0) return false;
          tasksBarSelected = false;
          pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected: false });
          pi.events.emit(TASKS_OPEN_EVENT, {});
          return true;
        },
        onBackgroundForegroundTask: () => {
          if (tasksState.runningForeground <= 0) return false;
          pi.events.emit(TASKS_BACKGROUND_FOREGROUND_EVENT, {});
          return true;
        },
      });
    });
  }

  const modelStatus = (ctx: ExtensionContext, fastMode: string): ModelStatus => {
    const fast = fastMode === "on" || fastMode === "ultrafast";
    if (ctx.model?.provider !== TIERS_PROVIDER) {
      return {
        tier: undefined,
        fallback: 1,
        model: ctx.model?.id ?? "no model",
        effort: ctx.model?.reasoning === false ? undefined : pi.getThinkingLevel(),
        warn: false,
        fast,
      };
    }
    const route = tierRoute?.selected === ctx.model.id ? tierRoute : undefined;
    return {
      tier: route?.tier ?? ctx.model.id,
      fallback: route?.position ?? 1,
      model: route?.model,
      effort: route?.thinking,
      warn: route?.warn ?? false,
      fast,
    };
  };

  function installFooter(ctx: ExtensionContext): void {
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestFooterRender = () => {
        tui.requestRender();
      };
      const unsubscribeBranch = footerData.onBranchChange(() => {
        tui.requestRender();
      });
      let cache: SessionStats | undefined;
      invalidateStats = () => {
        cache = undefined;
      };
      let dream: { readonly at: number; readonly state: StatusLine["dream"] } | undefined;

      const readStats = (): SessionStats => {
        const sm = ctx.sessionManager;
        const key = `${sm.getSessionId()}:${sm.getLeafId() ?? ""}`;
        if (cache?.key !== key) cache = { key, ...collectSessionStats(sm.getEntries()) };
        return cache;
      };

      const dreamState = (profile: string | undefined): StatusLine["dream"] => {
        if (profile === undefined || !isAutoMemoryProfile(profile)) return undefined;
        const now = Date.now();
        if (dream === undefined || now - dream.at > DREAM_POLL_MS) {
          dream = { at: now, state: readDreamIndicator() };
        }
        return dream.state;
      };

      return {
        dispose() {
          unsubscribeBranch();
          requestFooterRender = undefined;
          invalidateStats = undefined;
        },
        invalidate() {
          cache = undefined;
        },
        render(width: number): string[] {
          const { totals, profile } = readStats();
          const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
          const statuses = footerData.getExtensionStatuses();
          return renderStatusLine(
            theme,
            {
              context: contextStatus(),
              profile,
              cwd: ctx.sessionManager.getCwd(),
              branch: footerData.getGitBranch(),
              dream: dreamState(profile),
              notices: [...statuses]
                .filter(([key]) => !HIDDEN_STATUS_KEYS.has(key))
                .toSorted(([a], [b]) => a.localeCompare(b))
                .map(([, text]) => readableNotice(text))
                .filter((text) => text.length > 0),
              rate: lastRate,
              rateSamples,
              streaming: speed !== undefined,
              cacheHitRatio: prompt > 0 ? totals.cacheRead / prompt : undefined,
              cost: totals.cost,
              model: modelStatus(ctx, (statuses.get(FAST_MODE_KEY) ?? "").trim()),
            },
            width,
          );
        },
      };
    });
  }

  const autoExit = createAutoExitController();

  pi.on("session_start", (_event, ctx) => {
    toolRows.clear();
    activeCtx = ctx;
    streamingMessage = undefined;
    groupCache = undefined;
    queuedPrompts.length = 0;
    pendingInterruptAction = undefined;
    exportWindow = false;
    calmActive = loadCalmPreference();
    activity.reset();
    stopTicker();
    autoExit.onSessionStart(ctx);
    unsubscribeTerminalInput?.();
    unsubscribeTerminalInput = undefined;
    tasksBarSelected = false;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setWorkingVisible(false);
    ctx.ui.setToolsExpanded(false);
    labelThinking();
    ctx.ui.setHeader(() => ({ render: () => [], invalidate: () => undefined }));
    unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) =>
      matchesKey(data, "ctrl+o") ? { consume: true } : undefined,
    );
    installEditor(ctx);
    installFooter(ctx);
  });

  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode === "tui") installFooter(ctx);
  });

  pi.on("input", (event) => {
    autoExit.onInput();
    if (event.streamingBehavior !== undefined && event.text.trim().length > 0) {
      queuedPrompts.push(event.text);
      requestEditorRender?.();
    }
    return undefined;
  });

  pi.on("agent_start", () => {
    autoExit.onAgentStart();
    activity.startAgent();
  });

  pi.on("turn_start", () => {
    const now = Date.now();
    speed = { start: now, chars: 0, sampledAt: now, sampledChars: 0 };
    activity.startTurn();
  });

  pi.on("message_update", (event) => {
    streamingMessage = event.message;
    const update = event.assistantMessageEvent;
    const now = Date.now();
    if (speed !== undefined && speed.chars === 0 && update.type !== "start") {
      speed = { ...speed, start: now, sampledAt: now };
    }
    activity.onAssistantEvent(update.type);
    if (speed === undefined || !("delta" in update)) return;
    speed.chars += update.delta.length;
    const elapsed = now - speed.sampledAt;
    if (elapsed < RATE_SAMPLE_MS) return;
    const sample = (speed.chars - speed.sampledChars) / 4 / (elapsed / 1000);
    rateSamples = [...rateSamples, sample].slice(-RATE_SAMPLES);
    speed.sampledAt = now;
    speed.sampledChars = speed.chars;
    lastRate = speed.chars / 4 / Math.max(0.001, (now - speed.start) / 1000);
    requestFooterRender?.();
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    streamingMessage = event.message;
    if (speed === undefined || speed.chars === 0) return;
    const seconds = (Date.now() - speed.start) / 1000;
    const output = parseUsage(Reflect.get(event.message, "usage"))?.output ?? 0;
    if (output > 0 && seconds > 0.05) lastRate = output / seconds;
    requestFooterRender?.();
  });

  pi.on("tool_execution_start", (event) => {
    activity.startTool(event.toolCallId, event.toolName);
  });

  pi.on("tool_execution_end", (event) => {
    activity.endTool(event.toolCallId);
  });

  pi.on("context_with_system", (event) => {
    if (optchatActive) return undefined;
    const filtered = stripContinueMessages(event.messages);
    if (filtered === undefined) return undefined;
    return { messages: filtered };
  });

  pi.on("agent_settled", (event, ctx) => {
    speed = undefined;
    streamingMessage = undefined;
    queuedPrompts.length = 0;
    activity.settleAgent();
    syncTicker();
    requestFooterRender?.();
    const dispatched = flushPendingInterruptAction(ctx);
    if (tasksState.runningBackground > 0) return;
    autoExit.onAgentSettled(event, ctx, dispatched);
  });

  pi.on("session_before_compact", () => {
    if (!optchatActive) {
      activity.startCompacting("pi");
    }
  });

  pi.on("session_compact", () => {
    activity.stopCompacting("pi");
    invalidateStats?.();
    requestAllRender();
  });

  pi.on("session_compact_failed", () => {
    activity.stopCompacting("pi");
    requestAllRender();
  });

  pi.on("session_tree", () => {
    invalidateStats?.();
    requestFooterRender?.();
  });

  pi.on("model_select", () => {
    syncTicker();
    requestFooterRender?.();
  });

  pi.on("thinking_level_select", () => {
    requestAllRender();
  });

  pi.on("session_shutdown", () => {
    unsubscribeTerminalInput?.();
    unsubscribeTerminalInput = undefined;
    autoExit.onSessionShutdown();
    activity.reset();
    stopTicker();
    toolRows.clear();
    queuedPrompts.length = 0;
    pendingInterruptAction = undefined;
    tasksState = { runningBackground: 0, runningForeground: 0, total: 0 };
    tasksBarSelected = false;
  });
}
