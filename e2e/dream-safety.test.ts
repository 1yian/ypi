import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { runDream, type DreamExecutionInput } from "../src/dream.ts";
import { acquireDreamLock, dreamLockPath, loadDreamState } from "../src/dream-store.ts";

const BIN = resolve(import.meta.dirname, "..", "src", "bin.ts");
const PI = resolve(import.meta.dirname, "..", "node_modules", ".bin", "pi");

const MessageSchema = z.object({ role: z.string(), content: z.unknown() });
const FunctionSchema = z.object({ name: z.string(), description: z.string() });
const ToolSchema = z.object({ function: FunctionSchema });
const RequestSchema = z.object({
  messages: z.array(MessageSchema),
  tools: z.array(ToolSchema).default([]),
});

type ModelRequest = z.infer<typeof RequestSchema>;

interface ModelReply {
  readonly calls?: readonly {
    readonly name: string;
    readonly args: Record<string, unknown> | ((notes: string) => Record<string, unknown>);
  }[];
  readonly text?: string;
  readonly finish?: "stop" | "length";
}

interface Sandbox {
  readonly dir: string;
  readonly memoryHome: string;
  readonly agentDir: string;
  readonly chatDir: string;
  readonly memoryDir: string;
}

function writeHistory(dataDir: string, texts: readonly string[], firstDate: Date): void {
  mkdirSync(join(dataDir, "main"), { recursive: true });
  const lines = texts.map((text, i) => {
    const date = new Date(firstDate.getTime() + i * 1000).toISOString();
    return JSON.stringify({ i, kind: "user", text, date });
  });
  writeFileSync(join(dataDir, "main", "log.jsonl"), `${lines.join("\n")}\n`);
}

function createSandbox(t: TestContext, notes: Readonly<Record<string, string>>): Sandbox {
  const dir = mkdtempSync("/tmp/ypi-dream-");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const memoryHome = join(dir, "memory-home");
  const agentDir = join(dir, "agent");
  const chatDir = join(memoryHome, "profiles", "main");
  const memoryDir = join(chatDir, "memory");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  writeHistory(chatDir, ["remember the violet teapot", "thanks"], new Date());
  writeFileSync(join(chatDir, "AGENTS.md"), "Keep replies short.\n");
  for (const [name, text] of Object.entries(notes)) writeFileSync(join(memoryDir, name), text);
  return { dir, memoryHome, agentDir, chatDir, memoryDir };
}

function streamChunk(delta: object, finishReason: string | null): string {
  const chunk = {
    id: "local",
    object: "chat.completion.chunk",
    created: 1,
    model: "scripted",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

async function runYpi(
  sandbox: Sandbox,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ readonly code: number | null; readonly output: string }> {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: sandbox.dir,
    env: {
      PATH: process.env["PATH"],
      HOME: sandbox.dir,
      TMPDIR: sandbox.dir,
      PI_CODING_AGENT_DIR: sandbox.agentDir,
      OPTCHAT_HOME: sandbox.memoryHome,
      PI_OFFLINE: "1",
      YPI_PI_BIN: PI,
      YPI_ISOLATED: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  await once(child, "close");
  return { code: child.exitCode, output };
}

async function serveModel(
  t: TestContext,
  sandbox: Sandbox,
  replies: readonly ModelReply[],
  maxTurns: number,
): Promise<readonly ModelRequest[]> {
  const requests: ModelRequest[] = [];
  let notes = "";
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = RequestSchema.parse(JSON.parse(body));
      const asked = JSON.stringify(parsed.messages);
      if (parsed.tools.length === 0 || !asked.includes("You are a fork")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `${streamChunk({ role: "assistant", content: "noted" }, null)}${streamChunk({}, "stop")}data: [DONE]\n\n`,
        );
        return;
      }
      notes = /Memory directory: `([^`]+)`/u.exec(asked)?.[1] ?? notes;
      const reply = replies[requests.length] ?? { text: "out of script" };
      requests.push(parsed);
      const delta =
        reply.calls === undefined
          ? { role: "assistant", content: reply.text }
          : {
              role: "assistant",
              tool_calls: reply.calls.map(({ name, args }, index) => ({
                index,
                id: `call_${requests.length}_${index}`,
                type: "function",
                function: {
                  name,
                  arguments: JSON.stringify(typeof args === "function" ? args(notes) : args),
                },
              })),
            };
      const finish = reply.finish ?? (reply.calls === undefined ? "stop" : "tool_calls");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${streamChunk(delta, null)}${streamChunk({}, finish)}data: [DONE]\n\n`);
    });
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  writeFileSync(
    join(sandbox.agentDir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: "local-only",
          models: [{ id: "scripted", name: "scripted", contextWindow: 64_000, maxTokens: 2048 }],
        },
      },
    }),
  );
  writeFileSync(
    join(sandbox.agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "local", defaultModel: "scripted" }),
  );
  writeFileSync(
    join(sandbox.agentDir, "optchat.json"),
    JSON.stringify({ memoryHome: sandbox.memoryHome, dream: { maxTurns } }),
  );
  const parent = await runYpi(sandbox, ["--chat", "main", "-p", "keep this in mind"], {
    YPI_DREAM: "0",
  });
  assert.equal(parent.code, 0, parent.output);
  return requests;
}

function runDreamCommand(sandbox: Sandbox, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  return runYpi(sandbox, ["dream", ...args], env);
}

function dreamWith(sandbox: Sandbox, act: (input: DreamExecutionInput) => unknown) {
  return runDream({
    memoryHome: sandbox.memoryHome,
    execute: async (input) => {
      await act(input);
      return { summary: "done", turns: 1, model: "scripted" };
    },
  });
}

function readNotes(sandbox: Sandbox): Record<string, string> {
  return Object.fromEntries(
    readdirSync(sandbox.memoryDir)
      .toSorted()
      .filter((name) => name.endsWith(".md"))
      .map((name) => [name, readFileSync(join(sandbox.memoryDir, name), "utf8")]),
  );
}

void test("a forked dream lands its staged notes, and an emptied note is deleted", async (t) => {
  const sandbox = createSandbox(t, { "topic.md": "important\n", "old.md": "stale\n" });
  const requests = await serveModel(
    t,
    sandbox,
    [
      {
        calls: [
          { name: "zoom", args: { id: 0 } },
          {
            name: "bash",
            args: (notes) => ({
              command: `echo teapot > "${notes}/topic.md"; : > "${notes}/old.md"`,
            }),
          },
        ],
      },
      { text: "Noted the teapot." },
    ],
    3,
  );

  const { code, output } = await runDreamCommand(sandbox, []);

  assert.equal(code, 0, output);
  assert.match(output, /Noted the teapot\./u);
  assert.equal(requests.length, 2);
  const toolResults = requests[1]?.messages.filter(({ role }) => role === "tool") ?? [];
  assert.match(JSON.stringify(toolResults.at(-2)), /0\+1\|user: remember the violet teapot/u);
  assert.deepEqual(readNotes(sandbox), { "topic.md": "teapot\n" });
  assert.equal(loadDreamState(sandbox.chatDir).lastMessageId, 3);
});

void test("a dream cut off by the output limit or the turn limit changes nothing", async (t) => {
  const write = {
    calls: [
      { name: "bash", args: (notes: string) => ({ command: `echo part > "${notes}/topic.md"` }) },
    ],
  };
  const cases = [
    {
      replies: [write, { text: "Consolida", finish: "length" }],
      maxTurns: 5,
      error: /did not finish its answer/u,
    },
    { replies: [write, write, write], maxTurns: 2, error: /exceeded max turns \(2\)/u },
  ] as const;
  for (const { replies, maxTurns, error } of cases) {
    const sandbox = createSandbox(t, { "topic.md": "important\n" });
    const requests = await serveModel(t, sandbox, replies, maxTurns);

    const { code, output } = await runDreamCommand(sandbox, []);

    assert.equal(code, 1, output);
    assert.match(output, error);
    assert.equal(requests.length, 2);
    assert.deepEqual(readNotes(sandbox), { "topic.md": "important\n" });
    assert.equal(loadDreamState(sandbox.chatDir).lastMessageId, undefined);
  }
});

void test("turning dreams off stops scheduled runs but not a forced one", async (t) => {
  const sandbox = createSandbox(t, {});
  const requests = await serveModel(t, sandbox, [{ text: "Nothing to update." }], 1);

  for (const env of [{ YPI_DREAM: "0" }, { YPI_OPTCHAT: "0" }]) {
    const { output } = await runDreamCommand(sandbox, ["--verbose"], env);
    assert.match(output, /Dream skipped: disabled/u);
  }
  assert.equal(requests.length, 0);

  const forced = await runDreamCommand(sandbox, ["--force"], { YPI_DREAM: "0" });
  assert.match(forced.output, /Dream completed/u);
  assert.equal(requests.length, 1);
});

void test("a dream writes through soft links to notes and rules kept elsewhere", async (t) => {
  const sandbox = createSandbox(t, { "topic.md": "important\n" });
  const shared = join(sandbox.dir, "shared");
  mkdirSync(shared);
  for (const name of ["memory", "AGENTS.md"]) {
    renameSync(join(sandbox.chatDir, name), join(shared, name));
    symlinkSync(join(shared, name), join(sandbox.chatDir, name));
  }

  const result = await dreamWith(sandbox, ({ staging }) => {
    writeFileSync(join(staging.memoryDir, "topic.md"), "teapot\n");
    writeFileSync(staging.agentsMdPath, "Keep replies very short.\n");
  });

  assert.equal(result.status, "ok");
  assert.equal(readFileSync(join(shared, "memory", "topic.md"), "utf8"), "teapot\n");
  assert.equal(readFileSync(join(shared, "AGENTS.md"), "utf8"), "Keep replies very short.\n");
  assert.equal(readlinkSync(join(sandbox.chatDir, "AGENTS.md")), join(shared, "AGENTS.md"));
});

void test("a dream that lost its lock changes no note and leaves the newer dream's state alone", async (t) => {
  const sandbox = createSandbox(t, { "topic.md": "important\n" });
  let newer: Awaited<ReturnType<typeof runDream>> | undefined;

  const older = await dreamWith(sandbox, async ({ staging }) => {
    writeFileSync(join(staging.memoryDir, "topic.md"), "older dream\n");
    const blocked = await dreamWith(sandbox, () => undefined);
    assert.deepEqual(blocked, { status: "skipped", reason: "already_running" });

    writeFileSync(
      dreamLockPath(sandbox.chatDir),
      JSON.stringify({ pid: process.pid, startedAt: "2020-01-01T00:00:00Z", runId: staging.runId }),
    );
    newer = await dreamWith(sandbox, (input) => {
      writeFileSync(join(input.staging.memoryDir, "topic.md"), "newer dream\n");
    });
  });

  assert.equal(newer?.status, "ok");
  assert.equal(older.status, "failed");
  assert.deepEqual(readNotes(sandbox), { "topic.md": "newer dream\n" });
  assert.equal(readFileSync(join(sandbox.chatDir, "AGENTS.md"), "utf8"), "Keep replies short.\n");
  assert.equal(loadDreamState(sandbox.chatDir).lastStatus, "ok");
  assert.equal(loadDreamState(sandbox.chatDir).lastMessageId, 1);
  const lock = acquireDreamLock(sandbox.chatDir, "after");
  assert.ok(lock !== undefined);
  lock.release();
});

void test("renaming a note by letter case keeps the note", async (t) => {
  const sandbox = createSandbox(t, { "topic.md": "important\n", "same.md": "same\n" });

  const result = await dreamWith(sandbox, ({ staging }) => {
    rmSync(join(staging.memoryDir, "topic.md"));
    writeFileSync(join(staging.memoryDir, "Topic.md"), "still important\n");
    rmSync(join(staging.memoryDir, "same.md"));
    writeFileSync(join(staging.memoryDir, "Same.md"), "same\n");
  });

  assert.equal(result.status, "ok");
  assert.deepEqual(readNotes(sandbox), { "Same.md": "same\n", "Topic.md": "still important\n" });
});

void test("a note is only removed once everything it was folded into has landed", async (t) => {
  const sandbox = createSandbox(t, { "topic.md": "important\n" });

  const result = await dreamWith(sandbox, ({ staging }) => {
    rmSync(join(staging.memoryDir, "topic.md"));
    writeFileSync(join(staging.memoryDir, "combined.md"), "important, combined\n");
    writeFileSync(join(sandbox.memoryDir, "combined.md"), "written by the user meanwhile\n");
  });

  assert.equal(result.status, "ok");
  assert.deepEqual(result.merge.deferred.toSorted(), ["memory/combined.md", "memory/topic.md"]);
  assert.deepEqual(readNotes(sandbox), {
    "combined.md": "written by the user meanwhile\n",
    "topic.md": "important\n",
  });
  assert.equal(loadDreamState(sandbox.chatDir).lastMessageId, undefined);
});

void test("a merge that fails halfway puts every note back", async (t) => {
  const sandbox = createSandbox(t, { "facts.md": "important\n" });
  const lockedDir = join(sandbox.memoryDir, "locked");
  mkdirSync(lockedDir);
  writeFileSync(join(lockedDir, "old.md"), "old\n");

  const result = await dreamWith(sandbox, ({ staging }) => {
    writeFileSync(join(staging.memoryDir, "facts.md"), "rewritten\n");
    writeFileSync(join(staging.memoryDir, "new.md"), "new\n");
    rmSync(join(staging.memoryDir, "locked", "old.md"));
    chmodSync(lockedDir, 0o500);
  });
  chmodSync(lockedDir, 0o700);

  assert.equal(result.status, "failed");
  assert.match(result.error, /EACCES/u);
  assert.deepEqual(readNotes(sandbox), { "facts.md": "important\n" });
  assert.deepEqual(readdirSync(sandbox.memoryDir).toSorted(), ["facts.md", "locked"]);
  assert.ok(existsSync(join(lockedDir, "old.md")));
});

void test("a dream reviews a replaced chat history from the right place and refuses a missing one", async (t) => {
  const sandbox = createSandbox(t, {});
  const generation = "memories/077b2980-2d18-4157-9b0f-8585f7a84804";
  const pointer = join(sandbox.chatDir, "active-memory.json");
  let prompt = "";
  mkdirSync(join(sandbox.chatDir, "dream"));
  writeFileSync(
    join(sandbox.chatDir, "dream", "state.json"),
    JSON.stringify({ lastDreamDate: "2020-01-01", lastMessageId: 0, consecutiveFailures: 0 }),
  );
  const first = await dreamWith(sandbox, (input) => {
    ({ prompt } = input);
  });
  assert.equal(first.status, "ok");
  assert.match(prompt, /message `1` through `1`/u);

  writeFileSync(pointer, JSON.stringify(generation));
  const missing = await dreamWith(sandbox, () => undefined);
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /Active memory generation is missing/u);

  const rebuilt = join(sandbox.chatDir, generation);
  writeHistory(rebuilt, ["a", "b", "c", "d"], new Date(Date.now() + 60_000));
  const afterRebuild = await dreamWith(sandbox, (input) => {
    ({ prompt } = input);
  });
  assert.equal(afterRebuild.status, "ok");
  assert.match(prompt, /message `0` through `3`/u);

  writeHistory(rebuilt, ["e", "f"], new Date(Date.now() + 120_000));
  const afterRewind = await dreamWith(sandbox, (input) => {
    ({ prompt } = input);
  });
  assert.equal(afterRewind.status, "ok");
  assert.match(prompt, /message `0` through `1`/u);
  const again = await dreamWith(sandbox, () => undefined);
  assert.deepEqual(again, { status: "skipped", reason: "no_new_messages" });
});
