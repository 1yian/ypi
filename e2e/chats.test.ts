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
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { z } from "zod";
import { buildPiLaunchPlan } from "../src/launch.ts";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "src", "bin.ts");
const PI = join(ROOT, "node_modules", ".bin", "pi");

const PartSchema = z.object({ text: z.string().optional() });
const PartsSchema = z.array(PartSchema);
const ContentSchema = z.union([z.string(), PartsSchema]).nullish();
const MessageListSchema = z.array(z.object({ role: z.string(), content: ContentSchema }));
const ForkPointSchema = z.object({ entryId: z.string(), text: z.string() });
const RequestSchema = z.object({
  model: z.string(),
  messages: MessageListSchema,
  tools: z.array(z.unknown()).default([]),
});
const ReplySchema = z.object({
  type: z.string(),
  id: z.string().optional(),
  success: z.boolean().optional(),
  data: z.unknown().optional(),
});
const StateSchema = z.object({
  model: z.object({ provider: z.string(), id: z.string() }),
  thinkingLevel: z.string(),
  sessionFile: z.string(),
});
const MessagesSchema = z.object({
  messages: MessageListSchema,
});
const ForkPointsSchema = z.object({
  messages: z.array(ForkPointSchema),
});
const MemoryLineSchema = z.object({ text: z.string() });

const textOf = (content: z.infer<typeof ContentSchema>): string =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

async function startModelServer() {
  const requests: z.infer<typeof RequestSchema>[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = RequestSchema.parse(JSON.parse(body));
      requests.push(parsed);
      const asked = textOf(parsed.messages.findLast((m) => m.role === "user")?.content);
      const answer = `reply to ${asked.trim().split("\n").at(-1) ?? ""}`;
      const chunk = (delta: unknown, finish: string | null): string =>
        `data: ${JSON.stringify({
          id: "x",
          object: "chat.completion.chunk",
          created: 1,
          model: parsed.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { requests, server, url: `http://127.0.0.1:${address.port}/v1` };
}

class Window {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly replies = new EventTarget();
  private readonly seen: z.infer<typeof ReplySchema>[] = [];
  private count = 0;

  public constructor(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [BIN, "--mode", "rpc", ...args], { cwd, env });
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

  public async say(message: string): Promise<void> {
    this.seen.length = 0;
    await this.ask("prompt", { message });
    await this.until((reply) => reply.type === "agent_settled");
    await this.ask("get_state");
  }

  public async state() {
    return StateSchema.parse(await this.ask("get_state"));
  }

  public async onScreen(): Promise<string[]> {
    const { messages } = MessagesSchema.parse(await this.ask("get_messages"));
    return messages
      .filter(({ role }) => role === "user" || role === "assistant")
      .map(({ content }) => textOf(content));
  }

  public async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const closed = once(this.child, "exit");
    this.child.stdin.end();
    await closed;
  }
}

async function setUp() {
  const upstream = await startModelServer();
  const dir = realpathSync(mkdtempSync("/tmp/ypi-"));
  const agentDir = join(dir, "agent");
  const memoryHome = join(dir, "m");
  mkdirSync(agentDir);
  mkdirSync(join(dir, "elsewhere"));
  const small = { reasoning: true, contextWindow: 200_000, maxTokens: 8000, input: ["text"] };
  const model = (id: string) => ({ id, name: id, ...small });
  const models = [model("usual"), model("picked"), model("summary")];
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: { lab: { baseUrl: upstream.url, apiKey: "x", api: "openai-completions", models } },
    }),
  );
  const settings = join(agentDir, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({ defaultProvider: "lab", defaultModel: "usual", defaultThinkingLevel: "low" }),
  );
  writeFileSync(
    join(agentDir, "optchat.json"),
    JSON.stringify({
      memoryHome,
      profile: "main",
      foldTokens: 150_000,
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
    YPI_CHAT: "main",
  };
  const windows: Window[] = [];
  const chatDir = (name: string): string => join(memoryHome, "profiles", name);
  const memory = (name: string): string[] => {
    const folder = join(chatDir(name), "main");
    return readdirSync(folder)
      .toSorted()
      .flatMap((file) => readFileSync(join(folder, file), "utf8").trim().split("\n"))
      .filter((line) => line.length > 0)
      .map((line) => MemoryLineSchema.parse(JSON.parse(line)).text);
  };
  return {
    dir,
    agentDir,
    memoryHome,
    env,
    settings,
    requests: upstream.requests,
    chatDir,
    memory,
    open: (args: readonly string[], cwd = dir): Window => {
      const window = new Window(args, cwd, env);
      windows.push(window);
      return window;
    },
    run: async (args: readonly string[]) => {
      const child = spawn(process.execPath, [BIN, ...args], { cwd: dir, env });
      child.stdin.end();
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString();
      });
      await once(child, "close");
      return { code: child.exitCode, out, err };
    },
    cleanUp: async (): Promise<void> => {
      await Promise.all(windows.map((window) => window.close()));
      upstream.server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

void test("a named chat reopens with its messages, model, thinking level, and memory, from any folder", async () => {
  const lab = await setUp();
  try {
    const settingsBefore = readFileSync(lab.settings, "utf8");
    const first = lab.open(["--chat", "main"]);
    await first.say("first question");
    await first.ask("set_model", { provider: "lab", modelId: "picked" });
    await first.ask("set_thinking_level", { level: "high" });
    await first.say("second question");
    const { sessionFile } = await first.state();
    await first.close();

    const said = [
      "first question",
      "reply to first question",
      "second question",
      "reply to second question",
    ];
    for (const [args, cwd] of [
      [["--chat", "main"], lab.dir],
      [["--optchat-profile", "main"], join(lab.dir, "elsewhere")],
    ] as const) {
      const again = lab.open(args, cwd);
      const state = await again.state();
      assert.equal(state.sessionFile, sessionFile, "the same chat, not a new one");
      assert.equal(state.model.id, "picked");
      assert.equal(state.thinkingLevel, "high");
      assert.deepEqual(await again.onScreen(), said);
      assert.deepEqual(lab.memory("main"), said, "reopening adds nothing to memory");

      const next = `question from ${args[0]}`;
      await again.say(next);
      said.push(next, `reply to ${next}`);
      assert.deepEqual(lab.memory("main"), said);
      const sent = lab.requests.at(-1);
      const [memoryAndLast = ""] = (sent?.messages ?? [])
        .filter(({ role }) => role === "user")
        .map(({ content }) => textOf(content));
      assert.equal(memoryAndLast.split("user: first question").length, 2, "memory once");
      assert.equal(sent?.messages.filter(({ role }) => role === "user").length, 2);
      await again.close();
    }
    assert.equal(readFileSync(lab.settings, "utf8"), settingsBefore, "global default untouched");
  } finally {
    await lab.cleanUp();
  }
});

void test("workers, one-off runs, new chats, and forks never write to the named chat", async () => {
  const lab = await setUp();
  try {
    const main = lab.open(["--chat", "main"]);
    await main.say("only this belongs to main");
    const { sessionFile } = await main.state();
    await main.close();
    const ledger = join(lab.chatDir("main"), "usage.jsonl");
    const snapshot = (): string =>
      [readFileSync(sessionFile, "utf8"), readFileSync(ledger, "utf8"), ...lab.memory("main")].join(
        "\n",
      );
    const before = snapshot();

    const worker = await lab.run(["spawn", "--name", "scout", "worker task"]);
    assert.match(worker.out, /reply to worker task/u, worker.err);
    const oneOff = await lab.run(["-p", "one-off task"]);
    assert.match(oneOff.out, /reply to one-off task/u, oneOff.err);
    assert.equal(snapshot(), before, "a worker or a one-off run stays out of main");

    const reopened = lab.open(["--chat", "main"]);
    const points = ForkPointsSchema.parse(await reopened.ask("get_fork_messages"));
    assert.equal(points.messages.length, 1);
    await reopened.ask("new_session");
    await reopened.say("said in a new chat");
    const fresh = await reopened.state();
    assert.notEqual(fresh.sessionFile, sessionFile);
    await reopened.close();
    assert.equal(snapshot(), before, "/new leaves main as it was");

    const copy = lab.open(["--fork", sessionFile]);
    await copy.say("said in a copy");
    const copied = await copy.state();
    await copy.close();
    assert.notEqual(copied.sessionFile, sessionFile);
    assert.equal(snapshot(), before, "a copy has its own memory");
    const copies = readdirSync(join(lab.memoryHome, "profiles"))
      .filter((name) => name !== "main")
      .map((name) => lab.memory(name))
      .filter((lines) => lines.includes("said in a copy"));
    assert.deepEqual(copies, [
      [
        "only this belongs to main",
        "reply to only this belongs to main",
        "said in a copy",
        "reply to said in a copy",
      ],
    ]);
  } finally {
    await lab.cleanUp();
  }
});

void test("a chat that is already open refuses a second window and stays unchanged", async () => {
  const lab = await setUp();
  try {
    const main = lab.open(["--chat", "main"]);
    await main.say("hello");
    const { sessionFile } = await main.state();
    const before = readFileSync(sessionFile, "utf8");
    for (const args of [
      ["--chat", "main", "-p", "sneak in"],
      ["-c", "-p", "sneak in"],
      ["--session", sessionFile, "-p", "sneak in"],
    ]) {
      const second = await lab.run(args);
      assert.equal(second.code, 1);
      assert.match(second.err, /already open/iu);
      assert.equal(second.out, "");
    }
    assert.equal(readFileSync(sessionFile, "utf8"), before);
    assert.deepEqual(lab.memory("main"), ["hello", "reply to hello"]);
  } finally {
    await lab.cleanUp();
  }
});

void test("a chat with several past files opens the latest, draws only recent messages, and keeps all memory", async () => {
  const lab = await setUp();
  try {
    const older = lab.open(["--chat", "main"]);
    await older.say("older file");
    const old = await older.state();
    await older.close();

    const id = "0b0b0b0b-0000-4000-8000-000000000001";
    const latest = join(resolve(old.sessionFile, ".."), `2099-01-01T00-00-00-000Z_${id}.jsonl`);
    const at = "2099-01-01T00:00:00.000Z";
    const lines: unknown[] = [{ type: "session", version: 3, id, timestamp: at, cwd: lab.dir }];
    const add = (entry: Readonly<Record<string, unknown>>): void => {
      const parentId = lines.length === 1 ? null : `e${lines.length - 1}`;
      lines.push({ id: `e${lines.length}`, parentId, timestamp: at, ...entry });
    };
    add({ type: "model_change", provider: "lab", modelId: "picked" });
    add({ type: "custom", customType: "optchat.profile", data: { name: "main" } });
    add({ type: "custom", customType: "optchat.anchor", data: { profile: "main", base: 2 } });
    const past = Array.from({ length: 1500 }, (_, n) => `past question ${n}`);
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const text of past) {
      const content = [{ type: "text", text }];
      add({ type: "message", message: { role: "user", content, timestamp: 1 } });
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: `answer ${text}` }],
        api: "openai-completions",
        provider: "lab",
        model: "picked",
        usage: { ...usage, cost },
        stopReason: "stop",
        timestamp: 2,
      };
      add({ type: "message", message: answer });
    }
    writeFileSync(latest, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const ledger = join(lab.chatDir("main"), "usage.jsonl");
    const recent = { id: "x", date: at, role: "main", session: id, model: "picked" };
    writeFileSync(
      ledger,
      `${readFileSync(ledger, "utf8")}${JSON.stringify({ ...recent, usage: { ...usage, cost } })}\n`,
    );

    for (const turn of ["one", "two"]) {
      const reopened = lab.open(["--chat", "main"]);
      const state = await reopened.state();
      assert.equal(state.sessionFile, latest);
      assert.equal(state.model.id, "picked");
      const drawn = await reopened.onScreen();
      assert.ok(drawn.length >= 300 && drawn.length < 320, `drew ${drawn.length} messages`);
      const last = turn === "one" ? "answer past question 1499" : "reply to turn one";
      assert.equal(drawn.at(-1), last);
      await reopened.say(`turn ${turn}`);
      const sent = lab.requests.at(-1);
      assert.ok((sent?.tools.length ?? 0) > 0, "tools survive reopening");
      assert.ok(JSON.stringify(sent?.messages).length < 200_000, "the file is not sent whole");
      await reopened.close();
    }
    assert.deepEqual(lab.memory("main"), [
      "older file",
      "reply to older file",
      "turn one",
      "reply to turn one",
      "turn two",
      "reply to turn two",
    ]);
    const kept = readFileSync(latest, "utf8");
    assert.ok(kept.includes('"past question 0"'), "the file keeps every message");
    assert.equal(kept.split('"type":"compaction"').length, 2, "bounded once");
  } finally {
    await lab.cleanUp();
  }
});

void test("ypi picks a chat only when asked, or for a plain window with a usual chat", async () => {
  const lab = await setUp();
  try {
    const plan = (args: readonly string[], interactive: boolean) =>
      buildPiLaunchPlan(args, { packageRoot: ROOT, cwd: lab.dir, env: lab.env, interactive });
    assert.equal(plan([], true).chat?.name, "main", "the old config key still names the chat");
    assert.equal(plan(["hi"], false).chat, undefined);
    for (const args of [["-p", "x"], ["-c"], ["-r"], ["--session-id", "x"], ["--no-session"]]) {
      const chosen = plan(args, true);
      assert.equal(chosen.chat, undefined, args.join(" "));
      assert.deepEqual(chosen.args.slice(-args.length), args);
    }
    const kept = plan(["--optchat-profile", "main", "--session", "/x/y.jsonl"], true);
    assert.deepEqual(kept.args.slice(-4), ["--chat", "main", "--session", "/x/y.jsonl"]);
    assert.deepEqual(plan(["--chat=work", "-c"], true).args.slice(-2), ["--chat", "work"]);
    assert.equal(plan(["--", "--chat", "x"], false).chat, undefined);

    for (const args of [["--chat"], ["--chat", "Bad/Name"], ["--chat", "main", "--no-session"]]) {
      const refused = spawnSync(process.execPath, [BIN, ...args], { env: lab.env, cwd: lab.dir });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr.toString(), /^ypi: --chat/u);
    }
    assert.equal(existsSync(lab.chatDir("main")), false, "planning creates nothing");
  } finally {
    await lab.cleanUp();
  }
});
