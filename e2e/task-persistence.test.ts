import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "src", "bin.ts");
const PI = join(ROOT, "node_modules", ".bin", "pi");
const HELD_REPLY = "slow worker task";

const PartSchema = z.object({ text: z.string().optional() });
const PartsSchema = z.array(PartSchema);
const ContentSchema = z.union([z.string(), PartsSchema]).nullish();
const MessageSchema = z.object({ role: z.string(), content: ContentSchema });
const MessageListSchema = z.array(MessageSchema);
const RequestSchema = z.object({ model: z.string(), messages: MessageListSchema });
const CallSchema = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) });
const CallListSchema = z.array(CallSchema);
const ReplySchema = z.object({
  type: z.string(),
  id: z.string().optional(),
  success: z.boolean().optional(),
  data: z.unknown().optional(),
});
const StateSchema = z.object({ sessionFile: z.string(), isStreaming: z.boolean() });
const DetailsSchema = z.object({
  kind: z.string(),
  taskId: z.string(),
  title: z.string(),
  status: z.string(),
  command: z.string(),
  exitCode: z.number().optional(),
  outputFile: z.string(),
});
const EntrySchema = z.object({
  type: z.string(),
  customType: z.string().optional(),
  content: z.unknown().optional(),
  details: z.unknown().optional(),
});

type Signal = "SIGTERM" | "SIGKILL";

const textOf = (content: z.infer<typeof ContentSchema>): string =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

function isUp(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(50);
  }
}

function chunk(model: string, delta: unknown, finish: string | null): string {
  return `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n`;
}

function answer(response: ServerResponse, model: string, delta: unknown, finish: string): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`${chunk(model, delta, null)}${chunk(model, {}, finish)}data: [DONE]\n\n`);
}

async function startModelServer() {
  const toolResults: string[] = [];
  const held: (() => void)[] = [];
  let calls = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (data: string) => {
      body += data;
    });
    request.on("end", () => {
      const { model, messages } = RequestSchema.parse(JSON.parse(body));
      const last = messages.at(-1);
      const asked = textOf(last?.content).trim().split("\n").at(-1) ?? "";
      const say = (): void => {
        answer(response, model, { role: "assistant", content: `reply to ${asked}` }, "stop");
      };
      if (last?.role === "tool") {
        const firstResult = messages.findLastIndex((message) => message.role !== "tool") + 1;
        toolResults.push(...messages.slice(firstResult).map((m) => textOf(m.content)));
      }
      if (model === "usual" && last?.role === "user" && asked.startsWith("RUN ")) {
        const wanted = CallListSchema.parse(JSON.parse(asked.slice("RUN ".length)));
        const tool_calls = wanted.map(({ name, args }, index) => {
          calls += 1;
          const call = { name, arguments: JSON.stringify(args) };
          return { index, id: `call${calls}`, type: "function", function: call };
        });
        answer(response, model, { role: "assistant", tool_calls }, "tool_calls");
      } else if (model === "usual" && asked === HELD_REPLY) {
        held.push(say);
      } else {
        say();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { server, toolResults, held, url: `http://127.0.0.1:${address.port}/v1` };
}

class Window {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly replies = new EventTarget();
  private readonly seen: z.infer<typeof ReplySchema>[] = [];
  private count = 0;

  public constructor(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [BIN, "--mode", "rpc", ...args], { cwd, env });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const reply = ReplySchema.safeParse(JSON.parse(line));
      if (!reply.success) return;
      this.seen.push(reply.data);
      this.replies.dispatchEvent(new Event("reply"));
    });
  }

  private async until(match: (reply: z.infer<typeof ReplySchema>) => boolean) {
    for (;;) {
      const found = this.seen.find((reply) => match(reply));
      if (found !== undefined) return found;
      await once(this.replies, "reply", { signal: AbortSignal.timeout(20_000) });
    }
  }

  public async ask(type: string, fields: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
    this.count += 1;
    const id = `r${this.count}`;
    this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const reply = await this.until((candidate) => candidate.id === id);
    assert.equal(reply.success, true, `${type}: ${JSON.stringify(reply)}`);
    return reply.data;
  }

  public async settled(): Promise<void> {
    await this.until((reply) => reply.type === "agent_settled");
  }

  private async state() {
    return StateSchema.parse(await this.ask("get_state"));
  }

  private async idle(): Promise<void> {
    const { isStreaming } = await this.state();
    if (!isStreaming) return;
    await delay(50);
    await this.idle();
  }

  public async say(message: string): Promise<void> {
    await this.idle();
    this.seen.length = 0;
    await this.ask("prompt", { message, streamingBehavior: "followUp" });
    await this.settled();
  }

  public async sessionFile(): Promise<string> {
    const { sessionFile } = await this.state();
    return sessionFile;
  }

  public async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = once(this.child, "exit");
    this.child.stdin.end();
    await closed;
  }

  public async kill(signal: Signal): Promise<void> {
    const found = spawnSync("pgrep", ["-P", String(this.child.pid)], { encoding: "utf8" });
    const pi = Number(found.stdout.trim());
    assert.ok(pi > 1, "the chat process under ypi");
    const closed = once(this.child, "exit");
    process.kill(pi, signal);
    await closed;
  }
}

async function setUp() {
  const upstream = await startModelServer();
  const dir = realpathSync(mkdtempSync("/tmp/ypi-"));
  const agentDir = join(dir, "agent");
  const memoryHome = join(dir, "m");
  const work = join(dir, "work");
  mkdirSync(agentDir);
  mkdirSync(work);
  const small = { reasoning: false, contextWindow: 200_000, maxTokens: 8000, input: ["text"] };
  const model = (id: string) => ({ id, name: id, ...small });
  const models = [model("usual"), model("summary")];
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: { lab: { baseUrl: upstream.url, apiKey: "x", api: "openai-completions", models } },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "lab", defaultModel: "usual" }),
  );
  writeFileSync(
    join(agentDir, "optchat.json"),
    JSON.stringify({
      memoryHome,
      compactorProvider: "lab",
      compactorModel: "summary",
      dream: { enabled: false },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: dir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    YPI_PI_BIN: PI,
    YPI_ISOLATED: "1",
    YPI_ASYNC_BASH_DIR: join(dir, "unnamed tasks"),
  };
  const windows: Window[] = [];
  const pidFile = (name: string): string => join(work, `${name}.pid`);
  const pid = (name: string): number => Number(readFileSync(pidFile(name), "utf8"));
  const started = async (name: string): Promise<number> => {
    await until(
      `${name} to start`,
      () => existsSync(pidFile(name)) && readFileSync(pidFile(name), "utf8").endsWith("\n"),
    );
    return pid(name);
  };
  return {
    dir,
    work,
    memoryHome,
    env,
    toolResults: upstream.toolResults,
    held: upstream.held,
    pid,
    started,
    open: (args: readonly string[]): Window => {
      const window = new Window(args, work, env);
      windows.push(window);
      return window;
    },
    release: (name: string): void => {
      writeFileSync(join(work, `${name}.go`), "");
    },
    cleanUp: async (): Promise<void> => {
      await Promise.all(windows.map((window) => window.close()));
      for (const file of readdirSync(work).filter((name) => name.endsWith(".pid"))) {
        const left = Number(readFileSync(join(work, file), "utf8"));
        if (left > 1 && isUp(left)) process.kill(left, "SIGKILL");
      }
      upstream.server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

type Lab = Awaited<ReturnType<typeof setUp>>;

function job(name: string, after = "true"): string {
  return `echo $$ > ${name}.pid; echo ${name}-started; until [ -e ${name}.go ]; do sleep 0.1; done; echo ${name}-finished; ${after}`;
}

function run(...calls: readonly z.infer<typeof CallSchema>[]): string {
  return `RUN ${JSON.stringify(calls)}`;
}

function bash(command: string, extra: Readonly<Record<string, unknown>> = {}) {
  return { name: "bash", args: { command, ...extra } };
}

function background(command: string, extra: Readonly<Record<string, unknown>> = {}) {
  return bash(command, { run_in_background: true, ...extra });
}

function sessionMessages(file: string, customType: string) {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => EntrySchema.parse(JSON.parse(line)))
    .filter((entry) => entry.type === "custom_message" && entry.customType === customType)
    .map((entry) =>
      Object.assign(DetailsSchema.parse(entry.details), { text: String(entry.content) }),
    );
}

const reports = (file: string) => sessionMessages(file, "ypi-task-notification");

async function reportOf(file: string, command: string) {
  const find = () => reports(file).filter((report) => report.command === command);
  await until(`a report of ${command}`, () => find().length > 0);
  const [report, ...again] = find();
  assert.ok(report !== undefined);
  assert.equal(again.length, 0, `${command} reported twice`);
  return report;
}

async function taskList(lab: Lab, window: Window): Promise<string> {
  const seen = lab.toolResults.length;
  await window.say(run({ name: "task", args: { action: "list" } }));
  const listed = () => lab.toolResults.slice(seen).find((result) => result.includes("[running]"));
  await until("the task list", () => listed() !== undefined);
  return listed() ?? "";
}

function withoutRuntime(line: string): string {
  return line.replace(/\] {2}\S+/u, "]");
}

function lineOf(list: string, command: string): string {
  const line = list.split("\n").find((entry) => entry.includes(command.slice(0, 40)));
  assert.ok(line !== undefined, `${command} is not listed in:\n${list}`);
  return line;
}

async function restartKeepsTasks(signal: Signal): Promise<void> {
  const lab = await setUp();
  try {
    const long = job("long");
    const whileClosed = job("closed", "exit 3");
    const doomed = job("doomed");
    const reminded = job("reminded");
    const timedOut = job("timed");
    const steered = job("steered");
    const foreground = "echo $$ > foreground.pid; sleep 600";

    const first = lab.open(["--chat", "main"]);
    await first.say(
      run(
        background(long, { title: "long haul", remind_after: 900 }),
        background(whileClosed, { title: "ends while closed" }),
        background(doomed),
        background(reminded, { remind_after: 2 }),
        bash(timedOut, { timeout: 1 }),
      ),
    );
    await first.ask("prompt", { message: run(bash(steered, { timeout: 600 })) });
    await lab.started("steered");
    await first.ask("prompt", { message: "move that aside", streamingBehavior: "steer" });
    await first.settled();
    const sessionFile = await first.sessionFile();
    const before = await taskList(lab, first);
    await first.ask("prompt", { message: run(bash(foreground, { timeout: 600 })) });
    await lab.started("foreground");

    const names = ["long", "closed", "doomed", "reminded", "timed", "steered"];
    for (const name of names) await lab.started(name);
    await first.kill(signal);
    await until("the foreground command to die", () => !isUp(lab.pid("foreground")));
    for (const name of names) {
      assert.ok(isUp(lab.pid(name)), `${name} did not survive ${signal}`);
    }

    lab.release("closed");
    await until("closed to end", () => !isUp(lab.pid("closed")));

    const second = lab.open(["--chat", "main"]);
    assert.equal(await second.sessionFile(), sessionFile);
    const ended = await reportOf(sessionFile, whileClosed);
    assert.equal(ended.status, "failed");
    assert.equal(ended.exitCode, 3);
    assert.equal(ended.title, "ends while closed");
    assert.match(ended.text, /closed-started\nclosed-finished/u);
    await until("the reopened chat to remind", () =>
      sessionMessages(sessionFile, "ypi-task-reminder").some(({ command }) => command === reminded),
    );

    const after = await taskList(lab, second);
    for (const command of [long, doomed, reminded, timedOut, steered]) {
      const was = withoutRuntime(lineOf(before, command));
      const is = withoutRuntime(lineOf(after, command));
      assert.equal(is, was, "same id, state, command, reminder, output");
    }
    assert.match(lineOf(after, long), /\[running\].*remind=900s/u);
    assert.equal(after.includes("foreground.pid"), false, "foreground commands are not kept");

    const [doomedId = ""] = lineOf(after, doomed).split(" ");
    await second.say(run({ name: "task", args: { action: "stop", id: doomedId } }));
    await until("the stopped task to die", () => !isUp(lab.pid("doomed")));

    for (const name of ["long", "reminded", "timed", "steered"]) lab.release(name);
    for (const [command, title] of [
      [long, "long haul"],
      [timedOut, undefined],
      [steered, undefined],
      [reminded, undefined],
    ] as const) {
      const report = await reportOf(sessionFile, command);
      assert.equal(report.status, "completed", command);
      assert.equal(report.exitCode, 0);
      assert.match(report.text, /-started\n\S+-finished/u);
      if (title !== undefined) assert.equal(report.title, title);
      assert.ok(existsSync(report.outputFile));
    }
    await second.say("all done");
    await second.close();

    const third = lab.open(["--chat", "main"]);
    await third.say("anything new?");
    await third.close();
    assert.deepEqual(
      reports(sessionFile)
        .map((report) => report.command)
        .toSorted(),
      [long, whileClosed, reminded, timedOut, steered].toSorted(),
      "each task once, and nothing for the one that was stopped",
    );

    const chatDir = join(lab.memoryHome, "profiles", "main");
    const left = readdirSync(join(chatDir, "tasks")).filter((name) => !name.endsWith(".log"));
    assert.deepEqual(left, [".gitignore"], "nothing but logs is left behind");
    const tracked = spawnSync("git", ["-C", chatDir, "status", "--porcelain", "-uall"], {
      encoding: "utf8",
    });
    assert.equal(tracked.stdout.includes("tasks/"), false, "task output stays out of memory git");
  } finally {
    await lab.cleanUp();
  }
}

void test("a named chat keeps its background tasks through SIGTERM", async () => {
  await restartKeepsTasks("SIGTERM");
});

void test("a named chat keeps its background tasks through SIGKILL", async () => {
  await restartKeepsTasks("SIGKILL");
});

void test("tasks that died unseen are reported lost, and a reused pid is left alone", async () => {
  const lab = await setUp();
  const bystander = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
  try {
    const rebooted = job("rebooted");
    const reused = job("reused");
    const first = lab.open(["--chat", "main"]);
    await first.say(run(background(rebooted), background(reused, { title: "reused pid" })));
    const sessionFile = await first.sessionFile();
    await lab.started("rebooted");
    await lab.started("reused");
    await first.kill("SIGKILL");

    const taskDir = join(lab.memoryHome, "profiles", "main", "tasks");
    const records = readdirSync(taskDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(taskDir, name));
    assert.equal(records.length, 2);
    const RecordSchema = z.looseObject({ command: z.string(), pid: z.number() });
    for (const path of records) {
      const record = RecordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
      process.kill(-record.pid, "SIGKILL");
      if (record.command === reused) {
        writeFileSync(path, JSON.stringify({ ...record, pid: bystander.pid }));
      }
    }
    await until("the commands to die", () => !isUp(lab.pid("reused")));

    const second = lab.open(["--chat", "main"]);
    for (const command of [rebooted, reused]) {
      const report = await reportOf(sessionFile, command);
      assert.equal(report.status, "lost");
      assert.equal(report.exitCode, undefined);
      assert.match(report.text, /left no exit status/u);
      assert.match(report.text, /-started/u);
    }
    const lost = await reportOf(sessionFile, reused);
    await second.say(run({ name: "task", args: { action: "stop", id: lost.taskId } }));
    await second.close();
    assert.ok(bystander.pid !== undefined && isUp(bystander.pid), "the other process is alive");

    const third = lab.open(["--chat", "main"]);
    await third.say("still there?");
    await third.close();
    assert.equal(reports(sessionFile).length, 2, "lost is said once");
  } finally {
    bystander.kill("SIGKILL");
    await lab.cleanUp();
  }
});

void test("a worker that finishes after a restart still hands its answer to the chat", async () => {
  const lab = await setUp();
  try {
    const spawned = `${process.execPath} ${BIN} spawn --name scout "${HELD_REPLY}"`;
    const first = lab.open(["--chat", "main"]);
    await first.say(run(background(spawned, { title: "scout" })));
    const sessionFile = await first.sessionFile();
    await until("the worker to ask the model", () => lab.held.length === 1);
    await first.kill("SIGTERM");

    const second = lab.open(["--chat", "main"]);
    await second.say("back again");
    assert.equal(reports(sessionFile).length, 0, "the worker is still working");
    lab.held[0]?.();
    const report = await reportOf(sessionFile, spawned);
    assert.equal(report.status, "completed");
    assert.match(report.text, new RegExp(`reply to ${HELD_REPLY}`, "u"));
  } finally {
    await lab.cleanUp();
  }
});

void test("a chat without a name takes its tasks with it, however it ends", async () => {
  const lab = await setUp();
  try {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const names = [`back-${signal}`, `front-${signal}`] as const;
      const [inBack, inFront] = [job(names[0]), job(names[1])];
      const window = lab.open([]);
      await window.say(run(background(inBack)));
      const holding = run(bash(inFront, { timeout: 600 }));
      await window.ask("prompt", { message: holding });
      for (const name of names) await lab.started(name);
      await window.kill(signal);
      for (const name of names) {
        await until(`${name} to die`, () => !isUp(lab.pid(name)));
      }
    }
  } finally {
    await lab.cleanUp();
  }
});

void test("several tasks that ended while the chat was closed are each reported once", async () => {
  const lab = await setUp();
  try {
    const names = ["one", "two", "three"];
    const commands = names.map((name) => job(name, `echo ${name}`));
    const first = lab.open(["--chat", "main"]);
    await first.say(run(...commands.map((command) => background(command))));
    const sessionFile = await first.sessionFile();
    for (const name of names) await lab.started(name);
    await first.kill("SIGTERM");
    for (const name of names) lab.release(name);
    for (const name of names) await until(`${name} to end`, () => !isUp(lab.pid(name)));

    const second = lab.open(["--chat", "main"]);
    for (const command of commands) await reportOf(sessionFile, command);
    await second.say("all in");
    await second.close();
    assert.equal(reports(sessionFile).length, commands.length);
  } finally {
    await lab.cleanUp();
  }
});

void test("interrupting the agent never throws away a finished task's report", async () => {
  const lab = await setUp();
  try {
    for (const args of [["--chat", "main"], []]) {
      const name = `during-${args.length}`;
      const command = job(name);
      const window = lab.open(args);
      await window.say(run(background(command)));
      const sessionFile = await window.sessionFile();
      await lab.started(name);
      const waiting = lab.held.length;
      await window.ask("prompt", { message: HELD_REPLY });
      await until("the model to be busy", () => lab.held.length > waiting);
      lab.release(name);
      await until(`${name} to end`, () => !isUp(lab.pid(name)));
      await delay(500);
      await window.ask("clear_queue");
      await window.ask("abort");
      const report = await reportOf(sessionFile, command);
      assert.equal(report.status, "completed");
      await window.say("carry on");
      assert.equal(reports(sessionFile).length, 1);
      await window.close();
    }
  } finally {
    await lab.cleanUp();
  }
});
