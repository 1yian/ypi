import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

const BIN = resolve(import.meta.dirname, "..", "src", "bin.ts");
const WRITTEN_AT = "2026-03-04T05:06:07.000Z";

function jsonl(records: readonly object[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function createChat(t: TestContext, texts: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ypi-recall-e2e-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const memoryHome = join(dir, "home");
  const chatDir = join(memoryHome, "profiles", "main");
  mkdirSync(join(chatDir, "main"), { recursive: true });
  mkdirSync(join(chatDir, "tree"), { recursive: true });
  const log = join(chatDir, "main", "2026-03-04.jsonl");
  writeFileSync(log, jsonl(texts.map((text, i) => ({ i, kind: "user", text, date: WRITTEN_AT }))));
  writeFileSync(
    join(chatDir, "tree", "2026-03-04.jsonl"),
    jsonl([
      ...texts.map((text, i) => ({ l: 0, i, text: `user: ${text.slice(0, 40)}` })),
      { l: 1, i: 0, text: "talk: the first two, folded" },
    ]),
  );
  writeFileSync(join(chatDir, "view.json"), JSON.stringify({ parts: [[1, 0]], merging: false }));
  writeFileSync(join(chatDir, "lock.sock"), "held by the open chat");
  const config = join(dir, "optchat.json");
  writeFileSync(config, JSON.stringify({ memoryHome }));
  const recall = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [BIN, "recall", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, OPTCHAT_HOME: memoryHome, ...env },
      timeout: 20_000,
    });
  return { memoryHome, chatDir, log, config, recall };
}

function fingerprint(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .toSorted()
    .map((name) => {
      const info = statSync(join(root, name));
      const content = info.isFile() ? readFileSync(join(root, name), "utf8") : "";
      return `${name} ${info.mtimeMs} ${content}`;
    });
}

void test("ypi recall reads an open chat and leaves every file as it was", (t) => {
  const long = "violet teapot ".repeat(4000);
  const chat = createChat(t, ["hello there", "hi", long]);
  appendFileSync(chat.log, '{"i":3,"kind":"talk","te');
  const before = fingerprint(chat.memoryHome);

  const view = chat.recall([]);
  assert.equal(view.status, 0, view.stderr);
  assert.equal(
    view.stdout,
    `<chat>\n0+2|talk: the first two, folded\n2+1|user: ${long.slice(0, 40)}\n</chat>\n`,
  );

  assert.equal(chat.recall(["zoom", "0", "2"]).stdout, "0+1|user: hello there\n1+1|user: hi\n");
  assert.equal(chat.recall(["zoom", "1"]).stdout, "1+1|user: hi\n");

  const first = chat.recall(["zoom", "2"]);
  assert.match(first.stdout, /characters 0-25000 of 56000; next page: offset 25000\]\n$/u);
  const next = chat.recall(["zoom", "2", "--offset", "25000", "--limit", "14"]);
  assert.match(next.stdout, /characters 25000-25014 of 56000/u);

  assert.equal(chat.recall(["date", "1"]).stdout, `${new Date(WRITTEN_AT).toString()}\n`);

  const missing = chat.recall(["zoom", "3"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No line 3\+1/u);
  assert.match(chat.recall(["--chat", "nobody"]).stderr, /No chat named nobody/u);
  assert.equal(chat.recall(["--chat", "../main"]).status, 2);
  assert.equal(chat.recall(["zoom", "one"]).status, 2);
  assert.equal(chat.recall(["forget"]).status, 2);
  assert.match(chat.recall(["--help"]).stdout, /ypi recall zoom <id> \[n\]/u);

  assert.deepEqual(fingerprint(chat.memoryHome), before);
});

void test("ypi recall prints a large view whole and finds a configured chat from a worker", (t) => {
  const chat = createChat(
    t,
    Array.from({ length: 3000 }, (_, i) => `message number ${i} about the violet teapot`),
  );

  const view = chat.recall(["view"], {
    OPTCHAT_HOME: "",
    YPI_OPTCHAT: "0",
    YPI_OPTCHAT_CONFIG: chat.config,
  });
  assert.equal(view.status, 0, view.stderr);
  assert.ok(view.stdout.length > 100_000);
  const cut = spawnSync("sh", ["-c", `"${process.execPath}" "${BIN}" recall | head -n 1`], {
    encoding: "utf8",
    env: { ...process.env, OPTCHAT_HOME: chat.memoryHome },
    timeout: 20_000,
  });
  assert.equal(cut.stdout, "<chat>\n");
  assert.equal(cut.stderr, "");
  assert.ok(
    view.stdout.endsWith("2999+1|user: message number 2999 about the violet tea\n</chat>\n"),
  );
});
