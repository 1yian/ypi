import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const LONG_CHAT_MESSAGES = 1000;
const RECENT_MESSAGES = 300;
const LONGEST_TAIL_BYTES = 8 * 1024 * 1024;
const OWNER_REPLY_MS = 1500;
const EARLIER_MESSAGES = "Earlier messages of this chat are in its memory.";

const AnswerSchema = z.object({ role: z.literal("main"), session: z.string(), date: z.string() });
const EntrySchema = z.object({
  type: z.string(),
  id: z.string(),
  parentId: z.string().nullable(),
  message: z.object({ role: z.string() }).optional(),
});

function parseLine<T>(schema: z.ZodType<T>, line: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

export function customSessionDir(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const override = env["PI_CODING_AGENT_SESSION_DIR"]?.trim();
  return override !== undefined && override.length > 0
    ? override
    : SettingsManager.create(cwd).getSessionDir();
}

function listFiles(root: string): readonly string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: "utf8" }).map((name) => join(root, name));
}

export function latestChatFile(chatDir: string, sessionRoots: readonly string[]) {
  const ledger = join(chatDir, "usage.jsonl");
  if (!existsSync(ledger)) return undefined;
  const lastAnswered = new Map<string, string>();
  for (const line of readFileSync(ledger, "utf8").split("\n")) {
    if (!line.includes('"role":"main"')) continue;
    const answer = parseLine(AnswerSchema, line);
    if (answer === undefined) continue;
    const known = lastAnswered.get(answer.session);
    if (known === undefined || known < answer.date) lastAnswered.set(answer.session, answer.date);
  }
  const files = sessionRoots.flatMap((root) => listFiles(root));
  return [...lastAnswered]
    .toSorted(([, a], [, b]) => b.localeCompare(a))
    .map(([session]) => files.find((file) => file.endsWith(`_${session}.jsonl`)))
    .find((file) => file !== undefined);
}

export function chatOwner(chatDir: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = createConnection(join(chatDir, "lock.sock"));
    let owner = "";
    socket.setTimeout(OWNER_REPLY_MS, () => {
      socket.destroy();
      resolve("a window that does not answer");
    });
    socket.on("data", (data) => {
      owner += data.toString();
    });
    socket.on("end", () => {
      resolve(owner);
    });
    socket.on("error", () => {
      resolve(undefined);
    });
  });
}

function readTail(file: string) {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, LONGEST_TAIL_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").split("\n");
    const whole = buffer.length === size;
    return { lines: whole ? lines : lines.slice(1), whole, size };
  } finally {
    closeSync(fd);
  }
}

interface RecentMessages {
  readonly leaf: string;
  readonly firstKept: string;
  readonly count: number;
}

function findRecentMessages(newestFirst: readonly string[]): RecentMessages | undefined {
  let leaf: string | undefined;
  let next: string | null | undefined;
  let firstKept: string | undefined;
  let keptWholeTurn = false;
  let count = 0;
  for (const line of newestFirst) {
    const entry = parseLine(EntrySchema, line);
    if (entry === undefined || (next !== undefined && entry.id !== next)) continue;
    if (entry.type === "compaction") return undefined;
    leaf ??= entry.id;
    next = entry.parentId;
    if (entry.type !== "message" && entry.type !== "custom_message") continue;
    count += 1;
    if (!keptWholeTurn) firstKept = entry.id;
    const startsTurn = entry.type === "custom_message" || entry.message?.role === "user";
    keptWholeTurn ||= startsTurn && count >= RECENT_MESSAGES;
    if (count >= LONG_CHAT_MESSAGES) break;
  }
  return leaf === undefined || firstKept === undefined ? undefined : { leaf, firstKept, count };
}

export function drawOnlyRecentMessages(file: string): void {
  const { lines, whole, size } = readTail(file);
  const recent = findRecentMessages(lines.toReversed());
  if (recent === undefined || (whole && recent.count < LONG_CHAT_MESSAGES)) return;
  const compaction = {
    type: "compaction",
    id: randomUUID(),
    parentId: recent.leaf,
    timestamp: new Date().toISOString(),
    summary: EARLIER_MESSAGES,
    firstKeptEntryId: recent.firstKept,
    tokensBefore: Math.round(size / 4),
    fromHook: true,
  };
  const separator = lines.at(-1) === "" ? "" : "\n";
  appendFileSync(file, `${separator}${JSON.stringify(compaction)}\n`);
}
