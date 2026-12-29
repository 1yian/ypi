import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { z } from "zod";

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const EARLY_GRACE_MS = 30_000;

interface Clock {
  readonly hour: number;
  readonly minute: number;
}

export type When =
  | (Clock & {
      readonly kind: "once";
      readonly year: number;
      readonly month: number;
      readonly day: number;
    })
  | (Clock & { readonly kind: "daily" })
  | (Clock & { readonly kind: "weekly"; readonly weekday: number })
  | { readonly kind: "interval"; readonly minutes: number };

export interface ScheduleEntry {
  readonly name: string;
  readonly when: When;
  readonly message: string;
  readonly run?: boolean | undefined;
  readonly created: number;
  readonly memoryHome: string;
}

const two = (value: number): string => String(value).padStart(2, "0");

const clockTime = ({ hour, minute }: Clock): string => `${two(hour)}:${two(minute)}`;

export function parseWhen(text: string): When | undefined {
  const minutes = Number(/^every (\d{1,4})m$/u.exec(text.trim().toLowerCase())?.[1] ?? 0);
  if (minutes > 0) return { kind: "interval", minutes };
  const match = /^(?:(\d{4})-(\d\d)-(\d\d) |([a-z]{3}) )?(\d{1,2}):(\d\d)$/u.exec(
    text.trim().toLowerCase(),
  );
  if (match === null) return undefined;
  const [, year, month, day, weekdayName, hourText, minuteText] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour > 23 || minute > 59) return undefined;
  if (year !== undefined) {
    const date = new Date(Number(year), Number(month) - 1, Number(day));
    if (date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day)) return undefined;
    return {
      kind: "once",
      year: Number(year),
      month: Number(month),
      day: Number(day),
      hour,
      minute,
    };
  }
  if (weekdayName === undefined) return { kind: "daily", hour, minute };
  const weekday = (WEEKDAYS as readonly string[]).indexOf(weekdayName);
  return weekday === -1 ? undefined : { kind: "weekly", weekday, hour, minute };
}

function formatWhen(when: When): string {
  if (when.kind === "interval") return `every ${when.minutes}m`;
  if (when.kind === "daily") return clockTime(when);
  if (when.kind === "weekly") return `${WEEKDAYS[when.weekday] ?? ""} ${clockTime(when)}`;
  return `${when.year}-${two(when.month)}-${two(when.day)} ${clockTime(when)}`;
}

export function describeRepeat(when: When): string {
  if (when.kind === "once") return "once";
  if (when.kind === "interval") return `every ${when.minutes} min`;
  if (when.kind === "daily") return `every day at ${clockTime(when)}`;
  const day = WEEKDAYS[when.weekday] ?? "";
  return `every ${day.charAt(0).toUpperCase()}${day.slice(1)} at ${clockTime(when)}`;
}

export function formatMoment(date: Date, now: Date = new Date()): string {
  const weekday = WEEKDAYS[date.getDay()] ?? "";
  const year = date.getFullYear() === now.getFullYear() ? "" : ` ${date.getFullYear()}`;
  const time = clockTime({ hour: date.getHours(), minute: date.getMinutes() });
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${MONTHS[date.getMonth()] ?? ""} ${date.getDate()}${year} ${time}`;
}

function occurrenceNear(
  when: Extract<When, { kind: "daily" | "weekly" }>,
  from: Date,
  step: 1 | -1,
): Date {
  for (let offset = 0; ; offset += step) {
    const date = new Date(
      from.getFullYear(),
      from.getMonth(),
      from.getDate() + offset,
      when.hour,
      when.minute,
    );
    const onDay = when.kind === "daily" || date.getDay() === when.weekday;
    const onSide = step === 1 ? date > from : date <= from;
    if (onDay && onSide) return date;
  }
}

const onceAt = (when: Extract<When, { kind: "once" }>): Date =>
  new Date(when.year, when.month - 1, when.day, when.hour, when.minute);

export function nextFire(when: When, now: Date = new Date()): Date {
  if (when.kind === "interval") return new Date(now.getTime() + when.minutes * 60_000);
  return when.kind === "once" ? onceAt(when) : occurrenceNear(when, now, 1);
}

export function isDue(entry: ScheduleEntry, firedAt: number | undefined, now: Date): boolean {
  const horizon = new Date(now.getTime() + EARLY_GRACE_MS);
  if (entry.when.kind === "once") return onceAt(entry.when) <= horizon;
  if (entry.when.kind === "interval") {
    return horizon.getTime() >= (firedAt ?? entry.created) + entry.when.minutes * 60_000;
  }
  return occurrenceNear(entry.when, horizon, -1).getTime() > (firedAt ?? entry.created);
}

const EntrySchema = z.object({
  name: z.string(),
  when: z.string(),
  message: z.string(),
  run: z.boolean().optional(),
  created: z.number(),
  memoryHome: z.string(),
});

export const ScheduleNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/u, "use lowercase letters, digits, and hyphens");

function parseStored(text: string): ScheduleEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = EntrySchema.safeParse(value).data;
  const when = parsed === undefined ? undefined : parseWhen(parsed.when);
  return parsed === undefined || when === undefined ? undefined : { ...parsed, when };
}

const serialize = (entry: ScheduleEntry): string =>
  JSON.stringify({ ...entry, when: formatWhen(entry.when) });

interface Job {
  readonly command: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly log: string;
}

interface Scheduler {
  readonly directory: (env: NodeJS.ProcessEnv) => string;
  readonly entryFile: RegExp;
  readonly fileName: (name: string) => string;
  readonly stored: (content: string) => string | undefined;
  readonly install: (entry: ScheduleEntry, job: Job, env: NodeJS.ProcessEnv) => void;
  readonly uninstall: (name: string, env: NodeJS.ProcessEnv) => void;
}

function control(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, args, { encoding: "utf8", env });
  if (result.status === 0) return "";
  return `${command} ${args.join(" ")}: ${result.error?.message ?? result.stderr.trim()}`;
}

function retried(attempt: () => string): string {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let failure = attempt();
  for (let tries = 1; tries < 50 && failure.length > 0; tries += 1) {
    Atomics.wait(pause, 0, 0, 100);
    failure = attempt();
  }
  return failure;
}

const homeOf = (env: NodeJS.ProcessEnv): string => env["HOME"] ?? homedir();

const xml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const unxml = (text: string): string =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const launchLabel = (name: string): string => `com.ypi.schedule.${name}`;

const launchDomain = (): string => `gui/${String(process.getuid?.() ?? 0)}`;

function launchTiming(when: When): string {
  if (when.kind === "interval") {
    return `<key>StartInterval</key><integer>${when.minutes * 60}</integer>`;
  }
  const fields: (readonly [string, number])[] = [];
  if (when.kind === "once") fields.push(["Month", when.month], ["Day", when.day]);
  if (when.kind === "weekly") fields.push(["Weekday", when.weekday]);
  fields.push(["Hour", when.hour], ["Minute", when.minute]);
  const calendar = fields.map(([key, value]) => `<key>${key}</key><integer>${value}</integer>`);
  return `<key>StartCalendarInterval</key><dict>${calendar.join("")}</dict>`;
}

const launchd: Scheduler = {
  directory: (env) => join(homeOf(env), "Library", "LaunchAgents"),
  entryFile: /^com\.ypi\.schedule\.([a-z0-9-]+)\.plist$/u,
  fileName: (name) => `${launchLabel(name)}.plist`,
  stored: (content) => {
    const match = /<key>YpiEntry<\/key>\s*<string>([\s\S]*?)<\/string>/u.exec(content);
    return match?.[1] === undefined ? undefined : unxml(match[1]);
  },
  install: (entry, job, env) => {
    const path = join(launchd.directory(env), launchd.fileName(entry.name));
    const strings = job.command.map((part) => `<string>${xml(part)}</string>`).join("");
    const variables = Object.entries(job.environment)
      .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
      .join("");
    writeFileSync(
      path,
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        `<key>Label</key><string>${launchLabel(entry.name)}</string>`,
        `<key>ProgramArguments</key><array>${strings}</array>`,
        launchTiming(entry.when),
        "<key>RunAtLoad</key><true/>",
        `<key>EnvironmentVariables</key><dict>${variables}</dict>`,
        `<key>StandardOutPath</key><string>${xml(job.log)}</string>`,
        `<key>StandardErrorPath</key><string>${xml(job.log)}</string>`,
        `<key>YpiEntry</key><string>${xml(serialize(entry))}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    );
    const failure = retried(() => control("launchctl", ["bootstrap", launchDomain(), path], env));
    if (failure.length === 0) return;
    rmSync(path, { force: true });
    throw new Error(failure);
  },
  uninstall: (name, env) => {
    rmSync(join(launchd.directory(env), launchd.fileName(name)), { force: true });
    control("launchctl", ["bootout", `${launchDomain()}/${launchLabel(name)}`], env);
  },
};

const unit = (name: string, kind: "service" | "timer"): string => `ypi-schedule-${name}.${kind}`;

const quoted = (text: string): string =>
  `"${text
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll("%", "%%")}"`;

function timerTiming(when: When): string {
  if (when.kind === "interval") return `OnUnitActiveSec=${when.minutes}min`;
  if (when.kind === "once") return `OnCalendar=${formatWhen(when)}:00`;
  const day = when.kind === "weekly" ? `${WEEKDAYS[when.weekday] ?? ""} ` : "";
  return `OnCalendar=${day}*-*-* ${clockTime(when)}:00`;
}

const systemd: Scheduler = {
  directory: (env) =>
    join(env["XDG_CONFIG_HOME"] ?? join(homeOf(env), ".config"), "systemd", "user"),
  entryFile: /^ypi-schedule-([a-z0-9-]+)\.timer$/u,
  fileName: (name) => unit(name, "timer"),
  stored: (content) => /^X-YpiEntry=(.*)$/mu.exec(content)?.[1],
  install: (entry, job, env) => {
    const directory = systemd.directory(env);
    const command = job.command.map((part) => quoted(part.replaceAll("$", "$$$$"))).join(" ");
    writeFileSync(
      join(directory, unit(entry.name, "service")),
      [
        "[Unit]",
        `Description=ypi schedule ${entry.name}`,
        "[Service]",
        "Type=oneshot",
        ...Object.entries(job.environment).map(
          ([key, value]) => `Environment=${quoted(`${key}=${value}`)}`,
        ),
        `ExecStart=${command}`,
        `StandardOutput=append:${job.log}`,
        `StandardError=append:${job.log}`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(directory, unit(entry.name, "timer")),
      [
        "[Unit]",
        `Description=ypi schedule ${entry.name}`,
        `X-YpiEntry=${serialize(entry)}`,
        "[Timer]",
        timerTiming(entry.when),
        "OnStartupSec=5s",
        "AccuracySec=1s",
        "[Install]",
        "WantedBy=timers.target",
        "",
      ].join("\n"),
    );
    const failure =
      control("systemctl", ["--user", "daemon-reload"], env) ||
      control("systemctl", ["--user", "enable", "--now", unit(entry.name, "timer")], env);
    if (failure.length === 0) return;
    systemd.uninstall(entry.name, env);
    throw new Error(failure);
  },
  uninstall: (name, env) => {
    control("systemctl", ["--user", "disable", "--now", unit(name, "timer")], env);
    const directory = systemd.directory(env);
    rmSync(join(directory, unit(name, "timer")), { force: true });
    rmSync(join(directory, unit(name, "service")), { force: true });
    control("systemctl", ["--user", "daemon-reload"], env);
  },
};

function scheduler(): Scheduler {
  if (process.platform === "darwin") return launchd;
  if (process.platform === "linux") return systemd;
  throw new Error("ypi schedule needs launchd (macOS) or systemd (Linux).");
}

export function scheduleDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return scheduler().directory(env);
}

export function readSchedule(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): ScheduleEntry | undefined {
  const backend = scheduler();
  let content: string;
  try {
    content = readFileSync(join(backend.directory(env), backend.fileName(name)), "utf8");
  } catch {
    return undefined;
  }
  const stored = backend.stored(content);
  return stored === undefined ? undefined : parseStored(stored);
}

export function listSchedules(
  memoryHome: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly ScheduleEntry[] {
  const backend = scheduler();
  let files: readonly string[];
  try {
    files = readdirSync(backend.directory(env));
  } catch {
    return [];
  }
  const now = new Date();
  return files
    .flatMap((file) => {
      const name = backend.entryFile.exec(file)?.[1];
      const entry = name === undefined ? undefined : readSchedule(name, env);
      return entry?.memoryHome === memoryHome ? [entry] : [];
    })
    .toSorted(
      (a, b) =>
        nextFire(a.when, now).getTime() - nextFire(b.when, now).getTime() ||
        a.name.localeCompare(b.name),
    );
}

const firedPath = (entry: Pick<ScheduleEntry, "memoryHome" | "name">): string =>
  join(entry.memoryHome, "schedule", `${entry.name}.fired`);

export function lastFired(entry: ScheduleEntry): number | undefined {
  try {
    return Number(readFileSync(firedPath(entry), "utf8"));
  } catch {
    return undefined;
  }
}

export function recordFired(entry: ScheduleEntry, at: Date): void {
  mkdirSync(dirname(firedPath(entry)), { recursive: true, mode: 0o700 });
  writeFileSync(firedPath(entry), String(at.getTime()));
}

const saidPath = (entry: Pick<ScheduleEntry, "memoryHome" | "name">): string =>
  join(entry.memoryHome, "schedule", `${entry.name}.said`);

export function isNews(entry: ScheduleEntry, said: string): boolean {
  if (said.length === 0) {
    rmSync(saidPath(entry), { force: true });
    return false;
  }
  try {
    return readFileSync(saidPath(entry), "utf8") !== said;
  } catch {
    return true;
  }
}

export function recordSaid(entry: ScheduleEntry, said: string): void {
  writeFileSync(saidPath(entry), said);
}

export function removeSchedule(
  name: string,
  memoryHome: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (readSchedule(name, env)?.memoryHome !== memoryHome) {
    throw new Error(`No scheduled entry named ${name}.`);
  }
  rmSync(firedPath({ memoryHome, name }), { force: true });
  rmSync(saidPath({ memoryHome, name }), { force: true });
  scheduler().uninstall(name, env);
}

export function addSchedule(
  entry: ScheduleEntry,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const backend = scheduler();
  const existing = readSchedule(entry.name, env);
  if (existing !== undefined && existing.memoryHome !== entry.memoryHome) {
    throw new Error(`${entry.name} already belongs to the chat memory in ${existing.memoryHome}.`);
  }
  if (existing !== undefined) removeSchedule(entry.name, entry.memoryHome, env);
  const log = join(entry.memoryHome, "schedule", "fire.log");
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  mkdirSync(backend.directory(env), { recursive: true });
  const path = [env["PATH"] ?? "/usr/bin:/bin", dirname(process.execPath)].join(delimiter);
  backend.install(
    entry,
    {
      command: [
        "/usr/bin/env",
        "node",
        resolve(import.meta.dirname, "bin.ts"),
        "schedule",
        "fire",
        entry.name,
      ],
      environment: {
        PATH: path,
        HOME: homeOf(env),
        ...(env["XDG_CONFIG_HOME"] === undefined
          ? {}
          : { XDG_CONFIG_HOME: env["XDG_CONFIG_HOME"] }),
      },
      log,
    },
    env,
  );
  if (backend !== systemd) return undefined;
  const linger = spawnSync(
    "loginctl",
    ["show-user", userInfo().username, "--property=Linger", "--value"],
    {
      encoding: "utf8",
      env,
    },
  );
  return linger.stdout?.trim() === "no"
    ? "Timers only run while you are logged in. Run `loginctl enable-linger` to keep them running."
    : undefined;
}
