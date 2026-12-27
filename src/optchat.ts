import { createInbox } from "./inbox.ts";
import { applyForkRules, keepForkPoint, liveMessages, takeFork } from "./fork.ts";
import { constants, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { isMainChat, renderAutoMemory } from "./auto-memory.ts";
import {
  CHAT_BINDING,
  ChatNameSchema,
  chatPath,
  loadOptChatConfig,
  NAMED_CHAT_OPENED_EVENT,
  unnamedChatName,
  type ResolvedDreamConfig,
  type ResolvedOptChatConfig,
} from "./config.ts";
import {
  isDreamDue,
  loadDreamState,
  msUntilNextDream,
  readActiveDreamLock,
  resolveActiveMemoryDir,
} from "./dream-store.ts";
import { spawnDreamWorker } from "./dream-worker.ts";
import { MAIN_CHAT } from "./memory-prompts.ts";
import { leaveThresholdToOptChat } from "./pi-compaction.ts";

const BindingSchema = z.object({ name: ChatNameSchema, session: z.string().optional() });
type Binding = z.infer<typeof BindingSchema>;

interface OpenedChat {
  readonly name: string;
  readonly copied: boolean;
}

interface OptChatCapabilities {
  readonly resolveChat: (event: SessionStartEvent, ctx: ExtensionContext) => OpenedChat;
  readonly live?: readonly AgentMessage[];
  readonly subagents?: boolean;
  readonly viewBudget?: number;
  readonly transientCustomTypes?: readonly string[];
  readonly compactTokens?: number;
  readonly compactOnColdCache?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function callExport(mod: unknown, name: string, source: string, args: unknown[]): unknown {
  if (!isRecord(mod)) throw new TypeError(`${source} did not return a module object`);
  const fn: unknown = Reflect.get(mod, name);
  if (typeof fn !== "function") throw new TypeError(`${source} does not export function ${name}`);
  return Reflect.apply(fn, undefined, args);
}

function findBinding(ctx: ExtensionContext): Binding | undefined {
  const entry = ctx.sessionManager
    .getEntries()
    .findLast((item) => item.type === "custom" && item.customType === CHAT_BINDING);
  return entry?.type === "custom" ? BindingSchema.safeParse(entry.data).data : undefined;
}

const MEMORY_READ_BEFORE_WHAT_IT_NEEDS = ["view.json", "tree", "main", "images"];

function copyMemory(sourceDir: string, targetDir: string): void {
  if (!existsSync(sourceDir)) return;
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const memoryDir = resolveActiveMemoryDir(sourceDir);
  const copied = [
    ...MEMORY_READ_BEFORE_WHAT_IT_NEEDS.map((name) => resolve(memoryDir, name)),
    resolve(sourceDir, "config.json"),
    resolve(sourceDir, "AGENTS.md"),
  ];
  for (const from of copied) {
    if (!existsSync(from)) continue;
    cpSync(from, resolve(targetDir, basename(from)), {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
  }
}

function ensureChatDir(chatsRaw: unknown, chatsUrl: string, dir: string, name: string): void {
  if (!existsSync(dir)) {
    callExport(chatsRaw, "createChat", chatsUrl, [name]);
    return;
  }
  if (!existsSync(resolve(dir, "config.json"))) {
    const defaults: unknown = isRecord(chatsRaw) ? Reflect.get(chatsRaw, "defaults") : {};
    callExport(chatsRaw, "saveConfig", chatsUrl, [dir, isRecord(defaults) ? defaults : {}]);
  }
  if (!existsSync(resolve(dir, "AGENTS.md"))) {
    writeFileSync(resolve(dir, "AGENTS.md"), `# ${name}\n`);
  }
}

function resolveCompactor(
  ctx: ExtensionContext,
  config: ResolvedOptChatConfig,
):
  | {
      readonly provider: string;
      readonly model: string;
      readonly thinking: ResolvedOptChatConfig["thinking"];
    }
  | undefined {
  const found = ctx.modelRegistry
    .getAll()
    .find((m) => m.provider === config.compactorProvider && m.id === config.compactorModel);
  if (found !== undefined) {
    return {
      provider: found.provider,
      model: found.id,
      thinking: config.thinking,
    };
  }
  if (ctx.model !== undefined) {
    return {
      provider: ctx.model.provider,
      model: ctx.model.id,
      thinking: config.thinking,
    };
  }
  return undefined;
}

function readChatFlag(pi: ExtensionAPI): string | undefined {
  const flag = pi.getFlag("chat");
  return flag === undefined ? undefined : ChatNameSchema.parse(flag);
}

function createDreamScheduler(memoryHome: string, dreamConfig: ResolvedDreamConfig) {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const triggerIfDue = (chatDir: string): void => {
    const now = new Date();
    const state = loadDreamState(chatDir);
    if (!isDreamDue(state, now, dreamConfig.hour, dreamConfig.minute)) return;
    if (readActiveDreamLock(chatDir, now) !== undefined) return;
    spawnDreamWorker(memoryHome, []);
  };

  const armNext = (chatDir: string): void => {
    stop();
    const delayMs = msUntilNextDream(new Date(), dreamConfig.hour, dreamConfig.minute);
    timer = setTimeout(() => {
      timer = undefined;
      triggerIfDue(chatDir);
      armNext(chatDir);
    }, delayMs);
    timer.unref();
  };

  const start = (chatDir: string): void => {
    if (!dreamConfig.enabled) return;
    triggerIfDue(chatDir);
    armNext(chatDir);
  };

  return { start, stop };
}

export default async function ypiOptChat(pi: ExtensionAPI): Promise<void> {
  const fork = takeFork();
  const config = loadOptChatConfig();
  if (config === undefined) return;

  process.env["OPTCHAT_HOME"] = config.memoryHome;
  const optchatUrl = new URL("../vendor/optchat/src/index.ts", import.meta.url).href;
  const chatsUrl = new URL("../vendor/optchat/src/chats.ts", import.meta.url).href;
  const optchatRaw: unknown = await import(optchatUrl);
  const chatsRaw: unknown = await import(chatsUrl);

  let openChat: string | undefined;
  let temporaryChatDir: string | undefined;
  let namedChatDir: string | undefined;
  let optchatActive = false;
  const dreamScheduler = createDreamScheduler(config.memoryHome, config.dream);
  const inbox = createInbox(pi, config.memoryHome);

  pi.events.on("ypi:optchat-active", (payload: unknown) => {
    if (isRecord(payload) && typeof payload["active"] === "boolean") {
      optchatActive = payload["active"];
    }
  });

  pi.registerFlag("chat", {
    description: "Open this named chat where you left it, or create it",
    type: "string",
  });

  const saveCompactor = (ctx: ExtensionContext, dir: string): void => {
    const compactor = resolveCompactor(ctx, config);
    if (compactor === undefined) return;
    const saved = callExport(chatsRaw, "loadConfig", chatsUrl, [dir]);
    const next = { ...(isRecord(saved) ? saved : {}), compactor };
    callExport(chatsRaw, "saveConfig", chatsUrl, [dir, next]);
  };

  const nameChat = (event: SessionStartEvent, ctx: ExtensionContext) => {
    const session = ctx.sessionManager.getSessionId();
    const own = unnamedChatName(session);
    const bound = findBinding(ctx);
    const copied =
      event.reason === "fork" || (bound?.session !== undefined && bound.session !== session);
    const asked = event.reason === "startup" ? readChatFlag(pi) : undefined;
    const name = copied ? own : (bound?.name ?? asked ?? own);
    if (asked !== undefined && asked !== name) {
      throw new Error(`These messages belong to chat ${name}, not ${asked}.`);
    }
    if (bound?.session !== session) pi.appendEntry(CHAT_BINDING, { name, session });
    const copiedFrom = copied && bound ? chatPath(config.memoryHome, bound.name) : fork?.chatDir;
    return { name, unnamed: name === own, copied, copiedFrom };
  };

  const resolveChat = (event: SessionStartEvent, ctx: ExtensionContext): OpenedChat => {
    const { name, unnamed, copied, copiedFrom } = nameChat(event, ctx);
    const dir = chatPath(config.memoryHome, name);
    if (copiedFrom !== undefined) copyMemory(copiedFrom, dir);
    ensureChatDir(chatsRaw, chatsUrl, dir, name);
    saveCompactor(ctx, dir);
    const unsaved = unnamed && ctx.sessionManager.getSessionFile() === undefined;
    openChat = name;
    namedChatDir = unnamed ? undefined : dir;
    temporaryChatDir = unsaved || fork !== undefined ? dir : undefined;
    return { name, copied };
  };

  leaveThresholdToOptChat(() => optchatActive);

  const transientCustomTypes = [...new Set([...config.transientCustomTypes, "ypi-continue"])];
  const capabilities: OptChatCapabilities = {
    resolveChat,
    ...(fork !== undefined ? { live: liveMessages(fork) } : {}),
    subagents: false,
    ...(config.viewBudget !== undefined ? { viewBudget: config.viewBudget } : {}),
    ...(config.compactTokens !== undefined ? { compactTokens: config.compactTokens } : {}),
    compactOnColdCache: config.compactOnCacheExpiry,
    transientCustomTypes,
  };
  await Promise.resolve(callExport(optchatRaw, "default", optchatUrl, [pi, capabilities]));
  if (fork !== undefined) applyForkRules(pi, fork);
  else {
    keepForkPoint(pi, () =>
      optchatActive && openChat !== undefined ? chatPath(config.memoryHome, openChat) : undefined,
    );
  }

  const mainDir = chatPath(config.memoryHome, MAIN_CHAT);

  pi.on("session_start", (_event, ctx) => {
    dreamScheduler.stop();
    inbox.stop();
    if (optchatActive && isMainChat(openChat)) {
      dreamScheduler.start(mainDir);
      if (ctx.hasUI) inbox.start();
    }
    if (optchatActive && namedChatDir !== undefined) {
      pi.events.emit(NAMED_CHAT_OPENED_EVENT, {
        dir: namedChatDir,
        hasUI: ctx.hasUI,
        watchDigestTime: config.watchDigestTime,
      });
    }
  });

  pi.on("before_agent_start", (event) => {
    const section = optchatActive ? renderAutoMemory(openChat, mainDir) : undefined;
    if (section === undefined) delete event.systemPromptOptions.sections["auto_memory"];
    else event.systemPromptOptions.sections["auto_memory"] = section;
  });

  pi.on("session_shutdown", () => {
    dreamScheduler.stop();
    inbox.stop();
    optchatActive = false;
    openChat = undefined;
    namedChatDir = undefined;
    if (temporaryChatDir === undefined) return;
    try {
      rmSync(temporaryChatDir, { recursive: true, force: true });
    } catch {
      return;
    }
    temporaryChatDir = undefined;
  });
}
