import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isAutoMemoryProfile, readMemoryIndex } from "./auto-memory.ts";
import { loadOptChatConfig, type ResolvedDreamConfig } from "./config.ts";
import {
  acquireDreamLock,
  applyDreamStaging,
  cleanupDreamStaging,
  countMemoryFiles,
  createDreamStaging,
  DEFAULT_DREAM_HOUR,
  DEFAULT_DREAM_MINUTE,
  dreamDirPath,
  dueDreamSlotDate,
  formatLocalDate,
  isDreamDue,
  loadDreamState,
  openReadOnlyOptChatMemory,
  readActiveDreamLock,
  readLatestDreamLog,
  saveDreamState,
  writeDreamRunLog,
  type DreamMergeResult,
  type DreamStaging,
  type DreamState,
  type ReadOnlyOptChatSnapshot,
} from "./dream-store.ts";
import { DREAM_TOOL_NAMES, registerDreamTools } from "./dream-tools.ts";
import {
  AUTO_MEMORY_PROFILE,
  buildDreamPrompt,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
} from "./memory-prompts.ts";

export const LAUNCH_AGENT_LABEL = "com.ypi.nightly-dream";
const FIRST_RUN_LOOKBACK_DAYS = 7;
const FIRST_RUN_LOOKBACK_MS = FIRST_RUN_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
const FALLBACK_FORCE_LOOKBACK_MESSAGES = 100;

export interface DreamExecutionInput {
  readonly staging: DreamStaging;
  readonly snapshot: ReadOnlyOptChatSnapshot;
  readonly prompt: string;
  readonly dreamConfig: ResolvedDreamConfig;
  readonly profileDir: string;
  readonly agentDir: string;
  readonly packageRoot: string;
}

interface DreamExecutionOutput {
  readonly summary: string;
  readonly turns: number;
  readonly model: string;
}

type DreamExecutor = (input: DreamExecutionInput) => Promise<DreamExecutionOutput>;

interface RunDreamOptions {
  readonly memoryHome?: string;
  readonly profileName?: string;
  readonly force?: boolean;
  readonly checkSchedule?: boolean;
  readonly now?: Date;
  readonly agentDir?: string;
  readonly packageRoot?: string;
  readonly dreamConfig?: ResolvedDreamConfig;
  readonly execute?: DreamExecutor;
  readonly env?: NodeJS.ProcessEnv;
}

type DreamResult =
  | {
      readonly status: "ok";
      readonly runId: string;
      readonly logPath: string;
      readonly summary: string;
      readonly merge: DreamMergeResult;
      readonly state: DreamState;
    }
  | {
      readonly status: "skipped";
      readonly reason:
        | "not_main_profile"
        | "profile_missing"
        | "already_dreamed_today"
        | "no_messages"
        | "no_new_messages"
        | "already_running";
    }
  | {
      readonly status: "failed";
      readonly runId: string;
      readonly logPath: string;
      readonly error: string;
      readonly state: DreamState;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveAgentDirFromEnv(env: NodeJS.ProcessEnv): string {
  const configured = env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured.replace(/^~(?=\/|$)/u, homedir()));
  }
  return getAgentDir();
}

function defaultDreamConfig(): ResolvedDreamConfig {
  return {
    enabled: true,
    provider: undefined,
    model: undefined,
    thinking: undefined,
    hour: DEFAULT_DREAM_HOUR,
    minute: DEFAULT_DREAM_MINUTE,
    maxTurns: 25,
    timeoutMs: 600_000,
  };
}

function readProfileSubagentModel(
  profileDir: string,
):
  | { readonly provider: string; readonly model: string; readonly thinking?: ThinkingLevel }
  | undefined {
  const file = join(profileDir, "config.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(raw) || !isRecord(raw["subagent"])) return undefined;
    const subagent = raw["subagent"];
    const provider = subagent["provider"];
    const model = subagent["model"];
    const thinking = subagent["thinking"];
    if (typeof provider !== "string" || typeof model !== "string") return undefined;
    const validThinking =
      thinking === "off" ||
      thinking === "minimal" ||
      thinking === "low" ||
      thinking === "medium" ||
      thinking === "high" ||
      thinking === "xhigh" ||
      thinking === "max"
        ? thinking
        : undefined;
    return {
      provider,
      model,
      ...(validThinking !== undefined ? { thinking: validThinking } : {}),
    };
  } catch {
    return undefined;
  }
}

function isUsableModel(
  registry: ModelRegistry,
  provider: string,
  id: string,
): Model<Api> | undefined {
  const candidate = registry
    .getAll()
    .find((model) => model.provider === provider && model.id === id);
  if (candidate === undefined) return undefined;
  return candidate.provider === "tier" || registry.hasConfiguredAuth(candidate)
    ? candidate
    : undefined;
}

function resolveDreamModel(
  registry: ModelRegistry,
  profileDir: string,
  dreamConfig: ResolvedDreamConfig,
): { readonly model: Model<Api>; readonly thinking: ThinkingLevel } {
  const thinking = dreamConfig.thinking ?? "medium";

  if (dreamConfig.provider !== undefined && dreamConfig.model !== undefined) {
    const explicit = isUsableModel(registry, dreamConfig.provider, dreamConfig.model);
    if (explicit !== undefined) return { model: explicit, thinking };
  }

  const tierDefault = isUsableModel(registry, "tier", "default");
  if (tierDefault !== undefined) return { model: tierDefault, thinking };

  const profileSubagent = readProfileSubagentModel(profileDir);
  if (profileSubagent !== undefined) {
    const candidate = isUsableModel(registry, profileSubagent.provider, profileSubagent.model);
    if (candidate !== undefined) {
      return {
        model: candidate,
        thinking: dreamConfig.thinking ?? profileSubagent.thinking ?? "medium",
      };
    }
  }

  const preferredFallbacks: readonly (readonly [string, string])[] = [
    ["openai-codex", "gpt-6.2-sol"],
    ["anthropic", "claude-sonnet-5-5"],
    ["anthropic", "claude-opus-5-5"],
    ["google-vertex", "gemini-4-neon"],
  ];
  for (const [provider, id] of preferredFallbacks) {
    const candidate = isUsableModel(registry, provider, id);
    if (candidate !== undefined) return { model: candidate, thinking };
  }

  const firstAvailable = registry.getAvailable()[0];
  if (firstAvailable !== undefined) return { model: firstAvailable, thinking };

  throw new Error("No available model with configured auth for nightly dream.");
}

function isAllowedDreamExtensionPath(resolvedPath: string): boolean {
  const lower = resolvedPath.toLowerCase();
  if (lower.includes("optchat")) return false;
  if (lower.includes("pi-tiers")) return true;
  if (lower.includes("anthropic-auth")) return true;
  return false;
}

const DREAM_SYSTEM_PROMPT = `You are a background memory consolidation agent running an isolated nightly dream.
Follow the 5-phase dream workflow in the user prompt carefully and concisely.
Never speculate about files or symbols you have not verified.
Keep all writes strictly inside the memory directory and AGENTS.md paths provided in the prompt.
When finished, return a brief plain-text summary of what changed (or "Nothing to update.").`;

async function executeDreamSession(input: DreamExecutionInput): Promise<DreamExecutionOutput> {
  const settingsManager = SettingsManager.inMemory({
    ...SettingsManager.create(input.staging.root, input.agentDir).getSettings(),
    cacheWarming: "off",
  });

  const bundledPiTiers = resolve(input.packageRoot, "node_modules/pi-tiers/src/index.ts");
  const additionalExtensionPaths = existsSync(bundledPiTiers) ? [bundledPiTiers] : [];

  const loader = new DefaultResourceLoader({
    cwd: input.staging.root,
    agentDir: input.agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths,
    extensionsOverride: (base) => {
      const seen = new Set<string>();
      const filtered = base.extensions.filter((ext) => {
        if (!isAllowedDreamExtensionPath(ext.resolvedPath)) return false;
        const key = ext.resolvedPath.toLowerCase().includes("pi-tiers")
          ? "pi-tiers"
          : ext.resolvedPath;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { ...base, extensions: filtered };
    },
    extensionFactories: [
      (pi) => {
        registerDreamTools(pi, input.staging, input.snapshot);
        pi.on("before_agent_start", (event) => {
          event.systemPromptOptions.customPrompt = DREAM_SYSTEM_PROMPT;
          event.systemPromptOptions.contextFiles = [];
        });
      },
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: input.staging.root,
    agentDir: input.agentDir,
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.inMemory(),
    noTools: "builtin",
    tools: [...DREAM_TOOL_NAMES],
  });

  let turns = 0;
  let hitMaxTurns = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await session.bindExtensions({});
    const registry = new ModelRegistry(session.modelRuntime);
    const { model, thinking } = resolveDreamModel(registry, input.profileDir, input.dreamConfig);
    await session.setModel(model);
    session.setThinkingLevel(thinking);
    const modelLabel = `${model.provider}/${model.id} (${session.thinkingLevel})`;

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_end") {
        turns += 1;
        if (turns >= input.dreamConfig.maxTurns && !hitMaxTurns) {
          hitMaxTurns = true;
          void session.abort();
        }
      }
    });

    timer = setTimeout(() => {
      timedOut = true;
      void session.abort();
    }, input.dreamConfig.timeoutMs);
    timer.unref();

    const userPrompt = `${input.snapshot.viewText}\n\n${input.prompt}`;
    try {
      await session.prompt(userPrompt);
    } finally {
      unsubscribe();
      clearTimeout(timer);
    }

    if (timedOut) {
      throw new Error(`Dream timed out after ${input.dreamConfig.timeoutMs}ms.`);
    }
    if (hitMaxTurns) {
      throw new Error(`Dream exceeded max turns (${input.dreamConfig.maxTurns}).`);
    }

    const lastAssistant = session.messages.findLast((msg) => msg.role === "assistant");
    if (lastAssistant?.role === "assistant") {
      if (lastAssistant.stopReason === "error") {
        throw new Error(`Dream model error: ${lastAssistant.errorMessage ?? "unknown error"}`);
      }
      if (lastAssistant.stopReason === "aborted") {
        throw new Error("Dream run was aborted.");
      }
    }

    const rawText = session.getLastAssistantText()?.trim() ?? "";
    const summary = rawText.length > 0 ? rawText : "Nothing to update.";
    return {
      summary,
      turns,
      model: modelLabel,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch {
      void 0;
    }
    try {
      session.dispose();
    } catch {
      void 0;
    }
  }
}

function computeReviewStartMessageId(
  state: DreamState,
  snapshot: ReadOnlyOptChatSnapshot,
  now: Date,
  force: boolean,
): number | undefined {
  if (snapshot.messageCount === 0) return undefined;

  if (state.lastMessageId !== undefined) {
    const nextId = state.lastMessageId + 1;
    if (nextId < snapshot.messageCount) return nextId;
    if (!force) return undefined;
    return Math.max(0, snapshot.messageCount - FALLBACK_FORCE_LOOKBACK_MESSAGES);
  }

  const cutoffMs = now.getTime() - FIRST_RUN_LOOKBACK_MS;
  const recentStart = snapshot.findFirstMessageSince(cutoffMs);
  if (recentStart !== undefined) return recentStart;
  if (!force) return undefined;
  return Math.max(0, snapshot.messageCount - FALLBACK_FORCE_LOOKBACK_MESSAGES);
}

interface ResolvedDreamContext {
  readonly profileName: string;
  readonly profileDir: string;
  readonly agentDir: string;
  readonly packageRoot: string;
  readonly dreamConfig: ResolvedDreamConfig;
  readonly now: Date;
  readonly force: boolean;
  readonly checkSchedule: boolean;
}

function resolveMemoryHome(
  explicit: string | undefined,
  configured: string | undefined,
  agentDir: string,
  env: NodeJS.ProcessEnv,
): string {
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const envHome = env["OPTCHAT_HOME"]?.trim();
  if (envHome !== undefined && envHome.length > 0) {
    return resolve(envHome.replace(/^~(?=\/|$)/u, homedir()));
  }
  return configured ?? join(agentDir, "ypi", "optchat");
}

function resolveDreamContext(options: RunDreamOptions): ResolvedDreamContext {
  const env = options.env ?? process.env;
  const loadedConfig = loadOptChatConfig(process.cwd(), undefined, env);
  const agentDir = options.agentDir ?? resolveAgentDirFromEnv(env);
  const memoryHome = resolveMemoryHome(options.memoryHome, loadedConfig?.memoryHome, agentDir, env);
  const profileName = options.profileName ?? AUTO_MEMORY_PROFILE;
  return {
    profileName,
    profileDir: resolve(memoryHome, "profiles", profileName),
    agentDir,
    packageRoot: options.packageRoot ?? resolve(import.meta.dirname, ".."),
    dreamConfig: options.dreamConfig ?? loadedConfig?.dream ?? defaultDreamConfig(),
    now: options.now ?? new Date(),
    force: options.force === true,
    checkSchedule: options.checkSchedule === true,
  };
}

function commitDreamSuccess(params: {
  readonly ctx: ResolvedDreamContext;
  readonly priorState: DreamState;
  readonly snapshot: ReadOnlyOptChatSnapshot;
  readonly staging: DreamStaging;
  readonly output: DreamExecutionOutput;
  readonly runId: string;
  readonly startedAt: string;
  readonly startedMs: number;
  readonly reviewStartMessageId: number;
}): DreamResult {
  const { ctx, priorState, snapshot, staging, output, runId, startedAt, startedMs } = params;
  const merge = applyDreamStaging(ctx.profileDir, staging);
  const finishedAt = new Date().toISOString();
  const nextLastMessageId =
    merge.deferred.length === 0 ? snapshot.lastMessageId : priorState.lastMessageId;

  const nextState: DreamState = {
    lastDreamDate: dueDreamSlotDate(ctx.now, ctx.dreamConfig.hour, ctx.dreamConfig.minute),
    lastDreamAt: finishedAt,
    ...(nextLastMessageId !== undefined ? { lastMessageId: nextLastMessageId } : {}),
    lastAttemptAt: finishedAt,
    lastStatus: "ok",
    lastSummary: output.summary,
    lastRunId: runId,
    ...(merge.deferred.length > 0 ? { deferredFiles: [...merge.deferred] } : {}),
    consecutiveFailures: 0,
  };
  saveDreamState(ctx.profileDir, nextState);

  const logPath = writeDreamRunLog(ctx.profileDir, {
    runId,
    profile: ctx.profileName,
    startedAt,
    finishedAt,
    durationMs: Date.now() - startedMs,
    status: "ok",
    model: output.model,
    turns: output.turns,
    reviewFromId: params.reviewStartMessageId,
    reviewToId: snapshot.lastMessageId,
    totalMessages: snapshot.messageCount,
    merge,
    summary: output.summary,
  });

  return { status: "ok", runId, logPath, summary: output.summary, merge, state: nextState };
}

function recordDreamFailure(params: {
  readonly ctx: ResolvedDreamContext;
  readonly priorState: DreamState;
  readonly snapshot: ReadOnlyOptChatSnapshot;
  readonly runId: string;
  readonly startedAt: string;
  readonly startedMs: number;
  readonly reviewStartMessageId: number;
  readonly error: unknown;
}): DreamResult {
  const { ctx, priorState, snapshot, runId, startedAt, startedMs } = params;
  const message = errorText(params.error);
  const finishedAt = new Date().toISOString();
  const failedState: DreamState = {
    ...priorState,
    lastAttemptAt: finishedAt,
    lastStatus: "failed",
    lastError: message,
    lastRunId: runId,
    consecutiveFailures: priorState.consecutiveFailures + 1,
  };
  saveDreamState(ctx.profileDir, failedState);

  const logPath = writeDreamRunLog(ctx.profileDir, {
    runId,
    profile: ctx.profileName,
    startedAt,
    finishedAt,
    durationMs: Date.now() - startedMs,
    status: "failed",
    reviewFromId: params.reviewStartMessageId,
    reviewToId: snapshot.lastMessageId,
    totalMessages: snapshot.messageCount,
    error: message,
  });

  return { status: "failed", runId, logPath, error: message, state: failedState };
}

export async function runDream(options: RunDreamOptions = {}): Promise<DreamResult> {
  const ctx = resolveDreamContext(options);
  if (!isAutoMemoryProfile(ctx.profileName)) {
    return { status: "skipped", reason: "not_main_profile" };
  }
  if (!existsSync(ctx.profileDir)) {
    return { status: "skipped", reason: "profile_missing" };
  }

  const priorState = loadDreamState(ctx.profileDir);
  if (
    !ctx.force &&
    ctx.checkSchedule &&
    !isDreamDue(priorState, ctx.now, ctx.dreamConfig.hour, ctx.dreamConfig.minute)
  ) {
    return { status: "skipped", reason: "already_dreamed_today" };
  }

  const snapshot = await openReadOnlyOptChatMemory(ctx.profileDir);
  if (snapshot.messageCount === 0) {
    return { status: "skipped", reason: "no_messages" };
  }

  const reviewStartMessageId = computeReviewStartMessageId(
    priorState,
    snapshot,
    ctx.now,
    ctx.force,
  );
  if (reviewStartMessageId === undefined) {
    return { status: "skipped", reason: "no_new_messages" };
  }

  const runId = randomUUID().slice(0, 8);
  const lock = acquireDreamLock(ctx.profileDir, runId, ctx.now);
  if (lock === undefined) {
    return { status: "skipped", reason: "already_running" };
  }

  const startedMs = Date.now();
  const startedAt = ctx.now.toISOString();
  let staging: DreamStaging | undefined;

  try {
    staging = createDreamStaging(ctx.profileDir, runId);
    const prompt = buildDreamPrompt({
      memoryDir: staging.memoryDir,
      agentsMdPath: staging.agentsMdPath,
      lastDreamAt:
        priorState.lastDreamAt ??
        `never (first dream - reviewing last ${FIRST_RUN_LOOKBACK_DAYS} days)`,
      lastMessageId:
        priorState.lastMessageId !== undefined
          ? String(priorState.lastMessageId)
          : `none (first dream - starting at message ${reviewStartMessageId})`,
      reviewStartMessageId,
      currentMessageCount: snapshot.messageCount,
      today: formatLocalDate(ctx.now),
    });

    const executor = options.execute ?? executeDreamSession;
    const output = await executor({
      staging,
      snapshot,
      prompt,
      dreamConfig: ctx.dreamConfig,
      profileDir: ctx.profileDir,
      agentDir: ctx.agentDir,
      packageRoot: ctx.packageRoot,
    });

    return commitDreamSuccess({
      ctx,
      priorState,
      snapshot,
      staging,
      output,
      runId,
      startedAt,
      startedMs,
      reviewStartMessageId,
    });
  } catch (error) {
    return recordDreamFailure({
      ctx,
      priorState,
      snapshot,
      runId,
      startedAt,
      startedMs,
      reviewStartMessageId,
      error,
    });
  } finally {
    if (staging !== undefined) cleanupDreamStaging(staging);
    lock.release();
  }
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function launchAgentPlistPath(home: string = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

interface LaunchAgentOptions {
  readonly nodeBin: string;
  readonly ypiBin: string;
  readonly profileDir: string;
  readonly hour: number;
  readonly minute: number;
  readonly env: NodeJS.ProcessEnv;
}

export function buildLaunchAgentPlist(options: LaunchAgentOptions): string {
  const logFile = resolve(dreamDirPath(options.profileDir), "launchd.log");
  const envEntries: (readonly [string, string])[] = [
    ["HOME", options.env["HOME"] ?? homedir()],
    ["PATH", options.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin"],
  ];
  const agentDir = options.env["PI_CODING_AGENT_DIR"]?.trim();
  if (agentDir !== undefined && agentDir.length > 0) {
    envEntries.push(["PI_CODING_AGENT_DIR", agentDir]);
  }
  const optchatHome = options.env["OPTCHAT_HOME"]?.trim();
  if (optchatHome !== undefined && optchatHome.length > 0) {
    envEntries.push(["OPTCHAT_HOME", optchatHome]);
  }

  const envXml = envEntries
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(options.nodeBin)}</string>
    <string>${xmlEscape(options.ypiBin)}</string>
    <string>dream</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${options.hour}</integer>
    <key>Minute</key>
    <integer>${options.minute}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

function installDreamSchedule(
  memoryHome: string,
  dreamConfig: ResolvedDreamConfig,
  env: NodeJS.ProcessEnv = process.env,
): { readonly plistPath: string; readonly loaded: boolean; readonly detail: string } {
  if (process.platform !== "darwin") {
    throw new Error("Automatic LaunchAgent installation is only supported on macOS.");
  }
  const profileDir = resolve(memoryHome, "profiles", AUTO_MEMORY_PROFILE);
  mkdirSync(dreamDirPath(profileDir), { recursive: true, mode: 0o700 });
  const plistPath = launchAgentPlistPath(env["HOME"] ?? homedir());
  mkdirSync(dirname(plistPath), { recursive: true });
  const ypiBin = resolve(import.meta.dirname, "bin.ts");
  const plist = buildLaunchAgentPlist({
    nodeBin: process.execPath,
    ypiBin,
    profileDir,
    hour: dreamConfig.hour,
    minute: dreamConfig.minute,
    env,
  });
  writeFileSync(plistPath, plist, { mode: 0o644 });

  const uid = process.getuid?.();
  if (uid === undefined) {
    return { plistPath, loaded: false, detail: "Wrote plist (could not read UID for launchctl)." };
  }
  const domain = `gui/${uid}`;
  spawnSync("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`], { encoding: "utf8" });
  const bootstrap = spawnSync("launchctl", ["bootstrap", domain, plistPath], { encoding: "utf8" });
  if (bootstrap.status === 0) {
    return {
      plistPath,
      loaded: true,
      detail: `Installed and loaded ${LAUNCH_AGENT_LABEL} for ${String(dreamConfig.hour).padStart(2, "0")}:${String(dreamConfig.minute).padStart(2, "0")} local time.`,
    };
  }
  const err = (bootstrap.stderr || bootstrap.stdout || "").trim();
  return {
    plistPath,
    loaded: false,
    detail: `Wrote ${plistPath}, but launchctl bootstrap failed: ${err || `exit ${String(bootstrap.status)}`}`,
  };
}

function uninstallDreamSchedule(env: NodeJS.ProcessEnv = process.env): string {
  const plistPath = launchAgentPlistPath(env["HOME"] ?? homedir());
  const uid = process.getuid?.();
  if (process.platform === "darwin" && uid !== undefined) {
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCH_AGENT_LABEL}`], { encoding: "utf8" });
  }
  if (existsSync(plistPath)) {
    rmSync(plistPath, { force: true });
    return `Removed ${plistPath} and unloaded ${LAUNCH_AGENT_LABEL}.`;
  }
  return `No schedule installed at ${plistPath}.`;
}

export function formatDreamStatus(
  profileDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const state = loadDreamState(profileDir);
  const activeLock = readActiveDreamLock(profileDir);
  const indexContent = readMemoryIndex(profileDir);
  const indexLines = indexContent === undefined ? 0 : indexContent.split(/\r?\n/u).length;
  const indexBytes = indexContent === undefined ? 0 : Buffer.byteLength(indexContent, "utf8");
  const fileCount = countMemoryFiles(profileDir);
  const plistPath = launchAgentPlistPath(env["HOME"] ?? homedir());
  const scheduleInstalled = process.platform === "darwin" && existsSync(plistPath);
  const latestLog = readLatestDreamLog(profileDir);

  const lines = [
    `Profile: ${AUTO_MEMORY_PROFILE} (${profileDir})`,
    `Memory files: ${fileCount} (MEMORY.md: ${indexLines}/${MEMORY_INDEX_MAX_LINES} lines, ${indexBytes}/${MEMORY_INDEX_MAX_BYTES} bytes)`,
    `Active dream: ${activeLock !== undefined ? `running (PID ${activeLock.pid}, run ${activeLock.runId}, started ${activeLock.startedAt})` : "idle"}`,
    `Last dream date: ${state.lastDreamDate ?? "never"}`,
    `Last dream at: ${state.lastDreamAt ?? "never"}`,
    `Last message cursor: ${state.lastMessageId !== undefined ? String(state.lastMessageId) : "none"}`,
    `Last status: ${state.lastStatus ?? "never run"}`,
    `Schedule (launchd): ${scheduleInstalled ? `installed (${plistPath})` : "not installed"}`,
  ];
  if (state.deferredFiles !== undefined && state.deferredFiles.length > 0) {
    lines.push(`Deferred conflicts: ${state.deferredFiles.join(", ")}`);
  }
  if (state.lastError !== undefined) {
    lines.push(`Last error: ${state.lastError}`);
  }
  if (state.lastSummary !== undefined) {
    lines.push(`Last summary: ${state.lastSummary}`);
  }
  if (latestLog !== undefined) {
    lines.push(`Latest log: ${latestLog.path}`);
  }
  return lines.join("\n");
}

function formatDreamCliHelp(): string {
  return [
    "ypi dream - Nightly Auto Memory consolidation for the main OptChat profile",
    "",
    "Usage:",
    "  ypi dream [options]",
    "",
    "Options:",
    "  --force                 Run now even if already dreamed today or no new messages",
    "  --status                Show last dream status, cursor, memory size, and schedule",
    "  --log                   Print the latest dream run log",
    "  --install-schedule      Install macOS launchd 3:00 AM LaunchAgent",
    "  --uninstall-schedule    Remove macOS launchd LaunchAgent",
    "  --help, -h              Show this help",
  ].join("\n");
}

export async function runDreamCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${formatDreamCliHelp()}\n`);
    return 0;
  }

  const config = loadOptChatConfig(process.cwd(), undefined, env);
  const agentDir = resolveAgentDirFromEnv(env);
  const memoryHome = resolveMemoryHome(undefined, config?.memoryHome, agentDir, env);
  const dreamConfig = config?.dream ?? defaultDreamConfig();
  const profileDir = resolve(memoryHome, "profiles", AUTO_MEMORY_PROFILE);

  if (argv.includes("--install-schedule")) {
    const installed = installDreamSchedule(memoryHome, dreamConfig, env);
    process.stdout.write(`${installed.detail}\n`);
    return installed.loaded ? 0 : 1;
  }

  if (argv.includes("--uninstall-schedule")) {
    process.stdout.write(`${uninstallDreamSchedule(env)}\n`);
    return 0;
  }

  if (argv.includes("--status")) {
    process.stdout.write(`${formatDreamStatus(profileDir, env)}\n`);
    return 0;
  }

  if (argv.includes("--log")) {
    const latest = readLatestDreamLog(profileDir);
    if (latest === undefined) {
      process.stdout.write("No dream logs found.\n");
      return 0;
    }
    process.stdout.write(`=== ${latest.path} ===\n${latest.content}`);
    return 0;
  }

  const force = argv.includes("--force");
  const result = await runDream({
    memoryHome,
    profileName: AUTO_MEMORY_PROFILE,
    force,
    checkSchedule: !force,
    agentDir,
    dreamConfig,
    env,
  });

  if (result.status === "skipped") {
    if (force || argv.includes("--verbose")) {
      process.stdout.write(`Dream skipped: ${result.reason}\n`);
    }
    return 0;
  }

  if (result.status === "failed") {
    process.stderr.write(
      `Dream failed (${result.runId}): ${result.error}\nLog: ${result.logPath}\n`,
    );
    return 1;
  }

  process.stdout.write(
    `Dream completed (${result.runId}): ${result.summary}\nLog: ${result.logPath}\n`,
  );
  return 0;
}
