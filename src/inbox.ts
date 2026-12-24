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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { OPTCHAT_COMPACTING_EVENT, parseCompactingEvent } from "./activity.ts";
import { AUTO_MEMORY_PROFILE } from "./memory-prompts.ts";
import { resolveMemoryHome } from "./config.ts";

const INBOX_MESSAGE_TYPE = "ypi-inbox";
const NOTE_SUFFIX = ".md";

const NOTIFY_HELP = [
  "ypi notify - Leave a message for the main chat, which wakes to read it",
  "",
  "Usage:",
  '  ypi notify [--from <name>] "message"',
  "  some-command | ypi notify [--from <name>]",
  "",
  "If the main chat is closed, the message waits and arrives when it next opens.",
].join("\n");

function inboxDir(memoryHome: string): string {
  return resolve(memoryHome, "profiles", AUTO_MEMORY_PROFILE, "inbox");
}

export function runNotifyCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${NOTIFY_HELP}\n`);
    return 0;
  }
  const named = argv[0] === "--from";
  const from = named ? (argv[1] ?? "") : "background job";
  const words = named ? argv.slice(2) : argv;
  const text = (words.length > 0 ? words.join(" ") : readFileSync(0, "utf8")).trim();
  if (text.length === 0 || from.trim().length === 0) {
    process.stderr.write(`${NOTIFY_HELP}\n`);
    return 2;
  }
  const dir = inboxDir(resolveMemoryHome(env));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(dir, `${Date.now()}-${randomUUID().slice(0, 8)}${NOTE_SUFFIX}`);
  writeFileSync(
    `${path}.tmp`,
    `Automated message from ${from.trim()}, not from the user:\n\n${text}\n`,
    {
      mode: 0o600,
    },
  );
  renameSync(`${path}.tmp`, path);
  process.stdout.write("Message left for the main chat.\n");
  return 0;
}

type InboxHost = Pick<ExtensionAPI, "events" | "sendMessage">;

export function createInbox(pi: InboxHost, memoryHome: string) {
  const dir = inboxDir(memoryHome);
  let watcher: FSWatcher | undefined;
  let compacting = false;

  const deliver = (): void => {
    if (watcher === undefined || compacting || !existsSync(dir)) return;
    const notes = readdirSync(dir)
      .filter((name) => name.endsWith(NOTE_SUFFIX))
      .toSorted();
    for (const name of notes) {
      const path = resolve(dir, name);
      const content = readFileSync(path, "utf8");
      pi.sendMessage(
        { customType: INBOX_MESSAGE_TYPE, content, display: true },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      rmSync(path);
    }
  };

  pi.events.on(OPTCHAT_COMPACTING_EVENT, (data: unknown) => {
    const parsed = parseCompactingEvent(data);
    if (parsed === undefined) return;
    compacting = parsed.active;
    deliver();
  });

  const stop = (): void => {
    watcher?.close();
    watcher = undefined;
  };

  const start = (): void => {
    stop();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    watcher = watch(dir, deliver);
    watcher.unref();
    deliver();
  };

  return { start, stop };
}
