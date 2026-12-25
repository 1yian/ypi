import { randomUUID } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { text as readAll } from "node:stream/consumers";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { TASKS_BACKGROUND_FOREGROUND_EVENT } from "./async-bash-ui.ts";
import { OPTCHAT_COMPACTING_EVENT, parseCompactingEvent } from "./activity.ts";
import { MAIN_CHAT } from "./memory-prompts.ts";
import { chatPath, resolveMemoryHome } from "./config.ts";
import { IN_FORK_ENV } from "./fork.ts";

const INBOX_MESSAGE_TYPE = "ypi-inbox";
const NOTE_SUFFIX = ".md";
const FROM_USER = "Message from the user, sent through";

const NOTIFY_HELP = [
  "ypi notify - Leave a message for the main chat, which wakes to read it",
  "",
  "Usage:",
  '  ypi notify [--from <name>] "message"',
  "  some-command | ypi notify [--from <name>]",
  '  ypi notify --from-user <channel> "message"',
  "",
  "--from-user says the words are the user's own, sent through <channel>, where the reply belongs.",
  "If the main chat is closed, the message waits and arrives when it next opens.",
].join("\n");

function inboxDir(memoryHome: string): string {
  return resolve(chatPath(memoryHome, MAIN_CHAT), "inbox");
}

export async function runNotifyCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${NOTIFY_HELP}\n`);
    return 0;
  }
  if (env[IN_FORK_ENV] !== undefined) {
    process.stderr.write("A fork reports through its final answer, not ypi notify.\n");
    return 1;
  }
  const fromUser = argv[0] === "--from-user";
  const named = fromUser || argv[0] === "--from";
  const from = (named ? (argv[1] ?? "") : "background job").trim();
  const words = named ? argv.slice(2) : argv;
  const text = (words.length > 0 ? words.join(" ") : await readAll(process.stdin)).trim();
  if (text.length === 0 || from.length === 0) {
    process.stderr.write(`${NOTIFY_HELP}\n`);
    return 2;
  }
  const dir = inboxDir(resolveMemoryHome(env));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(dir, `${Date.now()}-${randomUUID().slice(0, 8)}${NOTE_SUFFIX}`);
  const heading = fromUser
    ? `${FROM_USER} ${from}. They only see a reply sent back through ${from}`
    : `Automated message from ${from}, not from the user`;
  writeFileSync(`${path}.tmp`, `${heading}:\n\n${text}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  process.stdout.write("Message left for the main chat.\n");
  return 0;
}

type InboxHost = Pick<ExtensionAPI, "events" | "on" | "sendMessage">;

const DeliverySchema = z.object({
  customType: z.literal(INBOX_MESSAGE_TYPE),
  details: z.object({ note: z.string() }),
});

function listNotes(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(NOTE_SUFFIX))
    .map((entry) => entry.name)
    .toSorted();
}

function readNote(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function createInbox(pi: InboxHost, memoryHome: string) {
  const dir = inboxDir(memoryHome);
  let watcher: FSWatcher | undefined;
  let compacting = false;

  const sent = new Set<string>();

  const deliver = (): void => {
    if (watcher === undefined || compacting) return;
    const notes = listNotes(dir).filter((note) => !sent.has(note));
    for (const note of notes) {
      const content = readNote(resolve(dir, note));
      if (content === undefined) continue;
      sent.add(note);
      const fromUser = content.startsWith(FROM_USER);
      if (fromUser) pi.events.emit(TASKS_BACKGROUND_FOREGROUND_EVENT, {});
      pi.sendMessage(
        { customType: INBOX_MESSAGE_TYPE, content, display: true, details: { note } },
        { triggerTurn: true, deliverAs: fromUser ? "steer" : "followUp" },
      );
    }
  };

  pi.on("message_end", (event) => {
    const delivery = DeliverySchema.safeParse(event.message);
    if (delivery.success) rmSync(resolve(dir, delivery.data.details.note), { force: true });
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.hasPendingMessages()) return;
    sent.clear();
    deliver();
  });

  pi.events.on(OPTCHAT_COMPACTING_EVENT, (data: unknown) => {
    const parsed = parseCompactingEvent(data);
    if (parsed === undefined) return;
    compacting = parsed.active;
    deliver();
  });

  const stop = (): void => {
    watcher?.close();
    watcher = undefined;
    sent.clear();
  };

  const start = (): void => {
    stop();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    watcher = watch(dir, deliver);
    watcher.on("error", stop);
    watcher.unref();
    deliver();
  };

  return { start, stop };
}
