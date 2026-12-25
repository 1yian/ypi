import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";
const RETAINED_LOGS = 50;

const RUNNER_SCRIPT = [
  "trap : HUP INT QUIT TERM USR1 USR2 ALRM PIPE",
  "log=$1 status=$2 alive=$3 busy=$4; shift 4",
  'command -p mkfifo -m 600 "$alive"',
  'exec 4<>"$alive"',
  ': >"$busy"',
  "exec 3<&0 0</dev/null",
  "(",
  "  trap '' HUP INT QUIT TERM USR1 USR2 ALRM PIPE",
  "  kept=",
  '  while read -r line; do [ "$line" = keep ] && kept=1; done <&3',
  '  [ -n "$kept" ] || [ ! -e "$busy" ] || kill -KILL -- "-$$"',
  ") 4>&- &",
  "{",
  "  trap : HUP INT QUIT TERM USR1 USR2 ALRM PIPE",
  '  "$@" 2>&1',
  "  code=$?",
  '  command -p rm -f "$busy"',
  '  printf %s "$code" >"$status.tmp" && command -p mv -f "$status.tmp" "$status"',
  "} 3<&- 4>&- | {",
  "  trap '' HUP INT QUIT TERM USR1 USR2 ALRM PIPE",
  '  PATH=/usr/bin:/bin:$PATH; exec cat >>"$log" 3<&- 4>&-',
  "}",
].join("\n");

const TaskRecordSchema = z.object({
  id: z.string().regex(/^[0-9a-f]+$/u),
  title: z.string().optional(),
  waitsFor: z.string().optional(),
  command: z.string(),
  cwd: z.string(),
  pid: z.number().int().min(2),
  startedAt: z.number(),
  remindedAt: z.number(),
  remindAfterSeconds: z.number().positive().nullable(),
  backgroundReason: z.enum(["explicit", "timeout", "user_input"]),
});

export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export interface TaskFiles {
  readonly log: string;
  readonly exit: string;
  readonly alive: string;
  readonly busy: string;
  readonly record: string;
}

export interface ExitStatus {
  readonly code: number;
  readonly at: number;
}

export function canOutliveChat(): boolean {
  return process.platform !== "win32";
}

export function defaultTaskOutputDir(): string {
  return process.platform === "win32" ? join(tmpdir(), "pi", "tasks") : "/tmp/pi/tasks";
}

export function taskFiles(root: string, id: string): TaskFiles {
  const base = join(root, id);
  return {
    log: `${base}.log`,
    exit: `${base}.exit`,
    alive: `${base}.alive`,
    busy: `${base}.busy`,
    record: `${base}.json`,
  };
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number | undefined {
  if (code !== null) return code;
  return signal === null ? undefined : 128 + (osConstants.signals[signal] ?? 0);
}

export function childExitCode(child: ChildProcess): number | undefined {
  return exitCodeOf(child.exitCode, child.signalCode);
}

export function readExitStatus(files: TaskFiles): ExitStatus | undefined {
  try {
    const code = Number(readFileSync(files.exit, "utf8"));
    return Number.isInteger(code) ? { code, at: statSync(files.exit).mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

export function isHeldByRunner(files: TaskFiles): boolean {
  try {
    closeSync(openSync(files.alive, constants.O_WRONLY + constants.O_NONBLOCK));
    return true;
  } catch {
    return false;
  }
}

export interface RunnerOptions {
  readonly files: TaskFiles;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly shellPath?: string | undefined;
}

export function startRunner(options: RunnerOptions): ChildProcess {
  const { files, command, cwd, env } = options;
  const shell = getShellConfig(options.shellPath);
  const transport: string = shell.commandTransport ?? "argv";
  const argv = transport === "argv" ? [...shell.args, command] : shell.args;
  const spawned = {
    cwd,
    env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
    windowsHide: true,
  };
  const log = openSync(files.log, "a", 0o600);
  try {
    if (process.platform === "win32") {
      const child = spawn(shell.shell, argv, {
        ...spawned,
        stdio: [transport === "stdin" ? "pipe" : "ignore", log, log],
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(command);
      return child;
    }
    const [runner, flags] = existsSync("/bin/bash")
      ? ["/bin/bash", ["-p", "-c"]]
      : ["/bin/sh", ["-c"]];
    const child = spawn(
      runner,
      [
        ...flags,
        RUNNER_SCRIPT,
        "ypi-task",
        files.log,
        files.exit,
        files.alive,
        files.busy,
        shell.shell,
        ...argv,
      ],
      { ...spawned, detached: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    child.stdin?.on("error", () => undefined);
    return child;
  } finally {
    closeSync(log);
  }
}

function tryKill(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    const taskkill = join(
      process.env["SystemRoot"] ?? String.raw`C:\Windows`,
      "System32",
      "taskkill.exe",
    );
    const child = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.once("error", () => undefined);
    return;
  }
  if (process.platform === "darwin") tryKill(-pid, "SIGSTOP");
  if (!tryKill(-pid, "SIGKILL")) tryKill(pid, "SIGKILL");
}

export function prepareTaskDir(root: string, insideChat: boolean): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ignore = join(root, ".gitignore");
  if (insideChat && !existsSync(ignore)) writeFileSync(ignore, "*\n", { mode: 0o600 });
}

export function writeTaskRecord(files: TaskFiles, record: TaskRecord): void {
  const partial = `${files.record}.tmp`;
  writeFileSync(partial, JSON.stringify(record), { mode: 0o600 });
  renameSync(partial, files.record);
}

export function removeControlFiles(files: TaskFiles): void {
  for (const path of [files.record, files.exit, files.alive, files.busy]) {
    rmSync(path, { force: true });
  }
}

function readTaskRecord(path: string): TaskRecord | undefined {
  try {
    return TaskRecordSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
  } catch {
    return undefined;
  }
}

export function readTaskRecords(root: string): readonly TaskRecord[] {
  return readdirSync(root)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => readTaskRecord(join(root, name)) ?? [])
    .toSorted((a, b) => a.startedAt - b.startedAt);
}

export function pruneTaskDir(root: string): void {
  const names = readdirSync(root);
  const recorded = new Set(
    names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)),
  );
  const unrecorded = names.filter(
    (name) => !name.startsWith(".") && !recorded.has(name.slice(0, name.indexOf("."))),
  );
  const oldLogs = unrecorded
    .filter((name) => name.endsWith(".log"))
    .map((name) => ({ name, at: statSync(join(root, name)).mtimeMs }))
    .toSorted((a, b) => b.at - a.at)
    .slice(RETAINED_LOGS)
    .map(({ name }) => name);
  for (const name of [...unrecorded.filter((entry) => !entry.endsWith(".log")), ...oldLogs]) {
    rmSync(join(root, name), { force: true });
  }
}
