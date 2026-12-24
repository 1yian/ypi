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
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { sessionProfileName } from "./config.ts";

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
  '  ypi spawn --name <name> [--cwd <dir>] [--model <model>] "task"',
  "  cat task.md | ypi spawn --name <name>",
  "",
  "Inside Herdr the worker runs live in a pane of the crew tab, where you can watch it or",
  "type to it. The pane closes when the worker finishes. Elsewhere it runs without a screen.",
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
const AnswerSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(BlockSchema),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
});
const SessionLineSchema = z.object({ message: AnswerSchema });

interface Job {
  readonly name: string;
  readonly cwd: string;
  readonly model: string | undefined;
  readonly task: string;
  readonly sessionId: string;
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
  return ["--session-id", job.sessionId, "--name", job.name, ...model, "--"];
}

const ownProfile = (job: Job): string => sessionProfileName(job.sessionId);

function sessionFile(job: Job): string | undefined {
  const override = process.env["PI_CODING_AGENT_SESSION_DIR"]?.trim();
  const dir =
    override !== undefined && override.length > 0
      ? override
      : SettingsManager.create(job.cwd).getSessionDir();
  return SessionManager.findById(job.cwd, job.sessionId, dir);
}

interface Answer {
  readonly text: string;
  readonly problem: string | undefined;
}

function readAnswer(job: Job): Answer {
  const path = sessionFile(job);
  if (path === undefined) return { text: "", problem: "it never started" };
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  for (const line of lines.toReversed()) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = SessionLineSchema.safeParse(raw);
    if (!parsed.success) continue;
    const { content, stopReason, errorMessage } = parsed.data.message;
    const text = content
      .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
      .join("\n")
      .trim();
    const broken = stopReason === "aborted" || stopReason === "error";
    return { text, problem: broken ? (errorMessage ?? stopReason) : undefined };
  }
  return { text: "", problem: "it never answered" };
}

function paneIsOpen(pane: string): boolean {
  return spawnSync("herdr", ["pane", "get", pane], { stdio: "ignore" }).status === 0;
}

async function waitForExit(dir: string, pane: string): Promise<number> {
  const path = join(dir, "exit");
  const watcher = watch(dir);
  try {
    while (!existsSync(path)) {
      await Promise.race([once(watcher, "change"), delay(PANE_CHECK_MS)]);
      if (!existsSync(path) && !paneIsOpen(pane) && !existsSync(path)) return 1;
    }
    return Number(readFileSync(path, "utf8"));
  } finally {
    watcher.close();
  }
}

function workerScript(job: Job, dir: string): string {
  const bin = resolve(import.meta.dirname, "bin.ts");
  const command = [process.execPath, bin, "--auto-exit", ...workerArgs(job)]
    .map((part) => quote(part))
    .join(" ");
  const partial = quote(join(dir, "exit.tmp"));
  const finish = (code: string): string =>
    `printf %s ${code} > ${partial}; mv ${partial} ${quote(join(dir, "exit"))}`;
  return [
    `export YPI_OPTCHAT_PROFILE=${quote(ownProfile(job))}`,
    `trap ${quote(`${finish("129")}; exit 129`)} HUP TERM`,
    `${command} "$(cat ${quote(join(dir, "task.md"))})"`,
    finish("$?"),
    "",
  ].join("\n");
}

async function runInHerdr(job: Job, workspace: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "ypi-crew-"));
  try {
    writeFileSync(join(dir, "task.md"), job.task);
    writeFileSync(join(dir, "run.sh"), workerScript(job, dir));
    const pane = withLayoutLock(() => openPane(workspace, job.cwd));
    herdr("pane", "rename", pane, job.name);
    herdr("pane", "run", pane, `exec sh ${quote(join(dir, "run.sh"))}`);
    process.stdout.write(
      `${job.name} is working in Herdr pane ${pane} (session ${job.sessionId}).\n`,
    );
    return await waitForExit(dir, pane);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runHeadless(job: Job): number {
  const bin = resolve(import.meta.dirname, "bin.ts");
  const result = spawnSync(process.execPath, [bin, "-p", ...workerArgs(job), job.task], {
    cwd: job.cwd,
    env: { ...process.env, YPI_OPTCHAT_PROFILE: ownProfile(job) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return result.status ?? 1;
}

export async function runSpawnCli(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      name: { type: "string" },
      cwd: { type: "string", default: process.cwd() },
      model: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${SPAWN_HELP}\n`);
    return 0;
  }
  const task = (positionals.length > 0 ? positionals.join(" ") : readFileSync(0, "utf8")).trim();
  if (values.name === undefined || task.length === 0) {
    process.stderr.write(`${SPAWN_HELP}\n`);
    return 2;
  }
  const job: Job = {
    name: values.name,
    cwd: realpathSync(values.cwd),
    model: values.model,
    task,
    sessionId: randomUUID(),
  };
  const workspace =
    process.env["HERDR_ENV"] === "1" ? process.env["HERDR_WORKSPACE_ID"] : undefined;
  const code = workspace === undefined ? runHeadless(job) : await runInHerdr(job, workspace);
  const answer = readAnswer(job);
  if (answer.text.length > 0) process.stdout.write(`\n${answer.text}\n`);
  const problem = answer.problem ?? (code === 0 ? undefined : `exit ${code}`);
  if (problem === undefined) return 0;
  process.stderr.write(`${job.name} stopped early: ${problem} (session ${job.sessionId}).\n`);
  return code === 0 ? 1 : code;
}
