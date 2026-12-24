import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const MODEL_CONTEXT_LIMIT = Number.POSITIVE_INFINITY;
const DEFAULT_COMPACTOR_PROVIDER = "tier";
const DEFAULT_COMPACTOR_MODEL = "compact";
const DEFAULT_DREAM_HOUR = 3;
const DEFAULT_DREAM_MINUTE = 0;
const DEFAULT_DREAM_MAX_TURNS = 25;
const DEFAULT_DREAM_TIMEOUT_MS = 600_000;

const ProfileNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const DreamConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinking: ThinkingLevelSchema.optional(),
  hour: z.number().int().min(0).max(23).default(DEFAULT_DREAM_HOUR),
  minute: z.number().int().min(0).max(59).default(DEFAULT_DREAM_MINUTE),
  maxTurns: z.number().int().min(1).max(200).default(DEFAULT_DREAM_MAX_TURNS),
  timeoutMs: z.number().int().min(10_000).max(3_600_000).default(DEFAULT_DREAM_TIMEOUT_MS),
});

const OptChatConfigSchema = z.object({
  enabled: z.boolean().default(true),
  memoryHome: z.string().min(1).optional(),
  profile: ProfileNameSchema.optional(),
  compactorProvider: z.string().min(1).optional(),
  compactorModel: z.string().min(1).optional(),
  thinking: ThinkingLevelSchema.default("low"),
  mode: z.enum(["fold", "tree"]).default("fold"),
  foldTokens: z.number().int().positive().optional(),
  foldOnCacheExpiry: z.boolean().default(true),
  viewBudget: z.number().int().positive().optional(),
  transientCustomTypes: z.array(z.string().min(1)).default([]),
  dream: DreamConfigSchema.optional(),
});

type OptChatConfig = z.infer<typeof OptChatConfigSchema>;

export interface ResolvedDreamConfig {
  readonly enabled: boolean;
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly thinking: OptChatConfig["thinking"] | undefined;
  readonly hour: number;
  readonly minute: number;
  readonly maxTurns: number;
  readonly timeoutMs: number;
}

export interface ResolvedOptChatConfig {
  readonly configPath: string | undefined;
  readonly memoryHome: string;
  readonly profile: string | undefined;
  readonly compactorProvider: string;
  readonly compactorModel: string;
  readonly thinking: OptChatConfig["thinking"];
  readonly foldTokens: number | undefined;
  readonly foldOnCacheExpiry: boolean;
  readonly viewBudget: number | undefined;
  readonly transientCustomTypes: readonly string[];
  readonly dream: ResolvedDreamConfig;
}

export function sessionProfileName(sessionId: string): string {
  const cleaned = sessionId.toLowerCase().replaceAll(/[^a-z0-9_-]/gu, "");
  const suffix = cleaned.length > 0 ? cleaned.slice(0, 20) : Date.now().toString(36);
  return `s-${suffix}`;
}

export function resolveAgentDir(env: NodeJS.ProcessEnv): string {
  const configured = env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured.replace(/^~(?=\/|$)/u, homedir()));
  }
  return join(homedir(), ".pi", "agent");
}

function expandPath(raw: string, baseDir: string): string {
  if (raw === "~" || raw.startsWith("~/")) {
    return resolve(homedir(), raw.slice(2));
  }
  return resolve(baseDir, raw);
}

function isFalseFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return (
    normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no"
  );
}

function isDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  return isFalseFlag(env["YPI_OPTCHAT"]);
}

function parseDreamModelEnv(
  env: NodeJS.ProcessEnv,
): { readonly provider: string; readonly model: string } | undefined {
  const raw = env["YPI_DREAM_MODEL"]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash >= raw.length - 1) return undefined;
  return {
    provider: raw.slice(0, slash),
    model: raw.slice(slash + 1),
  };
}

function resolveDreamConfig(
  configured: z.infer<typeof DreamConfigSchema> | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedDreamConfig {
  const base = DreamConfigSchema.parse(configured ?? {});
  const envModel = parseDreamModelEnv(env);
  const envThinkingRaw = env["YPI_DREAM_THINKING"]?.trim() ?? "";
  const envThinking =
    envThinkingRaw.length > 0 ? ThinkingLevelSchema.parse(envThinkingRaw) : undefined;

  return {
    enabled: !isFalseFlag(env["YPI_DREAM"]) && base.enabled,
    provider: envModel?.provider ?? base.provider,
    model: envModel?.model ?? base.model,
    thinking: envThinking ?? base.thinking,
    hour: base.hour,
    minute: base.minute,
    maxTurns: base.maxTurns,
    timeoutMs: base.timeoutMs,
  };
}

function findOptChatConfigPath(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const agentDir = resolveAgentDir(env);
  const candidates = [
    env["YPI_OPTCHAT_CONFIG"]?.trim(),
    resolve(cwd, ".pi", "optchat.json"),
    resolve(agentDir, "optchat.json"),
  ];
  return candidates.find(
    (candidate): candidate is string =>
      candidate !== undefined && candidate.length > 0 && existsSync(candidate),
  );
}

function resolveProfileFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env["YPI_OPTCHAT_PROFILE"]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  return ProfileNameSchema.parse(raw);
}

export function loadOptChatConfig(
  cwd: string = process.cwd(),
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedOptChatConfig | undefined {
  if (isDisabledByEnv(env)) return undefined;

  const agentDir = resolveAgentDir(env);
  const defaultMemoryHome = join(agentDir, "ypi", "optchat");
  const configPath = explicitPath ?? findOptChatConfigPath(cwd, env);
  const envProfile = resolveProfileFromEnv(env);

  if (configPath === undefined || !existsSync(configPath)) {
    return {
      configPath: undefined,
      memoryHome: defaultMemoryHome,
      profile: envProfile,
      compactorProvider: DEFAULT_COMPACTOR_PROVIDER,
      compactorModel: DEFAULT_COMPACTOR_MODEL,
      thinking: "low",
      foldTokens: MODEL_CONTEXT_LIMIT,
      foldOnCacheExpiry: true,
      viewBudget: undefined,
      transientCustomTypes: [],
      dream: resolveDreamConfig(undefined, env),
    };
  }

  const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  const parsed = OptChatConfigSchema.parse(raw);
  if (!parsed.enabled) return undefined;

  const baseDir = dirname(configPath);
  const memoryHome =
    parsed.memoryHome === undefined ? defaultMemoryHome : expandPath(parsed.memoryHome, baseDir);

  return {
    configPath,
    memoryHome,
    profile: envProfile ?? parsed.profile,
    compactorProvider: parsed.compactorProvider ?? DEFAULT_COMPACTOR_PROVIDER,
    compactorModel: parsed.compactorModel ?? DEFAULT_COMPACTOR_MODEL,
    thinking: parsed.thinking,
    foldTokens: parsed.mode === "fold" ? (parsed.foldTokens ?? MODEL_CONTEXT_LIMIT) : undefined,
    foldOnCacheExpiry: parsed.foldOnCacheExpiry,
    viewBudget: parsed.viewBudget,
    transientCustomTypes: parsed.transientCustomTypes,
    dream: resolveDreamConfig(parsed.dream, env),
  };
}

export function resolveMemoryHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["OPTCHAT_HOME"]?.trim();
  if (explicit !== undefined && explicit.length > 0) return expandPath(explicit, process.cwd());
  const configured = loadOptChatConfig(process.cwd(), undefined, env)?.memoryHome;
  return configured ?? join(resolveAgentDir(env), "ypi", "optchat");
}
