import { type FSWatcher, mkdirSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { MAIN_CHAT } from "./memory-prompts.ts";
import {
  listSchedules,
  removeSchedule,
  scheduleDirectory,
  type ScheduleEntry,
} from "./schedule.ts";

export function watchSchedules(onChange: () => void) {
  let memoryHome: string | undefined;
  let watcher: FSWatcher | undefined;
  let entries: readonly ScheduleEntry[] = [];

  const refresh = (): void => {
    entries = memoryHome === undefined ? [] : listSchedules(memoryHome);
    onChange();
  };

  const close = (): void => {
    watcher?.close();
    watcher = undefined;
    memoryHome = undefined;
    entries = [];
  };

  const list = (): readonly ScheduleEntry[] => entries;

  return {
    list,
    open(chatDir: string): void {
      close();
      if (basename(chatDir) !== MAIN_CHAT) return;
      if (process.platform !== "darwin" && process.platform !== "linux") return;
      memoryHome = dirname(dirname(chatDir));
      const directory = scheduleDirectory();
      mkdirSync(directory, { recursive: true });
      watcher = watch(directory, refresh);
      watcher.unref();
      refresh();
    },
    remove: (name: string): void => {
      if (memoryHome === undefined) return;
      removeSchedule(name, memoryHome);
      refresh();
    },
    close,
  };
}
