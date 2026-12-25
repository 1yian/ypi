import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ChatNameSchema, chatPath, resolveMemoryHome } from "./config.ts";
import { openReadOnlyOptChatMemory, type ReadOnlyOptChatSnapshot } from "./dream-store.ts";
import { MAIN_CHAT } from "./memory-prompts.ts";

const RECALL_HELP = [
  "ypi recall - Read a chat's memory without opening or changing it",
  "",
  "Usage:",
  "  ypi recall [view]             Print the chat's summarized view",
  "  ypi recall zoom <id> [n]      Open line id+n into the two lines under it; n = 1 gives the message whole",
  "  ypi recall date <id>          Print the date and time of message id",
  "",
  "Options:",
  `  --chat <name>                 Which chat to read (default: ${MAIN_CHAT})`,
  "  --offset <n>, --limit <n>     Page through a long message",
  "",
  "Each view line is id+n|text: the n messages from id on, summarized.",
  "It works while the chat is open, and never takes its lock or writes to its memory.",
].join("\n");

const WholeNumber = z.string().regex(/^\d+$/u).transform(Number);

const RequestSchema = z.union([
  z.tuple([]),
  z.tuple([z.literal("view")]),
  z.tuple([z.literal("zoom"), WholeNumber]),
  z.tuple([z.literal("zoom"), WholeNumber, WholeNumber]),
  z.tuple([z.literal("date"), WholeNumber]),
]);

const OptionsSchema = z.object({
  chat: ChatNameSchema.default(MAIN_CHAT),
  offset: WholeNumber.optional(),
  limit: WholeNumber.optional(),
  help: z.boolean().default(false),
});

function parseRecallArgs(argv: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      chat: { type: "string" },
      offset: { type: "string" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const options = OptionsSchema.parse(values);
  return { options, request: options.help ? undefined : RequestSchema.parse(positionals) };
}

function answer(
  memory: ReadOnlyOptChatSnapshot["memory"],
  request: z.infer<typeof RequestSchema>,
  page: { readonly offset?: number | undefined; readonly limit?: number | undefined },
): string {
  if (request[0] === "zoom") {
    return memory.zoom(request[1], request[2] ?? 1, page.offset, page.limit);
  }
  return request[0] === "date" ? memory.date(request[1]) : memory.render();
}

function print(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((_resolve) => {
    stream.once("error", () => {
      _resolve();
    });
    stream.write(`${text}\n`, () => {
      _resolve();
    });
  });
}

export async function runRecallCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let parsed: ReturnType<typeof parseRecallArgs>;
  try {
    parsed = parseRecallArgs(argv);
  } catch {
    await print(process.stderr, RECALL_HELP);
    return 2;
  }
  const { options, request } = parsed;
  if (request === undefined) {
    await print(process.stdout, RECALL_HELP);
    return 0;
  }
  try {
    const chatDir = chatPath(resolveMemoryHome(env), options.chat);
    if (!existsSync(chatDir)) throw new Error(`No chat named ${options.chat}.`);
    const { memory } = await openReadOnlyOptChatMemory(chatDir);
    await print(process.stdout, answer(memory, request, options));
    return 0;
  } catch (error) {
    await print(process.stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
}
