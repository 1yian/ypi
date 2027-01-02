import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "src", "bin.ts");
const PASSWORD = `tea"pot&Violet/9!`;
const LATE_PASSWORD = "kettle-Blue-77";

const MessageSchema = z.looseObject({ role: z.string(), content: z.unknown() });
const RequestSchema = z.looseObject({
  messages: z.array(MessageSchema),
  tools: z.array(z.unknown()).default([]),
});
type Reply = string | { readonly command: string; readonly background?: boolean };

function completion(reply: Reply, id: number): string {
  const said = typeof reply === "string";
  const args = said ? {} : { command: reply.command, run_in_background: reply.background === true };
  const call = { name: "bash", arguments: JSON.stringify(args) };
  const delta = said
    ? { content: reply }
    : { tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: call }] };
  const finish = said ? "stop" : "tool_calls";
  const choices = [
    { index: 0, delta: { role: "assistant", ...delta } },
    { index: 0, delta: {}, finish_reason: finish },
  ];
  const chunks = choices.map((choice) => {
    const chunk = JSON.stringify({ id: `c${id}`, model: "usual", choices: [choice] });
    return `data: ${chunk}\n\n`;
  });
  return `${chunks.join("")}data: [DONE]\n\n`;
}

async function setUp(t: TestContext, replies: readonly Reply[]) {
  const sent: string[] = [];
  let answered = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      sent.push(body);
      const summarizing = RequestSchema.parse(JSON.parse(body)).tools.length === 0;
      const reply = summarizing ? "a summary" : (replies[answered] ?? "done");
      if (!summarizing) answered += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(completion(reply, answered));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const dir = realpathSync(mkdtempSync("/tmp/ypi-secrets-"));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  const agentDir = join(dir, "agent");
  const memoryHome = join(dir, "m");
  const vault = join(dir, "vault.json");
  mkdirSync(agentDir);
  const saveVault = (...passwords: readonly string[]) => {
    const items = passwords.map((value, i) => ({ label: `Vault: Item ${i + 1}`, value }));
    writeFileSync(vault, JSON.stringify([...items, { label: "Vault: Pin", value: "4821" }]));
  };
  saveVault(PASSWORD);
  const model = { id: "usual", name: "usual", contextWindow: 200_000, maxTokens: 8000 };
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        lab: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: "x",
          api: "openai-completions",
          models: [model],
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "lab", defaultModel: "usual" }),
  );
  writeFileSync(
    join(agentDir, "optchat.json"),
    JSON.stringify({ memoryHome, secretFilter: { command: `cat ${vault}`, watch: [vault] } }),
  );
  const ypi = async (...args: readonly string[]) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: dir,
      env: {
        PATH: process.env["PATH"],
        HOME: dir,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        YPI_DREAM: "0",
        YPI_PI_BIN: join(ROOT, "node_modules", ".bin", "pi"),
        YPI_ISOLATED: "1",
      },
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
  const say = async (message: string) => {
    const turn = await ypi("--chat", "main", "-p", message);
    assert.equal(turn.code, 0, turn.stderr);
    return turn;
  };
  const saved = (): string =>
    [agentDir, memoryHome]
      .flatMap((root) => readdirSync(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
      .join("\n");
  return { dir, vault, saveVault, sent, say, ypi, saved };
}

void test("a secret is hidden from the model and the disk, wherever it comes from, yet still works", async (t) => {
  const lab = await setUp(t, [
    { command: "node -p 'JSON.parse(fs.readFileSync(`vault.json`))[0].value'; echo pin 4821" },
    {
      command:
        "base64 < vault.json; node -p 'encodeURIComponent(JSON.parse(fs.readFileSync(`vault.json`))[0].value)'",
    },
    { command: `printf %s '${PASSWORD}' > used.txt` },
    { command: "cat vault.json", background: true },
    { command: "sleep 2" },
    "all done",
  ]);

  await lab.say(`my password is ${PASSWORD} ok`);

  const everything = [...lab.sent, lab.saved()].join("\n");
  for (const form of [
    PASSWORD,
    JSON.stringify(PASSWORD).slice(1, -1),
    encodeURIComponent(PASSWORD),
  ]) {
    assert.equal(everything.includes(form), false, "the secret got through");
  }
  assert.match(lab.sent[0] ?? "", /my password is \[Vault: Item 1\] ok/u);
  assert.match(lab.sent[1] ?? "", /\[Vault: Item 1\]\\npin 4821/u);
  assert.match(lab.sent[2] ?? "", /\\n\[Vault: Item 1\]/u);
  assert.match(lab.sent[3] ?? "", /printf %s '\[Vault: Item 1\]' > used\.txt/u);
  assert.equal(readFileSync(join(lab.dir, "used.txt"), "utf8"), PASSWORD);
  assert.match(lab.saved(), /my password is \[Vault: Item 1\] ok/u);
});

void test("a secret saved after it was said stops being sent, and can be masked on disk", async (t) => {
  const lab = await setUp(t, ["noted", "sure", "right"]);
  await lab.say(`remember ${LATE_PASSWORD} please`);
  assert.ok((lab.sent[0] ?? "").includes(LATE_PASSWORD));

  lab.saveVault(PASSWORD, LATE_PASSWORD);
  await lab.say("what did I say?");
  const last = lab.sent.at(-1) ?? "";
  assert.equal(last.includes(LATE_PASSWORD), false);
  assert.match(last, /remember \[Vault: Item 2\] please/u);

  const agentDir = join(lab.dir, "agent");
  const memory = join(lab.dir, "m");
  const log = join(memory, "profiles", "main", "main");
  const [name = ""] = readdirSync(log);
  const before = statSync(join(log, name));
  const scanned = await lab.ypi("secrets", "scan", agentDir, memory);
  assert.match(scanned.stdout, /\.jsonl\tVault: Item 2 x\d/u);
  assert.equal(scanned.stdout.includes(LATE_PASSWORD), false);
  assert.ok(lab.saved().includes(LATE_PASSWORD));
  await lab.ypi("secrets", "mask", agentDir, memory);
  assert.equal(lab.saved().includes(LATE_PASSWORD), false);
  const after = statSync(join(log, name));
  assert.equal(after.size, before.size);
  assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) < 1);
  await lab.say("still there?");
  assert.match(lab.sent.at(-1) ?? "", /remember \[Item 2\]\*+ please/u);

  const weak = await lab.ypi("secrets", "weak");
  assert.equal(weak.stdout, "Vault: Pin\n");
});

void test("when the secrets cannot be read, the chat still answers and says so", async (t) => {
  const lab = await setUp(t, ["hello there"]);
  writeFileSync(lab.vault, "not json");
  const turn = await lab.say("hi");
  assert.match(turn.stdout, /hello there/u);
  assert.match(turn.stderr, /secret filter could not read the secrets/u);
});

void test("masking finds a secret that crosses a read boundary in a large file", async (t) => {
  const lab = await setUp(t, []);
  const big = join(lab.dir, "big.log");
  const boundary = 8 * 1024 * 1024;
  writeFileSync(big, "é".repeat(boundary / 2 - 3));
  appendFileSync(big, `${PASSWORD} and ${PASSWORD}`);
  const { size } = statSync(big);
  const masked = await lab.ypi("secrets", "mask", big);
  assert.match(masked.stdout, /big\.log\tVault: Item 1 x2/u);
  assert.equal(statSync(big).size, size);
  assert.equal(readFileSync(big, "utf8").includes(PASSWORD), false);
  assert.ok(existsSync(big));

  appendFileSync(big, PASSWORD);
  const locked = join(lab.dir, "a-locked");
  mkdirSync(locked, { mode: 0 });
  const partial = await lab.ypi("secrets", "scan", locked, big);
  chmodSync(locked, 0o700);
  assert.match(partial.stderr, /a-locked: EACCES/u);
  assert.match(partial.stdout, /big\.log\tVault: Item 1 x1/u);
});
