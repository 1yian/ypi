import { dirname, join } from "node:path";
import { z } from "zod";
import type { TaskSnapshot } from "./async-bash-manager.ts";
import type { DailyTime } from "./config.ts";
import { describeCommand, oneLine, shortDuration } from "./visuals.ts";

export const WATCH_DIGEST_CUSTOM_TYPE = "ypi-watch-digest";

const TITLE_MAX_CHARS = 60;
const WAIT_MAX_CHARS = 120;

const LostWatchSchema = z.object({ taskId: z.string(), startedAt: z.number() });
const LostWatchListSchema = z.array(LostWatchSchema);

export const WatchDigestDetailsSchema = z.object({
  day: z.string(),
  running: z.number(),
  lost: LostWatchListSchema,
});

type WatchDigestDetails = z.infer<typeof WatchDigestDetailsSchema>;

export interface DigestSlot {
  readonly day: string;
  readonly at: number;
}

export interface WatchDigest {
  readonly content: string;
  readonly details: WatchDigestDetails;
}

export function dueDigestSlot(
  now: Date,
  time: DailyTime,
  sentDay: string | undefined,
): DigestSlot | undefined {
  const at = new Date(now).setHours(time.hour, time.minute, 0, 0);
  const day = now.toLocaleDateString("sv-SE");
  return now.getTime() >= at && sentDay !== day ? { day, at } : undefined;
}

export function isWatch(task: TaskSnapshot): boolean {
  return task.mode === "background" && task.remindAfterSeconds === null;
}

function clip(text: string, max: number): string {
  const line = oneLine(text);
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

function entryLine(task: TaskSnapshot, now: number): string {
  const title = task.title === undefined ? "" : `${clip(task.title, TITLE_MAX_CHARS)} - `;
  const wait =
    task.waitsFor === undefined
      ? `runs: ${clip(describeCommand(task.command), WAIT_MAX_CHARS)}`
      : `waits for: ${clip(task.waitsFor, WAIT_MAX_CHARS)}`;
  return `- ${task.id} (${shortDuration(now - task.startedAt)} old) ${title}${wait}`;
}

export function composeWatchDigest(
  tasks: readonly TaskSnapshot[],
  slot: DigestSlot,
  now: number,
): WatchDigest | undefined {
  const watches = tasks.filter((task) => isWatch(task));
  const running = watches
    .filter((task) => task.status === "running" && task.remindedAt <= slot.at)
    .toSorted((a, b) => a.startedAt - b.startedAt);
  const lost = watches
    .filter((task) => task.status === "lost")
    .toSorted((a, b) => a.startedAt - b.startedAt);
  const [first] = [...running, ...lost];
  if (first === undefined) return undefined;

  const lines = [
    "<watch-digest>",
    "Automated daily check of this chat's background tasks with reminders off, not a message from the user.",
    'Review each one. Stop any that is stale or no longer relevant with the task tool (action "stop" and its id) and leave the rest running.',
    "Bring the user only the ones that need their decision. If none does, answer in one short line.",
  ];
  if (running.length > 0) {
    lines.push("Still running:", ...running.map((task) => entryLine(task, now)));
  }
  if (lost.length > 0) {
    lines.push(
      "Died without finishing (nothing left to stop; restart only what is still needed):",
      ...lost.map((task) => entryLine(task, now)),
    );
  }
  lines.push(
    `Each task's output: ${join(dirname(first.outputFile), "<id>.log")}`,
    "</watch-digest>",
  );

  return {
    content: lines.join("\n"),
    details: {
      day: slot.day,
      running: running.length,
      lost: lost.map((task) => ({ taskId: task.id, startedAt: task.startedAt })),
    },
  };
}
