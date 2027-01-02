import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { customSessionDir, latestChatFile } from "./chats.ts";
import { ChatNameSchema, chatPath, loadOptChatConfig, resolveAgentDir } from "./config.ts";

interface BundledExtension {
  readonly id: string;
  readonly relativePath: string;
  readonly packageHints: readonly string[];
}

export interface LaunchOptions {
  readonly packageRoot?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly interactive?: boolean;
}

interface NamedChat {
  readonly name: string;
  readonly dir: string;
  readonly file: string | undefined;
}

export interface LaunchPlan {
  readonly kind: "help" | "exec";
  readonly piBin: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly chat?: NamedChat;
}

const PASSTHROUGH_SUBCOMMANDS = new Set([
  "install",
  "remove",
  "uninstall",
  "update",
  "list",
  "config",
  "auth",
  "mcp",
]);

const BUNDLED_PACKAGES: readonly BundledExtension[] = [
  {
    id: "pi-tiers",
    relativePath: "node_modules/pi-tiers/src/index.ts",
    packageHints: ["pi-tiers"],
  },
  {
    id: "pi-web-access",
    relativePath: "node_modules/pi-web-access/dist",
    packageHints: ["pi-web-access"],
  },
  {
    id: "pi-fff",
    relativePath: "node_modules/@ff-labs/pi-fff/src/index.ts",
    packageHints: ["@ff-labs/pi-fff", "pi-fff"],
  },
];

const CORE_EXTENSIONS: readonly string[] = [
  "src/secret-filter.ts",
  "src/generation-timeout.ts",
  "src/async-bash.ts",
  "src/optchat.ts",
  "src/tui.ts",
  "src/hub.ts",
  "src/calm.ts",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readConfiguredPackageSources(settingsPath: string): readonly string[] {
  if (!existsSync(settingsPath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed["packages"])) return [];
    const sources: string[] = [];
    for (const entry of parsed["packages"]) {
      if (typeof entry === "string") {
        sources.push(entry);
      } else if (isRecord(entry) && typeof entry["source"] === "string") {
        sources.push(entry["source"]);
      }
    }
    return sources;
  } catch {
    return [];
  }
}

function hasAnySourceMatch(sources: readonly string[], hints: readonly string[]): boolean {
  return sources.some((source) => {
    const lower = source.toLowerCase();
    return hints.some((hint) => lower.includes(hint.toLowerCase()));
  });
}

function hasFlag(argv: readonly string[], names: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (names.includes(arg)) return true;
    for (const name of names) {
      if (name.startsWith("--") && arg.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

const CHAT_FLAGS = ["--chat", "--optchat-profile"];
const NO_TOOL_FLAGS = ["--no-tools", "-nt", "--no-builtin-tools", "-nbt"];
const TOOLS_BASH_COVERS = "edit,write,grep,find,ls";

interface YpiFlags {
  readonly isolated: boolean;
  readonly showYpiHelp: boolean;
  readonly autoExit: string | undefined;
  readonly chat: string | undefined;
  readonly rest: readonly string[];
}

function parseChatName(value: string | undefined): string {
  const parsed = ChatNameSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      "--chat needs a name of lowercase letters, digits, hyphens, or underscores, for example --chat main.",
    );
  }
  return parsed.data;
}

function parseYpiFlags(argv: readonly string[]): YpiFlags {
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  let isolated = false;
  let showYpiHelp = false;
  let autoExit: string | undefined;
  let chat: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < own.length; i += 1) {
    const arg = own[i] ?? "";
    const chatFlag = CHAT_FLAGS.find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (chatFlag !== undefined) {
      if (arg === chatFlag) i += 1;
      chat = parseChatName(arg === chatFlag ? own[i] : arg.slice(chatFlag.length + 1));
    } else if (arg === "--isolated") isolated = true;
    else if (arg === "--ypi-help") showYpiHelp = true;
    else if (arg === "--auto-exit") autoExit = "1";
    else if (arg.startsWith("--auto-exit=")) autoExit = arg.slice("--auto-exit=".length) || "1";
    else rest.push(arg);
  }
  if (end !== -1) rest.push(...argv.slice(end));
  return { isolated, showYpiHelp, autoExit, chat, rest };
}

const CONTINUE_FLAGS = ["-c", "--continue"];
const PICK_FLAGS = ["-r", "--resume", "--session"];
const SEPARATE_FLAGS = ["--session-id", "--fork", "--no-session"];
const UNATTENDED_FLAGS = ["-p", "--print", "--mode", "--export", "--list-models"];

function planChat(
  asked: string | undefined,
  rest: readonly string[],
  interactive: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly chat?: NamedChat; readonly args: readonly string[] } {
  const config = loadOptChatConfig(cwd, undefined, env);
  const picksItsOwn = [...CONTINUE_FLAGS, ...PICK_FLAGS, ...SEPARATE_FLAGS, ...UNATTENDED_FLAGS];
  const usual = interactive && !hasFlag(rest, picksItsOwn) ? config?.chat : undefined;
  const name = asked ?? usual;
  if (name === undefined) return { args: rest };
  if (config === undefined) {
    throw new Error("--chat needs OptChat memory, which is turned off.");
  }
  const separate = SEPARATE_FLAGS.find((flag) => hasFlag(rest, [flag]));
  if (separate !== undefined) {
    throw new Error(
      `--chat ${name} opens that chat's own messages, so it cannot take ${separate}.`,
    );
  }
  const dir = chatPath(config.memoryHome, name);
  if (hasFlag(rest, PICK_FLAGS)) {
    return { chat: { name, dir, file: undefined }, args: ["--chat", name, ...rest] };
  }
  const custom = customSessionDir(cwd, env);
  const roots = [...(custom === undefined ? [] : [custom]), join(resolveAgentDir(env), "sessions")];
  const file = latestChatFile(dir, roots);
  const reopen = file === undefined ? [] : ["--session", file];
  const end = rest.indexOf("--");
  const kept = rest.filter((arg, i) => !CONTINUE_FLAGS.includes(arg) || (end !== -1 && i > end));
  return { chat: { name, dir, file }, args: ["--chat", name, ...reopen, ...kept] };
}

export function formatYpiHelp(): string {
  return [
    "ypi - Pi with pi-tiers, pi-web-access, pi-fff, OptChat, ypi themes, TUI, and /calm",
    "",
    "Usage:",
    "  ypi [ypi-options] [pi-options...] [prompt...]   Start a new chat",
    "  ypi --chat <name>       Open a named chat where you left it, or create it",
    "  ypi dream [--force | --status | --log | --install-schedule | --uninstall-schedule]",
    '  ypi spawn --name <name> "task"          Run a worker (a live pane inside Herdr)',
    '  ypi spawn --fork-from main "Implement this."  Run a copy of a chat on a short task',
    '  ypi notify [--from <name>] "message"   Leave a message for the main chat',
    "  ypi schedule [add | list | remove]  Wake the main chat at a set time, surviving reboots",
    "  ypi secrets [scan | mask | weak]  Find or hide known secrets in files",
    "  ypi recall [view | zoom <id> [n] | date <id>]  Read a chat's memory, changing nothing",
    "",
    "ypi options:",
    "  --chat <name>       Open this chat with its messages, model, and memory",
    "  --isolated          Disable global Pi extensions and load only ypi's bundle",
    "  --auto-exit[=MS]    Exit cleanly after an unattended interactive turn settles",
    "  --ypi-help          Show this help (use --help for full Pi CLI help)",
    "",
    "Environment:",
    "  YPI_THEME           Initial theme override (default: ypi, or ypi-light/ypi)",
    "  YPI_ISOLATED=1      Same as --isolated",
    "  YPI_AUTO_EXIT=1     Close the window when idle (any key cancels)",
    "  YPI_AUTO_EXIT_MS    Grace window in ms before auto-exit (default: 2500)",
    "  YPI_PI_BIN          Path to pi executable (default: pi)",
    "  YPI_OPTCHAT=0       Disable OptChat memory (on by default)",
    "  YPI_CHAT            Chat a plain interactive ypi opens (default: a new chat)",
    "  YPI_OPTCHAT_CONFIG  Explicit path to optchat.json",
    "  YPI_DREAM=0         Disable automatic nightly/catch-up dreams for the main chat",
    "  YPI_DREAM_MODEL     Override dream model (provider/model-id)",
    "  YPI_DREAM_THINKING  Override dream thinking level",
    "  YPI_CALM_FILE       Explicit path for persisted /calm state",
  ].join("\n");
}

function readEnvString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[key]?.trim();
  return value !== undefined && value.length > 0 ? value : fallback;
}

function collectExtensionArgs(
  packageRoot: string,
  ignoreGlobalSettings: boolean,
  configuredSources: readonly string[],
): string[] {
  if (hasAnySourceMatch(configuredSources, ["1yian/ypi", "/ypi"])) return [];
  const args: string[] = [];
  for (const rel of CORE_EXTENSIONS) {
    const abs = resolve(packageRoot, rel);
    if (existsSync(abs)) args.push("-e", abs);
  }
  for (const pkg of BUNDLED_PACKAGES) {
    if (ignoreGlobalSettings || !hasAnySourceMatch(configuredSources, pkg.packageHints)) {
      const abs = resolve(packageRoot, pkg.relativePath);
      if (existsSync(abs)) args.push("-e", abs);
    }
  }
  return args;
}

function collectThemeArgs(
  packageRoot: string,
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const themesDir = resolve(packageRoot, "themes");
  if (hasFlag(rest, ["--no-themes"]) || !existsSync(themesDir)) return [];
  const args = ["--theme", themesDir];
  if (!hasFlag(rest, ["--use-theme"])) {
    args.push("--use-theme", readEnvString(env, "YPI_THEME", "ypi"));
  }
  return args;
}

export function buildPiLaunchPlan(
  argv: readonly string[],
  options: LaunchOptions = {},
): LaunchPlan {
  const env = options.env ?? process.env;
  const piBin = readEnvString(env, "YPI_PI_BIN", "pi");
  const packageRoot = options.packageRoot ?? resolve(import.meta.dirname, "..");
  const cwd = options.cwd ?? process.cwd();

  const flags = parseYpiFlags(argv);
  const { isolated: isolatedFlag, showYpiHelp, autoExit, rest } = flags;
  if (showYpiHelp) {
    return { kind: "help", piBin, args: [] };
  }

  const first = rest[0];
  if (
    (first !== undefined && PASSTHROUGH_SUBCOMMANDS.has(first)) ||
    hasFlag(rest, ["--help", "-h", "--version", "-v"])
  ) {
    return { kind: "exec", piBin, args: rest };
  }

  const isolated = isolatedFlag || env["YPI_ISOLATED"] === "1" || env["YPI_ISOLATED"] === "true";
  const userDisabledExtensions = hasFlag(rest, ["--no-extensions", "-ne"]);
  const ignoreGlobalSettings = isolated || userDisabledExtensions;

  const configuredSources = ignoreGlobalSettings
    ? []
    : [
        ...readConfiguredPackageSources(join(resolveAgentDir(env), "settings.json")),
        ...readConfiguredPackageSources(join(cwd, ".pi", "settings.json")),
      ];

  const interactive = options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);
  const { chat, args } = planChat(flags.chat, rest, interactive, cwd, env);

  const injected: string[] = [
    ...(isolated && !userDisabledExtensions ? ["--no-extensions", "-e", "builtin:codemode"] : []),
    ...collectExtensionArgs(packageRoot, ignoreGlobalSettings, configuredSources),
    ...collectThemeArgs(packageRoot, rest, env),
    ...(hasFlag(rest, NO_TOOL_FLAGS) ? [] : ["--tools", "+codemode"]),
    "--exclude-tools",
    TOOLS_BASH_COVERS,
  ];

  return {
    kind: "exec",
    piBin,
    args: [...injected, ...args],
    ...(chat === undefined ? {} : { chat }),
    ...(autoExit !== undefined ? { env: { YPI_AUTO_EXIT: autoExit } } : {}),
  };
}
