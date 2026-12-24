import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

interface Memory {
  append: (kind: string, text: string) => unknown;
  settle: (signal: undefined, until: "tree") => Promise<void>;
  zoom: (id: number, n: number) => string;
  close: () => Promise<void>;
}

type Compressor = (...args: unknown[]) => Promise<string>;

interface OptChatModules {
  createCompressor: (...args: unknown[]) => Compressor;
  Memory: { open: (directory: string, compress: Compressor) => Promise<Memory> };
}

function hasExports(value: unknown): value is OptChatModules {
  return (
    typeof value === "object" && value !== null && "createCompressor" in value && "Memory" in value
  );
}

async function loadOptChat(): Promise<OptChatModules> {
  const jiti = createJiti(import.meta.url);
  const compactor = await jiti.import<object>("../vendor/optchat/src/compactor.ts");
  const memory = await jiti.import<object>("../vendor/optchat/src/memory.ts");
  const modules: unknown = { ...compactor, ...memory };
  assert.ok(hasExports(modules));
  return modules;
}

async function summarize(answers: readonly string[], message: string): Promise<string> {
  const { createCompressor, Memory } = await loadOptChat();
  const directory = mkdtempSync(join("/tmp", "ypi-summaries-"));
  const model = { provider: "test", id: "test", api: "openai-completions", reasoning: false };
  let asked = 0;
  const registry = {
    find: () => model,
    hasConfiguredAuth: () => false,
    streamSimple: () => {
      const text = answers[Math.min(asked, answers.length - 1)] ?? "";
      asked += 1;
      const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] };
      return {
        async *[Symbol.asyncIterator]() {
          yield await Promise.resolve({ type: "done" });
        },
        result: () => Promise.resolve(reply),
      };
    },
  };
  const memory = await Memory.open(
    directory,
    createCompressor(registry, () => ({ provider: "test", model: "test", thinking: "off" })),
  );
  try {
    memory.append("user", message);
    memory.append("talk", "ok");
    await memory.settle(undefined, "tree");
    return memory.zoom(0, 2);
  } finally {
    await memory.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const LONG = "The launch is on Friday and the venue is Pier 9. ".repeat(20);

void test("a model that gives up on shortening a line never has its excuse saved as the memory", async () => {
  const kept = await summarize(
    [
      `user: ${"launch Friday, venue Pier 9; ".repeat(40)}`,
      "I can't fit this into 512 bytes without leaving out items the user raised.",
      "<talk>",
      "<line>user: launch Friday at Pier 9</line>",
    ],
    LONG,
  );
  assert.match(kept, /^0\+1\|user: launch Friday at Pier 9$/mu);
});

void test("a model that only ever refuses leaves the start of the message readable", async () => {
  const kept = await summarize(["I can't do this one."], LONG);
  assert.doesNotMatch(kept, /I can't do this one/u);
  assert.match(kept, /The launch is on Friday/u);
});
