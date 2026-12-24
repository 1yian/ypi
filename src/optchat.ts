import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAutoMemoryProfile, renderAutoMemoryForProfile } from "./auto-memory.ts";
import {
  loadOptChatConfig,
  type ResolvedDreamConfig,
  type ResolvedOptChatConfig,
} from "./config.ts";
import { formatDreamStatus } from "./dream.ts";
import {
  isDreamDue,
  loadDreamState,
  msUntilNextDream,
  readActiveDreamLock,
  readLatestDreamLog,
} from "./dream-store.ts";
import { AUTO_MEMORY_PROFILE } from "./memory-prompts.ts";

interface OptChatCapabilities {
  readonly connectedWindows?: boolean;
  readonly subagents?: boolean;
  readonly viewBudget?: number;
  readonly transientCustomTypes?: readonly string[];
  readonly foldTokens?: number;
  readonly foldAfterIdle?: (model: ExtensionContext["model"]) => number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function cacheLifetimeMs(model: ExtensionContext["model"]): number | undefined {
  const tier = process.env["PI_CACHE_RETENTION"] === "long" ? "long" : "short";
  const seconds = model?.promptCache?.[tier];
  return seconds === undefined ? undefined : seconds * 1000;
}

function callExport(mod: unknown, name: string, source: string, args: unknown[]): unknown {
  if (!isRecord(mod)) throw new TypeError(`${source} did not return a module object`);
  const fn: unknown = Reflect.get(mod, name);
  if (typeof fn !== "function") throw new TypeError(`${source} does not export function ${name}`);
  return Reflect.apply(fn, undefined, args);
}

function sessionProfileName(sessionId: string): string {
  const cleaned = sessionId.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "");
  const suffix = cleaned.length > 0 ? cleaned.slice(0, 20) : Date.now().toString(36);
  return `s-${suffix}`;
}

function findBoundProfile(ctx: ExtensionContext): string | undefined {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "custom" && entry.customType === "optchat.profile") {
      const data: unknown = entry.data;
      if (isRecord(data) && typeof data["name"] === "string" && data["name"].length > 0) {
        return data["name"];
      }
    }
  }
  return undefined;
}

function cloneProfileMemory(sourceDir: string, targetDir: string): void {
  if (!existsSync(sourceDir)) return;
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  for (const name of ["main", "tree", "images", "view.json", "config.json", "AGENTS.md"]) {
    const from = resolve(sourceDir, name);
    const to = resolve(targetDir, name);
    if (!existsSync(from)) continue;
    cpSync(from, to, { recursive: true, force: true });
  }
}

function ensureProfileDir(
  profilesRaw: unknown,
  profilesUrl: string,
  memoryHome: string,
  profile: string,
): string {
  const dir = resolve(memoryHome, "profiles", profile);
  if (!existsSync(dir)) {
    callExport(profilesRaw, "createProfile", profilesUrl, [profile]);
    return dir;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(resolve(dir, "config.json"))) {
    const defaults: unknown = isRecord(profilesRaw) ? Reflect.get(profilesRaw, "defaults") : {};
    callExport(profilesRaw, "saveConfig", profilesUrl, [dir, isRecord(defaults) ? defaults : {}]);
  }
  if (!existsSync(resolve(dir, "AGENTS.md"))) {
    writeFileSync(resolve(dir, "AGENTS.md"), `# ${profile}\n`);
  }
  return dir;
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

interface ProfileSelection {
  readonly profileName: string;
  readonly isPerSessionFork: boolean;
  readonly isEphemeral: boolean;
}

function readFlagProfile(pi: ExtensionAPI): string | undefined {
  const rawFlag = pi.getFlag("optchat-profile");
  if (typeof rawFlag !== "string") return undefined;
  const trimmed = rawFlag.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveSessionProfile(
  ctx: ExtensionContext,
  reason: string,
  bound: string | undefined,
  flagProfile: string | undefined,
  configuredProfile: string | undefined,
): ProfileSelection | undefined {
  if (bound !== undefined && flagProfile !== undefined && flagProfile !== bound) {
    return undefined;
  }
  const isEphemeralSession = ctx.sessionManager.getSessionFile() === undefined;
  const isPerSessionFork =
    reason === "fork" && configuredProfile === undefined && flagProfile === undefined;
  if (isPerSessionFork) {
    return {
      profileName: sessionProfileName(ctx.sessionManager.getSessionId()),
      isPerSessionFork: true,
      isEphemeral: isEphemeralSession,
    };
  }
  if (bound !== undefined) {
    return { profileName: bound, isPerSessionFork: false, isEphemeral: false };
  }
  if (flagProfile !== undefined) {
    return { profileName: flagProfile, isPerSessionFork: false, isEphemeral: false };
  }
  if (isEphemeralSession) {
    return {
      profileName: sessionProfileName(ctx.sessionManager.getSessionId()),
      isPerSessionFork: false,
      isEphemeral: true,
    };
  }
  return {
    profileName: configuredProfile ?? sessionProfileName(ctx.sessionManager.getSessionId()),
    isPerSessionFork: false,
    isEphemeral: false,
  };
}

function spawnDreamWorker(
  memoryHome: string,
  args: readonly string[],
  onFinished?: (code: number, stdout: string, stderr: string) => void,
): void {
  const binPath = resolve(import.meta.dirname, "bin.ts");
  if (!existsSync(binPath)) return;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPTCHAT_HOME: memoryHome,
  };
  if (onFinished === undefined) {
    const child = spawn(process.execPath, [binPath, "dream", ...args], {
      stdio: "ignore",
      detached: true,
      env,
    });
    child.on("error", () => undefined);
    child.unref();
    return;
  }

  const child = spawn(process.execPath, [binPath, "dream", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", (error) => {
    onFinished(1, stdout, error.message);
  });
  child.on("close", (code) => {
    onFinished(code ?? 0, stdout.trim(), stderr.trim());
  });
}

function createDreamScheduler(memoryHome: string, dreamConfig: ResolvedDreamConfig) {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const triggerIfDue = (profileDir: string): void => {
    const now = new Date();
    const state = loadDreamState(profileDir);
    if (!isDreamDue(state, now, dreamConfig.hour, dreamConfig.minute)) return;
    if (readActiveDreamLock(profileDir, now) !== undefined) return;
    spawnDreamWorker(memoryHome, []);
  };

  const armNext = (profileDir: string): void => {
    stop();
    const delayMs = msUntilNextDream(new Date(), dreamConfig.hour, dreamConfig.minute);
    timer = setTimeout(() => {
      timer = undefined;
      triggerIfDue(profileDir);
      armNext(profileDir);
    }, delayMs);
    timer.unref();
  };

  const start = (profileDir: string): void => {
    if (!dreamConfig.enabled) return;
    triggerIfDue(profileDir);
    armNext(profileDir);
  };

  return { start, stop };
}

export default async function ypiOptChat(pi: ExtensionAPI): Promise<void> {
  const config = loadOptChatConfig();
  if (config === undefined) return;

  process.env["OPTCHAT_HOME"] = config.memoryHome;
  const optchatUrl = new URL("../vendor/optchat/src/index.ts", import.meta.url).href;
  const profilesUrl = new URL("../vendor/optchat/src/profiles.ts", import.meta.url).href;
  const optchatRaw: unknown = await import(optchatUrl);
  const profilesRaw: unknown = await import(profilesUrl);

  let ephemeralProfileDir: string | undefined;
  let optchatActive = false;
  const dreamScheduler = createDreamScheduler(config.memoryHome, config.dream);

  pi.events.on("ypi:optchat-active", (payload: unknown) => {
    if (isRecord(payload) && typeof payload["active"] === "boolean") {
      optchatActive = payload["active"];
    }
  });

  pi.on("session_start", (event, ctx) => {
    const bound = findBoundProfile(ctx);
    const selection = resolveSessionProfile(
      ctx,
      event.reason,
      bound,
      readFlagProfile(pi),
      config.profile,
    );
    if (selection === undefined) {
      ephemeralProfileDir = undefined;
      return;
    }

    const { profileName, isPerSessionFork, isEphemeral } = selection;
    if (isPerSessionFork && bound !== undefined && bound !== profileName) {
      const hasBranchMessages = ctx.sessionManager
        .getBranch()
        .some((entry) => entry.type === "message" || entry.type === "custom_message");
      if (hasBranchMessages) {
        cloneProfileMemory(
          resolve(config.memoryHome, "profiles", bound),
          resolve(config.memoryHome, "profiles", profileName),
        );
      }
    }
    const profileDir = ensureProfileDir(profilesRaw, profilesUrl, config.memoryHome, profileName);
    ephemeralProfileDir = isEphemeral ? profileDir : undefined;

    if (bound === undefined || profileName !== bound) {
      pi.appendEntry("optchat.profile", { name: profileName });
    }
    const compactor = resolveCompactor(ctx, config);
    if (compactor === undefined) return;
    const loaded = callExport(profilesRaw, "loadConfig", profilesUrl, [profileDir]);
    const previous = isRecord(loaded) ? loaded : {};
    callExport(profilesRaw, "saveConfig", profilesUrl, [
      profileDir,
      {
        ...previous,
        compactor,
      },
    ]);
  });

  const transientCustomTypes = [...new Set([...config.transientCustomTypes, "ypi-continue"])];
  const capabilities: OptChatCapabilities = {
    connectedWindows: false,
    subagents: false,
    ...(config.viewBudget !== undefined ? { viewBudget: config.viewBudget } : {}),
    ...(config.foldTokens !== undefined ? { foldTokens: config.foldTokens } : {}),
    ...(config.foldOnCacheExpiry ? { foldAfterIdle: cacheLifetimeMs } : {}),
    transientCustomTypes,
  };
  await Promise.resolve(callExport(optchatRaw, "default", optchatUrl, [pi, capabilities]));

  pi.on("session_start", (_event, ctx) => {
    dreamScheduler.stop();
    const activeProfile = findBoundProfile(ctx);
    if (optchatActive && isAutoMemoryProfile(activeProfile)) {
      const profileDir = resolve(config.memoryHome, "profiles", AUTO_MEMORY_PROFILE);
      dreamScheduler.start(profileDir);
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    const activeProfile = findBoundProfile(ctx);
    if (!optchatActive || !isAutoMemoryProfile(activeProfile)) {
      delete event.systemPromptOptions.sections["auto_memory"];
      return;
    }
    const profileDir = resolve(config.memoryHome, "profiles", AUTO_MEMORY_PROFILE);
    const section = renderAutoMemoryForProfile(activeProfile, profileDir);
    if (section !== undefined) {
      event.systemPromptOptions.sections["auto_memory"] = section;
    }
  });

  pi.registerCommand("dream", {
    description: "Inspect or trigger nightly Auto Memory consolidation (main profile only)",
    handler: (args, ctx) => {
      const activeProfile = findBoundProfile(ctx);
      if (!optchatActive || !isAutoMemoryProfile(activeProfile)) {
        ctx.ui.notify(
          `Auto Memory and nightly dreams only apply when the active OptChat profile is "${AUTO_MEMORY_PROFILE}".`,
          "info",
        );
        return Promise.resolve();
      }
      const profileDir = resolve(config.memoryHome, "profiles", AUTO_MEMORY_PROFILE);
      const action = args.trim().toLowerCase();
      if (action === "" || action === "status") {
        ctx.ui.notify(formatDreamStatus(profileDir), "info");
        return Promise.resolve();
      }
      if (action === "log") {
        const latest = readLatestDreamLog(profileDir);
        ctx.ui.notify(
          latest !== undefined ? `${latest.path}\n\n${latest.content}` : "No dream logs found.",
          "info",
        );
        return Promise.resolve();
      }
      if (action === "run" || action === "now" || action === "force") {
        const force = action === "force";
        if (readActiveDreamLock(profileDir) !== undefined) {
          ctx.ui.notify("A nightly dream is already running in the background.", "info");
          return Promise.resolve();
        }
        ctx.ui.notify(
          force
            ? "Started forced Auto Memory dream in the background."
            : "Started Auto Memory dream in the background.",
          "info",
        );
        spawnDreamWorker(
          config.memoryHome,
          force ? ["--force"] : ["--verbose"],
          (code, stdout, stderr) => {
            if (code !== 0) {
              ctx.ui.notify(stderr || stdout || `Dream failed (exit ${code}).`, "error");
              return;
            }
            ctx.ui.notify(stdout || "Dream finished.", "info");
          },
        );
        return Promise.resolve();
      }
      ctx.ui.notify("Usage: /dream [status | run | force | log]", "info");
      return Promise.resolve();
    },
  });

  pi.on("session_shutdown", () => {
    dreamScheduler.stop();
    optchatActive = false;
    if (ephemeralProfileDir === undefined) return;
    try {
      rmSync(ephemeralProfileDir, { recursive: true, force: true });
    } catch {
      return;
    }
    ephemeralProfileDir = undefined;
  });
}
