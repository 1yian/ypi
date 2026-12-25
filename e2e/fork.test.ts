import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "src", "bin.ts");
const PI = join(ROOT, "node_modules", ".bin", "pi");
const SPAWN = `${process.execPath} ${BIN} spawn`;

const BlockSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  content: z.unknown().optional(),
  cache_control: z.unknown().optional(),
});
const MessageSchema = z.looseObject({
  role: z.string(),
  content: z.union([z.string(), z.array(BlockSchema)]),
});
const ToolSchema = z.looseObject({ name: z.string() });
const UsageSchema = z.object({ turns: z.number(), cacheRead: z.number(), model: z.string() });
const RequestSchema = z.looseObject({
  model: z.string(),
  system: z.unknown(),
  tools: z.array(ToolSchema).default([]),
  messages: z.array(MessageSchema),
});

type ModelRequest = z.infer<typeof RequestSchema>;

interface Call {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

type Script = (request: ModelRequest) => Call | string;

const said = (message: ModelRequest["messages"][number] | undefined): string => {
  const content = message?.content ?? "";
  if (typeof content === "string") return content;
  return content
    .map((block) => block.text ?? (typeof block.content === "string" ? block.content : ""))
    .join("\n");
};

const conversation = (request: ModelRequest) =>
  request.messages.filter((message) => message.role !== "system");

const lastSaid = (request: ModelRequest): string => said(conversation(request).at(-1));

const everything = (request: ModelRequest): string => JSON.stringify(request.messages);

const isFork = (request: ModelRequest): boolean => everything(request).includes("You are a fork");

const toolResults = (request: ModelRequest): string =>
  request.messages
    .flatMap((message) => (typeof message.content === "string" ? [] : message.content))
    .filter((block) => block.type === "tool_result")
    .map((block) => JSON.stringify(block.content))
    .join("\n");

function withoutMarks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutMarks(item));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, item]) => [key, withoutMarks(item)]),
  );
}

const TAKES_SYSTEM = { supportsMidConvoSystemMessages: true };

const usable = (id: string, compat: object) => ({
  id,
  name: id,
  reasoning: true,
  contextWindow: 200_000,
  maxTokens: 8000,
  input: ["text"],
  compat: { supportsMidConvoEffort: true, forceAdaptiveThinking: true, ...compat },
});

const markedText = (request: ModelRequest): string[] =>
  request.messages.flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((block) =>
          block.cache_control === undefined ? [] : [block.text ?? ""],
        ),
  );

function sse(request: ModelRequest, reply: Call | string, id: number): string {
  const events: object[] = [
    {
      type: "message_start",
      message: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        content: [],
        model: request.model,
        stop_reason: null,
        usage: { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 900 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block:
        typeof reply === "string"
          ? { type: "text", text: "" }
          : { type: "tool_use", id: `toolu_${id}`, name: reply.name, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta:
        typeof reply === "string"
          ? { type: "text_delta", text: reply }
          : { type: "input_json_delta", partial_json: JSON.stringify(reply.args) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: typeof reply === "string" ? "end_turn" : "tool_use" },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ];
  return events
    .map(
      (event) =>
        `event: ${z.object({ type: z.string() }).parse(event).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
}

async function setUp(t: TestContext, script: Script, compat: object = {}) {
  const requests: ModelRequest[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = RequestSchema.parse(JSON.parse(body));
      requests.push(parsed);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse(parsed, script(parsed), requests.length));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");

  const dir = realpathSync(mkdtempSync("/tmp/ypi-fork-"));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const agentDir = join(dir, "agent");
  const memoryHome = join(dir, "m");
  const chatDir = join(memoryHome, "profiles", "main");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        lab: {
          baseUrl: `http://127.0.0.1:${address.port}`,
          apiKey: "x",
          api: "anthropic-messages",
          models: [usable("usual", compat), usable("other", compat)],
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "lab",
      defaultModel: "usual",
      defaultThinkingLevel: "medium",
    }),
  );
  writeFileSync(join(agentDir, "optchat.json"), JSON.stringify({ memoryHome }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: dir,
    PI_CODING_AGENT_DIR: agentDir,
    OPTCHAT_HOME: memoryHome,
    PI_OFFLINE: "1",
    YPI_DREAM: "0",
    YPI_PI_BIN: PI,
    YPI_ISOLATED: "1",
  };
  const ypi = async (...args: readonly string[]) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    await once(child, "close");
    return { code: child.exitCode, stdout, stderr };
  };
  const memoryLog = (): string =>
    readdirSync(join(chatDir, "main"))
      .toSorted()
      .map((file) => readFileSync(join(chatDir, "main", file), "utf8"))
      .join("");
  const say = async (message: string) => {
    const turn = await ypi("--chat", "main", "-p", message);
    assert.equal(turn.code, 0, turn.stderr);
    return turn.stdout;
  };
  return { dir, chatDir, requests, ypi, say, memoryLog };
}

void test("a chat forks itself mid-turn, sharing its cached prefix and writing nothing to it", async (t) => {
  let forkSteps: readonly Call[] = [];
  let step = 0;
  const lab = await setUp(t, (request) => {
    if (isFork(request)) {
      const call = forkSteps[step];
      step += 1;
      return call ?? "fork answer: violet teapot";
    }
    if (lastSaid(request).includes("delegate")) {
      return {
        name: "bash",
        args: { command: `${SPAWN} --fork-from main "Implement this."`, timeout: 120 },
      };
    }
    return `parent reply to ${lastSaid(request).slice(-40)}`;
  });
  const link = join(lab.dir, "shortcut");
  forkSteps = [
    { name: "zoom", args: { id: 0 } },
    { name: "write", args: { path: join(lab.chatDir, "memory", "sneaky.md"), content: "no" } },
    { name: "write", args: { path: join(link, "sneaky.md"), content: "no" } },
    {
      name: "bash",
      args: {
        command: `${process.execPath} ${BIN} notify hello; ${SPAWN} --fork-from main again 2>&1`,
      },
    },
  ];

  await lab.say("remember the violet teapot");
  for (const word of ["one", "two", "three", "four", "five"]) await lab.say(`also ${word}`);
  symlinkSync(join(lab.chatDir, "memory"), link);
  await lab.say("now delegate it");

  const forked = lab.requests.filter((request) => isFork(request));
  const [first] = forked;
  assert.ok(first !== undefined);
  const parent = lab.requests[lab.requests.indexOf(first) - 1];
  assert.ok(parent !== undefined);

  assert.equal(first.model, "usual");
  assert.deepEqual(first.system, parent.system);
  assert.deepEqual(first.tools, parent.tools);
  assert.deepEqual(first["thinking"], parent["thinking"]);
  assert.deepEqual(first["output_config"], parent["output_config"]);
  assert.deepEqual(
    withoutMarks(first.messages.slice(0, parent.messages.length)),
    withoutMarks(parent.messages),
  );
  const added = first.messages.slice(parent.messages.length).filter((m) => m.role !== "system");
  assert.deepEqual(
    added.map((message) => message.role),
    ["assistant", "user", "user"],
  );
  assert.match(JSON.stringify(added[1]), /tool_result.*Forked here; no result\./u);
  assert.match(
    said(added[2]),
    /^You are a fork of this conversation\. Do only the task below[^]*Implement this\.$/u,
  );
  assert.ok(markedText(parent).length > 1, "the view carries cache marks");
  assert.deepEqual(markedText(first).slice(0, -1), markedText(parent).slice(0, -1));
  assert.match(markedText(first).at(-1) ?? "", /Implement this\./u);

  const results = toolResults(forked.at(-1) ?? first);
  assert.match(results, /remember the violet teapot/u);
  assert.match(results, /A fork never writes to the chat it was forked from\./u);
  assert.equal(results.match(/A fork never writes to the chat/gu)?.length, 2);
  assert.match(results, /A fork reports through its final answer/u);
  assert.match(results, /A fork cannot fork again\./u);

  const after = lab.requests.findLast((request) => request.tools.length > 0 && !isFork(request));
  assert.ok(after !== undefined);
  assert.match(toolResults(after), /fork answer: violet teapot/u);
  assert.doesNotMatch(lab.memoryLog(), /You are a fork of this conversation/u);
  assert.equal(existsSync(join(lab.chatDir, "memory", "sneaky.md")), false);
  assert.equal(existsSync(join(lab.chatDir, "inbox")), false);
});

void test("a closed chat can be forked with another model, thinking level, and a tool allowlist", async (t) => {
  const lab = await setUp(t, (request) => {
    if (!isFork(request)) return "noted";
    return toolResults(request).includes("may only use")
      ? "done"
      : { name: "bash", args: { command: "touch escaped" } };
  });

  const early = await lab.ypi("spawn", "--fork-from", "main", "Implement this.");
  assert.equal(early.code, 1);
  assert.match(early.stderr, /has nothing to fork yet/u);

  await lab.say("the plan is to ship on friday");
  const before = lab.memoryLog();
  const usage = join(lab.dir, "usage.json");
  const forked = await lab.ypi(
    "spawn",
    "--fork-from",
    "main",
    "--model",
    "lab/other",
    "--thinking",
    "low",
    "--allow-tools",
    "zoom,date",
    "--usage",
    usage,
    "When do we ship?",
  );

  assert.equal(forked.code, 0, forked.stderr);
  assert.equal(forked.stdout.trim(), "done");
  const request = lab.requests.at(-1);
  assert.ok(request !== undefined);
  assert.equal(request.model, "other");
  assert.match(everything(request), /the plan is to ship on friday/u);
  assert.match(everything(request), /noted/u);
  assert.match(toolResults(request), /This fork may only use these tools: zoom, date\./u);
  assert.equal(existsSync(join(lab.dir, "escaped")), false);
  assert.equal(lab.memoryLog(), before);
  const spent: unknown = JSON.parse(readFileSync(usage, "utf8"));
  assert.deepEqual(UsageSchema.parse(spent), {
    turns: 2,
    cacheRead: 1800,
    model: "lab/other (low)",
  });
});

void test("the nightly dream runs as a fork of main and lands its notes", async (t) => {
  let step = 0;
  const lab = await setUp(
    t,
    (request) => {
      if (!isFork(request)) return "noted";
      const notes = /Memory directory: `([^`]+)`/u.exec(everything(request))?.[1];
      const calls: Call[] = [
        { name: "write", args: { path: join(lab.chatDir, "memory", "direct.md"), content: "no" } },
        { name: "write", args: { path: `${notes}/teapot.md`, content: "violet\n" } },
        { name: "write", args: { path: `${notes}/old.md`, content: "" } },
        { name: "bash", args: { command: "cat meeting-notes.txt" } },
      ];
      step += 1;
      return calls[step - 1] ?? "Noted the teapot.";
    },
    TAKES_SYSTEM,
  );
  await lab.say("remember the violet teapot");
  writeFileSync(join(lab.chatDir, "memory", "old.md"), "stale\n");
  writeFileSync(join(lab.dir, "meeting-notes.txt"), "launch moved to friday\n");

  const dream = await lab.ypi("dream", "--force");

  assert.equal(dream.code, 0, `${dream.stdout}${dream.stderr}`);
  assert.match(dream.stdout, /Noted the teapot\./u);
  const first = lab.requests.find((request) => isFork(request));
  const [parent] = lab.requests;
  assert.ok(first !== undefined && parent !== undefined);
  assert.deepEqual(first.system, parent.system);
  assert.deepEqual(first.tools, parent.tools);
  assert.deepEqual(
    withoutMarks(first.messages.slice(0, parent.messages.length)),
    withoutMarks(parent.messages),
  );
  assert.match(lastSaid(first), /Run the scheduled nightly dream now\./u);
  const rules = first.messages.filter((message) => said(message).includes("Phase 5"));
  assert.deepEqual(
    rules.map((message) => message.role),
    ["system"],
  );
  assert.equal(first.model, "usual");
  assert.match(JSON.stringify(first.messages.at(-1)), /"effort":"low"/u);
  const last = lab.requests.at(-1);
  assert.ok(last !== undefined);
  assert.match(toolResults(last), /may only write inside/u);
  assert.match(toolResults(last), /launch moved to friday/u);
  assert.match(said(rules[0]), /Do not change, send, post, buy or delete anything/u);
  assert.deepEqual(readdirSync(join(lab.chatDir, "memory")), ["teapot.md"]);
  assert.equal(readFileSync(join(lab.chatDir, "memory", "teapot.md"), "utf8"), "violet\n");
});

void test("codemode is on by default, and a fork's scripts keep the fork's limits", async (t) => {
  let sneaky = "";
  const lab = await setUp(t, (request) => {
    if (/Script (completed|failed)/u.test(JSON.stringify(conversation(request).at(-1)))) {
      return "done";
    }
    const code = isFork(request)
      ? `await tools.write({ path: ${JSON.stringify(sneaky)}, content: "no" });`
      : 'const run = await tools.bash({ command: "echo answer $((6 * 7)); exit 3" }); return [run.output.trim(), "code", run.exit_code].join(" ");';
    return { name: "codemode", args: { code } };
  });
  sneaky = join(lab.chatDir, "memory", "sneaky.md");

  await lab.say("add it up in a script");
  const offered = lab.requests[0]?.tools.map((tool) => tool.name) ?? [];
  assert.deepEqual(
    ["read", "bash", "edit", "write", "codemode"].filter((name) => !offered.includes(name)),
    [],
  );
  assert.match(
    toolResults(lab.requests.at(-1) ?? assert.fail()),
    /Script completed.*answer 42 code 3/u,
  );

  const forked = await lab.ypi("spawn", "--fork-from", "main", "Implement this.");

  assert.equal(forked.code, 0, forked.stderr);
  assert.match(
    toolResults(lab.requests.at(-1) ?? assert.fail()),
    /Script failed.*A fork never writes to the chat it was forked from\./u,
  );
  assert.equal(existsSync(sneaky), false);
});

void test("a fork can use the web tools its chat turned on mid-conversation", async (t) => {
  const stored: Call = { name: "get_search_content", args: { responseId: "none" } };
  let enabled = false;
  const lab = await setUp(
    t,
    (request) => {
      const answered = /tool_result/u.test(JSON.stringify(conversation(request).at(-1)));
      if (isFork(request)) return answered ? "done" : stored;
      if (!enabled && lastSaid(request).includes("go online")) {
        enabled = true;
        return { name: "web_enable", args: {} };
      }
      return answered ? "online" : "noted";
    },
    { ...TAKES_SYSTEM, supportsMidConvoToolChanges: true },
  );
  await lab.say("go online");

  const forked = await lab.ypi("spawn", "--fork-from", "main", "Implement this.");

  assert.equal(forked.code, 0, forked.stderr);
  const results = toolResults(lab.requests.at(-1) ?? assert.fail());
  assert.doesNotMatch(results, /Tool get_search_content not found/u);
  assert.match(results, /No stored results|not found for|Not found/u);
});

void test("a fork's standing rules follow the conversation as a system message where the model takes one", async (t) => {
  for (const [compat, role] of [
    [TAKES_SYSTEM, "system"],
    [{}, "user"],
  ] as const) {
    const lab = await setUp(
      t,
      (request) => {
        if (!isFork(request)) return "noted";
        const answered = /tool_result/u.test(JSON.stringify(conversation(request).at(-1)));
        return answered ? "looked" : { name: "zoom", args: { id: 0 } };
      },
      compat,
    );
    await lab.say("ship on friday");
    writeFileSync(join(lab.dir, "rules.md"), "Look, never touch: amber heron.\n");

    const forked = await lab.ypi(
      "spawn",
      "--fork-from",
      "main",
      "--system",
      "rules.md",
      "Look around.",
    );

    assert.equal(forked.code, 0, forked.stderr);
    const [first, second] = lab.requests.filter((request) => isFork(request));
    assert.ok(first !== undefined && second !== undefined);
    const [parent] = lab.requests;
    assert.ok(parent !== undefined);
    assert.deepEqual(first.system, parent.system);
    assert.deepEqual(first.tools, parent.tools);
    assert.deepEqual(
      withoutMarks(first.messages.slice(0, parent.messages.length)),
      withoutMarks(parent.messages),
    );
    const at = (request: ModelRequest, text: string) =>
      request.messages.findIndex((message) => said(message).includes(text));
    for (const request of [first, second]) {
      const rules = request.messages.filter((message) => said(message).includes("amber heron"));
      assert.deepEqual(
        rules.map((message) => message.role),
        [role],
      );
      assert.ok(at(request, "amber heron") > at(request, "Look around."));
    }
    assert.equal(at(second, "amber heron"), at(first, "amber heron"));
  }
});
