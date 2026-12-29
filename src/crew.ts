import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text as readAll } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { customSessionDir } from "./chats.ts";
import { ChatNameSchema, chatPath, resolveMemoryHome } from "./config.ts";
import { FORK_ENV, forkTask, IN_FORK_ENV, readForkPoint, type Fork } from "./fork.ts";

const CREW_TAB = "crew";
const CELL_ASPECT = 2.2;
const LOCK_PATH = join(tmpdir(), "ypi-crew.lock");
const LOCK_STALE_MS = 15_000;
const LOCK_RETRY_MS = 100;
const PANE_CHECK_MS = 5000;

const SPAWN_HELP = [
  "ypi spawn - Run a ypi worker and wait for its answer",
  "",
  "Usage:",
  '  ypi spawn --name <name> [--cwd <dir>] [--model <model>] [--thinking <level>] "task"',
  "  cat task.md | ypi spawn --name <name>",
  '  ypi spawn --fork-from <chat> "Implement this."',
  "",
  "--fork-from <chat> starts the worker with a copy of that chat's conversation, system",
  "prompt, tools, model, and thinking level, so it reuses the chat's prompt cache. It works",
  "while the chat is open and busy, and never writes to it. The worker already has the whole",
  'conversation, so keep the task short, like "Implement this." Its memory starts as a copy',
  "of the chat's and is deleted when it ends. A fork cannot fork again.",
  "",
  "  --allow-tools <a,b>   With --fork-from, refuse every other tool",
  "  --system <file>       With --fork-from, add this file as a system message after the",
  "                        conversation (as user text on models that take none)",
  "  --usage <file>        Write the worker's turns, tokens, and cost to this JSON file",
  "",
  "Inside Herdr the worker runs live in a pane of the crew tab, where you can watch it or",
  "type to it. The pane closes when the worker finishes, or when ypi spawn itself is",
  "stopped or killed. Elsewhere it runs without a screen.",
  "Prints the worker's final answer. Exits non-zero if the worker did not finish.",
].join("\n");

const reply = <T extends z.ZodType>(result: T) => z.object({ result });
const PaneRef = z.object({ pane_id: z.string() });
const RectSchema = z.object({ width: z.number(), height: z.number() });
const TabSchema = z.object({ tab_id: z.string(), label: z.string() });
const TabPaneSchema = PaneRef.extend({ tab_id: z.string() });
const PlacedPaneSchema = PaneRef.extend({ rect: RectSchema });
const PlacedPanesSchema = z.object({ panes: z.array(PlacedPaneSchema) });
const TabsSchema = reply(z.object({ tabs: z.array(TabSchema) }));
const PanesSchema = reply(z.object({ panes: z.array(TabPaneSchema) }));
const LayoutSchema = reply(z.object({ layout: PlacedPanesSchema }));
const TabCreatedSchema = reply(z.object({ root_pane: PaneRef }));
const PaneCreatedSchema = reply(z.object({ pane: PaneRef }));
const BlockSchema = z.object({ type: z.string(), text: z.string().optional() });
const UsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  cost: z.object({ total: z.number() }),
});
const AnswerSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(BlockSchema),
  provider: z.string().optional(),
  model: z.string().optional(),
  thinkingLevel: z.string().optional(),
  usage: UsageSchema.optional(),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
});
const SessionLineSchema = z.object({ message: AnswerSchema });

interface Job {
  readonly name: string;
  readonly cwd: string;
  readonly model: string | undefined;
  readonly thinking: string | undefined;
  readonly task: string;
  readonly sessionId: string;
  readonly env: Readonly<Record<string, string>>;
}

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

function herdr(...args: readonly string[]): unknown {
  const output = execFileSync("herdr", args, { encoding: "utf8" });
  return output.trim().length === 0 ? undefined : JSON.parse(output);
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLayoutLock<T>(run: () => T): T {
  for (;;) {
    try {
      closeSync(openSync(LOCK_PATH, "wx"));
      break;
    } catch {
      const held = statSync(LOCK_PATH, { throwIfNoEntry: false });
      if (held !== undefined && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        rmSync(LOCK_PATH, { force: true });
      }
      pause(LOCK_RETRY_MS);
    }
  }
  try {
    return run();
  } finally {
    rmSync(LOCK_PATH, { force: true });
  }
}

function openPane(workspace: string, cwd: string): string {
  const tabs = TabsSchema.parse(herdr("tab", "list", "--workspace", workspace)).result.tabs;
  const crew = tabs.find((tab) => tab.label === CREW_TAB);
  const place = ["--cwd", cwd, "--no-focus"];
  if (crew === undefined) {
    const created = herdr("tab", "create", "--workspace", workspace, "--label", CREW_TAB, ...place);
    return TabCreatedSchema.parse(created).result.root_pane.pane_id;
  }
  const panes = PanesSchema.parse(herdr("pane", "list", "--workspace", workspace)).result.panes;
  const member = panes.find((pane) => pane.tab_id === crew.tab_id);
  if (member === undefined) throw new Error("The crew tab has no panes.");
  const layout = LayoutSchema.parse(herdr("pane", "layout", "--pane", member.pane_id));
  const [largest] = layout.result.layout.panes.toSorted(
    (a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height,
  );
  if (largest === undefined) throw new Error("The crew tab has no panes.");
  const wide = largest.rect.width > largest.rect.height * CELL_ASPECT;
  const direction = wide ? "right" : "down";
  const split = herdr("pane", "split", largest.pane_id, "--direction", direction, ...place);
  return PaneCreatedSchema.parse(split).result.pane.pane_id;
}

function workerArgs(job: Job): string[] {
  const model = job.model === undefined ? [] : ["--model", job.model];
  const thinking = job.thinking === undefined ? [] : ["--thinking", job.thinking];
  return ["--session-id", job.sessionId, "--name", job.name, ...model, ...thinking, "--"];
}

function sessionFile(job: Job): string | undefined {
  const sessions = customSessionDir(job.cwd, { ...process.env, ...job.env });
  return SessionManager.findById(job.cwd, job.sessionId, sessions);
}

interface Usage {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  model: string;
}

interface Answer {
  readonly text: string;
  readonly problem: string | undefined;
  readonly finished: boolean;
  readonly usage: Usage;
}

function readReplies(path: string) {
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const parsed = SessionLineSchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data.message] : [];
      } catch {
        return [];
      }
    });
}

function readAnswer(job: Job): Answer {
  const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, model: "" };
  const path = sessionFile(job);
  if (path === undefined) return { text: "", problem: "it never started", finished: false, usage };
  const replies = readReplies(path);
  for (const answered of replies) {
    usage.turns += 1;
    usage.input += answered.usage?.input ?? 0;
    usage.output += answered.usage?.output ?? 0;
    usage.cacheRead += answered.usage?.cacheRead ?? 0;
    usage.cacheWrite += answered.usage?.cacheWrite ?? 0;
    usage.cost += answered.usage?.cost.total ?? 0;
    usage.model = `${answered.provider}/${answered.model} (${answered.thinkingLevel ?? "off"})`;
  }
  const last = replies.at(-1);
  if (last === undefined) return { text: "", problem: "it never answered", finished: false, usage };
  const { content, stopReason, errorMessage } = last;
  const text = content
    .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
    .join("\n")
    .trim();
  const broken = stopReason === "aborted" || stopReason === "error";
  const problem = broken ? (errorMessage ?? stopReason) : undefined;
  return { text, problem, finished: stopReason === "stop", usage };
}

function paneIsOpen(pane: string): boolean {
  return spawnSync("herdr", ["pane", "get", pane], { stdio: "ignore" }).status === 0;
}

async function waitForExit(dir: string, pane: string): Promise<number> {
  const path = join(dir, "exit");
  const watcher = watch(dir);
  try {
    while (!existsSync(path)) {
      const round = new AbortController();
      const { signal } = round;
      await Promise.race([
        once(watcher, "change", { signal }),
        delay(PANE_CHECK_MS, undefined, { signal }),
      ]);
      round.abort();
      if (!existsSync(path) && !paneIsOpen(pane) && !existsSync(path)) return 1;
    }
    return Number(readFileSync(path, "utf8"));
  } finally {
    watcher.close();
  }
}

function workerScript(job: Job, dir: string): string {
  const bin = resolve(import.meta.dirname, "bin.ts");
  const env = Object.entries(job.env).map(([key, value]) => `${key}=${quote(value)}`);
  const args = [process.execPath, bin, "--auto-exit", ...workerArgs(job)].map((part) =>
    quote(part),
  );
  const command = [...env, ...args].join(" ");
  const partial = quote(join(dir, "exit.tmp"));
  const finish = (code: string): string =>
    `printf %s ${code} > ${partial}; mv ${partial} ${quote(join(dir, "exit"))}`;
  return [
    `trap ${quote(`${finish("129")}; exit 129`)} HUP TERM`,
    `{ while kill -0 ${String(process.pid)}; do sleep 1; done; kill -HUP 0; } </dev/null >/dev/null 2>&1 &`,
    "spawner_watch=$!",
    `${command} "$(cat ${quote(join(dir, "task.md"))})"`,
    "code=$?",
    "kill $spawner_watch",
    finish("$code"),
    "",
  ].join("\n");
}

async function runInHerdr(job: Job, workspace: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "ypi-crew-"));
  try {
    writeFileSync(join(dir, "task.md"), job.task);
    writeFileSync(join(dir, "run.sh"), workerScript(job, dir));
    const pane = withLayoutLock(() => openPane(workspace, job.cwd));
    herdr("pane", "rename", pane, job.name.replace(/^subagent: /u, ""));
    herdr("pane", "run", pane, `exec sh ${quote(join(dir, "run.sh"))}`);
    process.stdout.write(`${job.name} is working in Herdr pane ${pane} (chat ${job.sessionId}).\n`);
    return await waitForExit(dir, pane);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runHeadless(job: Job, timeout?: number) {
  const bin = resolve(import.meta.dirname, "bin.ts");
  const result = spawnSync(process.execPath, [bin, "-p", ...workerArgs(job), job.task], {
    cwd: job.cwd,
    env: { ...process.env, ...job.env },
    stdio: ["ignore", "ignore", "inherit"],
    ...(timeout === undefined ? {} : { timeout }),
  });
  const timedOut =
    result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT";
  return { code: result.status ?? 1, timedOut };
}

export interface ForkRequest extends Pick<
  Fork,
  "chatDir" | "allowTools" | "instructions" | "maxTurns"
> {
  readonly name: string;
  readonly task: string;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly thinking?: string | undefined;
  readonly env?: Readonly<Record<string, string>>;
}

async function withForkJob<T>(request: ForkRequest, run: (job: Job) => Promise<T> | T): Promise<T> {
  if (process.env[IN_FORK_ENV] !== undefined) throw new Error("A fork cannot fork again.");
  const { chatDir, allowTools, instructions, maxTurns } = request;
  const point = readForkPoint(chatDir);
  const dir = mkdtempSync(join(tmpdir(), "ypi-fork-"));
  try {
    const file = join(dir, "fork.json");
    const fork: Fork = { ...point, chatDir, allowTools, instructions, maxTurns };
    writeFileSync(file, JSON.stringify(fork), { mode: 0o600 });
    return await run({
      name: request.name,
      cwd: realpathSync(request.cwd ?? point.cwd),
      model: request.model ?? `${point.provider}/${point.model}`,
      thinking: request.thinking ?? point.thinking,
      task: forkTask(request.task),
      sessionId: randomUUID(),
      env: { ...request.env, [FORK_ENV]: file },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runForkHeadless(request: ForkRequest, timeoutMs: number) {
  const env = { ...request.env, HERDR_ENV: "" };
  return withForkJob({ ...request, env }, (job) => {
    const { timedOut } = runHeadless(job, timeoutMs);
    return { ...readAnswer(job), timedOut };
  });
}

function parseSpawnArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      name: { type: "string" },
      cwd: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string" },
      "fork-from": { type: "string" },
      "allow-tools": { type: "string" },
      system: { type: "string" },
      usage: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
}

type SpawnValues = ReturnType<typeof parseSpawnArgs>["values"];

async function runJob(job: Job) {
  const workspace =
    process.env["HERDR_ENV"] === "1" ? process.env["HERDR_WORKSPACE_ID"] : undefined;
  const code = workspace === undefined ? runHeadless(job).code : await runInHerdr(job, workspace);
  return { job, code, answer: readAnswer(job) };
}

function spawnWorker(values: SpawnValues, name: string, task: string) {
  const forkFrom = values["fork-from"];
  if (forkFrom === undefined) {
    return runJob({
      name,
      cwd: realpathSync(values.cwd ?? process.cwd()),
      model: values.model,
      thinking: values.thinking,
      task,
      sessionId: randomUUID(),
      env: {},
    });
  }
  return withForkJob(
    {
      chatDir: chatPath(resolveMemoryHome(), ChatNameSchema.parse(forkFrom)),
      name,
      task,
      cwd: values.cwd,
      model: values.model,
      thinking: values.thinking,
      allowTools: values["allow-tools"]?.split(",").map((tool) => tool.trim()),
      instructions: values.system === undefined ? undefined : readFileSync(values.system, "utf8"),
    },
    runJob,
  );
}

export async function runSpawnCli(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseSpawnArgs(argv);
  if (values.help) {
    process.stdout.write(`${SPAWN_HELP}\n`);
    return 0;
  }
  const task = (
    positionals.length > 0 ? positionals.join(" ") : await readAll(process.stdin)
  ).trim();
  const forking = values["fork-from"] !== undefined;
  const name = values.name ?? (forking ? "fork" : undefined);
  const orphaned = !forking && (values["allow-tools"] !== undefined || values.system !== undefined);
  if (name === undefined || task.length === 0 || orphaned) {
    process.stderr.write(`${SPAWN_HELP}\n`);
    return 2;
  }
  let outcome: Awaited<ReturnType<typeof spawnWorker>>;
  try {
    outcome = await spawnWorker(values, name, task);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const { job, code, answer } = outcome;
  if (values.usage !== undefined) writeFileSync(values.usage, JSON.stringify(answer.usage));
  if (answer.text.length > 0) process.stdout.write(`\n${answer.text}\n`);
  const problem = answer.problem ?? (code === 0 ? undefined : `exit ${code}`);
  if (problem === undefined) return 0;
  process.stderr.write(`${job.name} stopped early: ${problem} (chat ${job.sessionId}).\n`);
  return code === 0 ? 1 : code;
}
