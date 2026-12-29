import { spawnSync } from "node:child_process";
import { text as readAll } from "node:stream/consumers";
import { resolveMemoryHome } from "./config.ts";
import { runNotifyCli } from "./inbox.ts";
import {
  addSchedule,
  describeRepeat,
  formatMoment,
  isDue,
  isNews,
  lastFired,
  listSchedules,
  nextFire,
  parseWhen,
  readSchedule,
  recordFired,
  recordSaid,
  removeSchedule,
  ScheduleNameSchema,
  type ScheduleEntry,
} from "./schedule.ts";
import { oneLine } from "./visuals.ts";

const SCHEDULE_HELP = [
  "ypi schedule - Wake the main chat with a message later, once or repeatedly",
  "",
  "Usage:",
  '  ypi schedule add <name> --at "2030-01-31 09:00" "what to do"   Once',
  '  ypi schedule add <name> --at 09:00 "what to do"                Every day',
  '  ypi schedule add <name> --at "mon 09:00" "what to do"          Every week',
  '  ypi schedule add <name> --at "every 5m" --run "command"        Every 5 minutes',
  "  ypi schedule list",
  "  ypi schedule remove <name>",
  "",
  "--run works with any time. It runs a shell command instead of waking the chat, and wakes it",
  "only when the command prints something new or fails.",
  "",
  "Times are local. The message can also come on stdin. Adding a name again replaces it.",
  "Each entry is its own launchd job (macOS) or systemd user timer (Linux), so it survives",
  "restarts and reboots. A time missed while the computer was off fires when it is back.",
].join("\n");

function fail(message: string): number {
  process.stderr.write(`ypi schedule: ${message}\n`);
  return 2;
}

async function add(args: readonly string[]): Promise<number> {
  const [rawName, flag, at, ...rest] = args;
  const run = rest[0] === "--run";
  const words = run ? rest.slice(1) : rest;
  const name = ScheduleNameSchema.safeParse(rawName);
  if (!name.success) return fail(`bad name: ${name.error.issues[0]?.message ?? "invalid"}`);
  const when = flag === "--at" ? parseWhen(at ?? "") : undefined;
  if (when === undefined)
    return fail('needs --at "YYYY-MM-DD HH:MM", "HH:MM", "mon HH:MM", or "every 5m"');
  const message = (words.length > 0 ? words.join(" ") : await readAll(process.stdin)).trim();
  if (message.length === 0) return fail(run ? "needs a command" : "needs a message");
  const entry: ScheduleEntry = {
    name: name.data,
    when,
    message,
    ...(run ? { run } : {}),
    created: Date.now(),
    memoryHome: resolveMemoryHome(),
  };
  const warning = addSchedule(entry);
  process.stdout.write(
    `Scheduled ${entry.name}: ${describeRepeat(when)}, next ${formatMoment(nextFire(when))}.\n`,
  );
  if (warning !== undefined) process.stdout.write(`${warning}\n`);
  return 0;
}

function list(): number {
  const entries = listSchedules(resolveMemoryHome());
  if (entries.length === 0) {
    process.stdout.write("Nothing is scheduled.\n");
    return 0;
  }
  const width = Math.max(...entries.map((entry) => entry.name.length));
  for (const entry of entries) {
    const repeat = entry.when.kind === "once" ? "" : `(${describeRepeat(entry.when)}) `;
    process.stdout.write(
      `${entry.name.padEnd(width)}  ${formatMoment(nextFire(entry.when))}  ${repeat}${oneLine(entry.message)}\n`,
    );
  }
  return 0;
}

function runCommand(command: string): string {
  const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
  if (result.status === 0) return result.stdout.trim();
  const reason = result.error?.message ?? `exit ${String(result.status ?? result.signal)}`;
  return `${result.stdout}\nFailed with ${reason}. ${result.stderr.trim().slice(-600)}`.trim();
}

async function fire(name: string): Promise<number> {
  const entry = readSchedule(name);
  const now = new Date();
  if (entry === undefined || !isDue(entry, lastFired(entry), now)) return 0;
  const once = entry.when.kind === "once";
  const settle = (): void => {
    if (once) removeSchedule(entry.name, entry.memoryHome);
    else recordFired(entry, now);
  };
  const said = entry.run === true ? runCommand(entry.message) : entry.message;
  if (entry.run === true && !isNews(entry, said)) {
    settle();
    return 0;
  }
  const heading = once
    ? `Scheduled entry ${entry.name}, set for ${formatMoment(nextFire(entry.when), now)}. It is now removed; add it again with ypi schedule add if it is not settled.`
    : `Scheduled entry ${entry.name}, ${describeRepeat(entry.when)}.`;
  const code = await runNotifyCli(["--from", "your schedule", `${heading}\n\n${said}`], {
    ...process.env,
    OPTCHAT_HOME: entry.memoryHome,
  });
  if (code !== 0) return code;
  if (entry.run === true) recordSaid(entry, said);
  settle();
  return 0;
}

export async function runScheduleCli(argv: readonly string[]): Promise<number> {
  const [verb, ...args] = argv;
  if (verb === undefined || verb === "--help" || verb === "-h" || args.includes("--help")) {
    process.stdout.write(`${SCHEDULE_HELP}\n`);
    return verb === undefined ? 2 : 0;
  }
  try {
    if (verb === "add") return await add(args);
    if (verb === "list") return list();
    if (verb === "fire") return await fire(args[0] ?? "");
    if (verb === "remove") {
      removeSchedule(args[0] ?? "", resolveMemoryHome());
      process.stdout.write(`Removed ${args[0] ?? ""}.\n`);
      return 0;
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  return fail(`unknown command ${verb}\n${SCHEDULE_HELP}`);
}
