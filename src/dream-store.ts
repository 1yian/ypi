import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { mainChatDir, ensureMemoryDir, memoryDirPath } from "./auto-memory.ts";

export const STALE_LOCK_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_DREAM_HOUR = 3;
export const DEFAULT_DREAM_MINUTE = 0;

const DreamStatusSchema = z.enum(["ok", "skipped", "failed", "aborted"]);

const DreamStateSchema = z.object({
  lastDreamDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/u)
    .optional(),
  lastDreamAt: z.string().optional(),
  lastMessageId: z.number().int().min(-1).optional(),
  lastMessageDate: z.string().optional(),
  lastAttemptAt: z.string().optional(),
  lastStatus: DreamStatusSchema.optional(),
  lastError: z.string().optional(),
  lastSummary: z.string().optional(),
  lastRunId: z.string().optional(),
  deferredFiles: z.array(z.string()).optional(),
  consecutiveFailures: z.number().int().min(0).default(0),
});

export type DreamState = z.infer<typeof DreamStateSchema>;

const DreamLockSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string(),
  runId: z.string().min(1),
});

export type DreamLockInfo = z.infer<typeof DreamLockSchema>;

export interface DreamLockHandle {
  readonly info: DreamLockInfo;
  readonly release: () => void;
}

interface FileSnapshot {
  readonly sha256: string;
  readonly content: Buffer;
}

export interface DreamStaging {
  readonly runId: string;
  readonly root: string;
  readonly memoryDir: string;
  readonly agentsMdPath: string;
  readonly baselineMemory: ReadonlyMap<string, FileSnapshot>;
  readonly baselineAgentsMd: FileSnapshot | undefined;
}

const DreamMergeSchema = z.object({
  added: z.array(z.string()),
  updated: z.array(z.string()),
  deleted: z.array(z.string()),
  merged: z.array(z.string()),
  deferred: z.array(z.string()),
  agentsMdStatus: z.enum(["unchanged", "updated", "merged", "deferred"]),
  agentsMdDiff: z.string().optional(),
});

export type DreamMergeResult = z.infer<typeof DreamMergeSchema>;

const DreamUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  cost: z.number(),
});

export type DreamUsage = z.infer<typeof DreamUsageSchema>;

const DreamRunSchema = z.object({
  runId: z.string().min(1),
  profile: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  status: DreamStatusSchema,
  model: z.string().optional(),
  turns: z.number().optional(),
  usage: DreamUsageSchema.optional(),
  reviewFromId: z.number().optional(),
  reviewToId: z.number().optional(),
  totalMessages: z.number().optional(),
  merge: DreamMergeSchema.optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
});

export type DreamRunRecord = z.infer<typeof DreamRunSchema>;

const ZOOM_PAGE_CHARS = 25_000;
const UNBUILT_SUMMARY = "(not summarized yet: zoom it)";
const AUTOMATED_USER_PREFIX =
  /^[\s\u200B-\u200F\u2060-\u2064\uFEFF]*(?:FIRSTMATE_OP\b|\[fleet\]|\[firstmate\] Operational notification)/u;

interface ReadOnlyOptChatEntry {
  readonly i: number;
  readonly kind: string;
  readonly text: string;
  readonly date: string;
}

interface ReadOnlyOptChatPart {
  readonly l: number;
  readonly i: number;
}

interface ReadOnlyOptChatMemory {
  readonly root: readonly ReadOnlyOptChatEntry[];
  readonly render: () => string;
  readonly zoom: (id: number, n: number, offset?: number, limit?: number) => string;
  readonly date: (id: number) => string;
}

export interface ReadOnlyOptChatSnapshot {
  readonly memory: ReadOnlyOptChatMemory;
  readonly messageCount: number;
  readonly lastMessageId: number;
  readonly viewText: string;
  readonly findFirstMessageSince: (cutoffMs: number) => number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function dreamDirPath(chatDir: string): string {
  return resolve(chatDir, "dream");
}

function dreamStatePath(chatDir: string): string {
  return resolve(dreamDirPath(chatDir), "state.json");
}

export function dreamLockPath(chatDir: string): string {
  return resolve(dreamDirPath(chatDir), "lock");
}

export function dreamRunsDirPath(chatDir: string): string {
  return resolve(dreamDirPath(chatDir), "runs");
}

function dreamStagingPath(chatDir: string, runId: string): string {
  return resolve(dreamDirPath(chatDir), "staging", runId);
}

function tempPathBeside(filePath: string): string {
  return `${filePath}.${process.pid}.${Date.now()}.tmp`;
}

function writeSyncedFile(filePath: string, content: string | Uint8Array, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = openSync(filePath, "w+", mode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function replaceFile(tempPath: string, filePath: string): void {
  renameSync(tempPath, filePath);
  if (process.platform === "win32") return;
  try {
    const dirFd = openSync(dirname(filePath), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    void 0;
  }
}

export function writePrivateFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  mode = 0o600,
): void {
  const tempPath = tempPathBeside(filePath);
  try {
    writeSyncedFile(tempPath, content, mode);
    replaceFile(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function formatLocalDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function dueDreamSlotDate(
  now: Date,
  hour: number = DEFAULT_DREAM_HOUR,
  minute: number = DEFAULT_DREAM_MINUTE,
): string {
  const passedToday =
    now.getHours() > hour || (now.getHours() === hour && now.getMinutes() >= minute);
  if (passedToday) return formatLocalDate(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return formatLocalDate(yesterday);
}

export function isDreamDue(
  state: DreamState,
  now: Date,
  hour: number = DEFAULT_DREAM_HOUR,
  minute: number = DEFAULT_DREAM_MINUTE,
): boolean {
  const dueSlot = dueDreamSlotDate(now, hour, minute);
  if (state.lastDreamDate === undefined) return true;
  return state.lastDreamDate < dueSlot;
}

export function msUntilNextDream(
  now: Date,
  hour: number = DEFAULT_DREAM_HOUR,
  minute: number = DEFAULT_DREAM_MINUTE,
): number {
  let next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0, 0);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

export function loadDreamState(chatDir: string): DreamState {
  const file = dreamStatePath(chatDir);
  if (!existsSync(file)) return { consecutiveFailures: 0 };
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return DreamStateSchema.parse(raw);
  } catch {
    return { consecutiveFailures: 0 };
  }
}

export function saveDreamState(chatDir: string, state: DreamState): void {
  const parsed = DreamStateSchema.parse(state);
  writePrivateFileAtomic(dreamStatePath(chatDir), `${JSON.stringify(parsed, null, 2)}\n`);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isRecord(error) && error["code"] === "EPERM") return true;
    return false;
  }
}

function parseLockFile(lockFile: string): DreamLockInfo | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(lockFile, "utf8"));
    const parsed = DreamLockSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isLockStale(info: DreamLockInfo | undefined, nowMs: number, staleMs: number): boolean {
  if (info === undefined) return true;
  const startedMs = Date.parse(info.startedAt);
  if (!Number.isFinite(startedMs) || nowMs - startedMs > staleMs) return true;
  return !isProcessAlive(info.pid);
}

export function readActiveDreamLock(
  chatDir: string,
  now: Date = new Date(),
  staleMs: number = STALE_LOCK_MS,
): DreamLockInfo | undefined {
  const file = dreamLockPath(chatDir);
  if (!existsSync(file)) return undefined;
  const info = parseLockFile(file);
  if (isLockStale(info, now.getTime(), staleMs)) return undefined;
  return info;
}

function tryLink(existingPath: string, newPath: string): boolean {
  try {
    linkSync(existingPath, newPath);
    return true;
  } catch (error) {
    if (isRecord(error) && error["code"] === "EEXIST") return false;
    throw error;
  }
}

function tryPublishLock(file: string, info: DreamLockInfo): boolean {
  const draft = `${file}.${info.runId}.tmp`;
  try {
    writeSyncedFile(draft, `${JSON.stringify(info)}\n`);
    return tryLink(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
}

export function cleanupDreamStaging(chatDir: string, runId: string): void {
  try {
    rmSync(dreamStagingPath(chatDir, runId), { recursive: true, force: true });
  } catch {
    void 0;
  }
}

function tryRemoveStaleLock(
  chatDir: string,
  runId: string,
  nowMs: number,
  staleMs: number,
): boolean {
  const file = dreamLockPath(chatDir);
  if (!isLockStale(parseLockFile(file), nowMs, staleMs)) return false;
  const displaced = `${file}.${runId}.stale`;
  try {
    renameSync(file, displaced);
  } catch {
    return false;
  }
  try {
    const info = parseLockFile(displaced);
    if (!isLockStale(info, nowMs, staleMs)) {
      tryLink(displaced, file);
      return false;
    }
    if (info !== undefined) cleanupDreamStaging(chatDir, info.runId);
    return true;
  } finally {
    rmSync(displaced, { force: true });
  }
}

export function ownsDreamLock(chatDir: string, runId: string): boolean {
  return parseLockFile(dreamLockPath(chatDir))?.runId === runId;
}

export function acquireDreamLock(
  chatDir: string,
  runId: string,
  now: Date = new Date(),
  staleMs: number = STALE_LOCK_MS,
): DreamLockHandle | undefined {
  const file = dreamLockPath(chatDir);
  const info: DreamLockInfo = {
    pid: process.pid,
    startedAt: now.toISOString(),
    runId,
  };

  if (!tryPublishLock(file, info)) {
    if (!tryRemoveStaleLock(chatDir, runId, now.getTime(), staleMs)) return undefined;
    if (!tryPublishLock(file, info)) return undefined;
  }

  return {
    info,
    release() {
      if (ownsDreamLock(chatDir, runId)) rmSync(file, { force: true });
    },
  };
}

function sha256Buffer(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function readSnapshot(filePath: string): FileSnapshot | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return undefined;
    const content = readFileSync(filePath);
    return { sha256: sha256Buffer(content), content };
  } catch {
    return undefined;
  }
}

function snapshotDirectory(rootDir: string): Map<string, FileSnapshot> {
  const files = new Map<string, FileSnapshot>();
  if (!existsSync(rootDir)) return files;

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const content = readFileSync(fullPath);
        const relPath = relative(rootDir, fullPath).replaceAll("\\", "/");
        files.set(relPath, { sha256: sha256Buffer(content), content });
      }
    }
  };

  walk(rootDir);
  return files;
}

function liveRulesPath(chatDir: string): string {
  const path = resolve(chatDir, "AGENTS.md");
  return existsSync(path) ? realpathSync(path) : path;
}

export function createDreamStaging(chatDir: string, runId: string): DreamStaging {
  const liveMemoryDir = ensureMemoryDir(chatDir);
  const root = dreamStagingPath(chatDir, runId);
  const memoryDir = resolve(root, "memory");
  const agentsMdPath = resolve(root, "AGENTS.md");
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });

  const baselineMemory = snapshotDirectory(liveMemoryDir);
  for (const [relPath, snap] of baselineMemory) {
    writePrivateFileAtomic(resolve(memoryDir, relPath), snap.content);
  }

  const baselineAgentsMd = readSnapshot(liveRulesPath(chatDir));
  if (baselineAgentsMd !== undefined) {
    writePrivateFileAtomic(agentsMdPath, baselineAgentsMd.content);
  }

  return {
    runId,
    root,
    memoryDir,
    agentsMdPath,
    baselineMemory,
    baselineAgentsMd,
  };
}

function tryThreeWayMerge(
  workDir: string,
  baseContent: Buffer,
  liveContent: Buffer,
  dreamContent: Buffer,
): Buffer | undefined {
  const tmpDir = resolve(workDir, `.merge-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const baseFile = resolve(tmpDir, "base");
  const liveFile = resolve(tmpDir, "live");
  const dreamFile = resolve(tmpDir, "dream");
  try {
    writeFileSync(baseFile, baseContent, { mode: 0o600 });
    writeFileSync(liveFile, liveContent, { mode: 0o600 });
    writeFileSync(dreamFile, dreamContent, { mode: 0o600 });
    const result = spawnSync("git", ["merge-file", "-p", liveFile, baseFile, dreamFile], {
      encoding: null,
      timeout: 10_000,
    });
    if (result.error !== undefined || result.status !== 0) return undefined;
    return Buffer.isBuffer(result.stdout) ? result.stdout : undefined;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function computeTextDiffSummary(
  workDir: string,
  before: Buffer | undefined,
  after: Buffer | undefined,
): string | undefined {
  if (before === undefined && after === undefined) return undefined;
  const tmpDir = resolve(workDir, `.diff-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const oldFile = resolve(tmpDir, "AGENTS.before.md");
  const newFile = resolve(tmpDir, "AGENTS.after.md");
  try {
    writeFileSync(oldFile, before ?? Buffer.alloc(0), { mode: 0o600 });
    writeFileSync(newFile, after ?? Buffer.alloc(0), { mode: 0o600 });
    const result = spawnSync("git", ["diff", "--no-index", "--unified=2", oldFile, newFile], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (typeof result.stdout === "string" && result.stdout.trim().length > 0) {
      return result.stdout.trim();
    }
    return undefined;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pruneEmptySubdirs(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = join(dir, entry.name);
    try {
      pruneEmptySubdirs(sub);
      rmdirSync(sub);
    } catch {
      continue;
    }
  }
}

type AppliedOutcome = "added" | "updated" | "deleted" | "merged";

interface MergeEntry {
  readonly name: string;
  readonly path: string;
  readonly renamedTo: { readonly name: string; readonly path: string } | undefined;
  readonly base: FileSnapshot | undefined;
  readonly dream: FileSnapshot | undefined;
  readonly live: FileSnapshot | undefined;
}

interface PlannedChange {
  readonly entry: MergeEntry;
  readonly outcome: AppliedOutcome;
  readonly after: FileSnapshot | undefined;
}

function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isRecord(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) {
      return false;
    }
    throw error;
  }
}

function stillHolds(path: string, expected: FileSnapshot | undefined): boolean {
  return expected === undefined ? !isPresent(path) : readSnapshot(path)?.sha256 === expected.sha256;
}

function isSameLiveFile(left: string, right: string): boolean {
  return (
    readSnapshot(left) !== undefined &&
    readSnapshot(right) !== undefined &&
    realpathSync.native(left) === realpathSync.native(right)
  );
}

function planChange(workDir: string, entry: MergeEntry): PlannedChange | "unchanged" | "deferred" {
  const { base, dream, live, renamedTo } = entry;
  if (dream?.sha256 === base?.sha256 || dream?.sha256 === live?.sha256) {
    return renamedTo === undefined ? "unchanged" : { entry, outcome: "updated", after: live };
  }
  if (live?.sha256 === base?.sha256) {
    if (dream === undefined) return { entry, outcome: "deleted", after: undefined };
    return { entry, outcome: base === undefined ? "added" : "updated", after: dream };
  }
  if (live === undefined || dream === undefined) return "deferred";
  const content = tryThreeWayMerge(
    workDir,
    base?.content ?? Buffer.alloc(0),
    live.content,
    dream.content,
  );
  if (content === undefined) return "deferred";
  return { entry, outcome: "merged", after: { sha256: sha256Buffer(content), content } };
}

function restoreOriginals(attempted: readonly PlannedChange[]): readonly string[] {
  const unrestored: string[] = [];
  for (const { entry, after } of attempted.toReversed()) {
    try {
      if (!stillHolds(entry.path, after)) continue;
      if (entry.live === undefined) rmSync(entry.path);
      else writePrivateFileAtomic(entry.path, entry.live.content);
      if (entry.renamedTo !== undefined) renameSync(entry.renamedTo.path, entry.path);
    } catch {
      unrestored.push(entry.name);
    }
  }
  return unrestored;
}

function commitChanges(planned: readonly PlannedChange[], hasConflicts: boolean) {
  const writes = planned.flatMap(({ entry, outcome, after }) =>
    after === undefined
      ? []
      : [{ change: { entry, outcome, after }, tempPath: tempPathBeside(entry.path) }],
  );
  const attempted: PlannedChange[] = [];
  const deferred: PlannedChange[] = [];
  try {
    for (const { change, tempPath } of writes) writeSyncedFile(tempPath, change.after.content);
    for (const { change, tempPath } of writes) {
      const { path, live, renamedTo } = change.entry;
      if (!stillHolds(path, live)) {
        deferred.push(change);
        continue;
      }
      attempted.push(change);
      replaceFile(tempPath, path);
      if (renamedTo !== undefined) renameSync(path, renamedTo.path);
    }
    const keepDeletions = hasConflicts || deferred.length > 0;
    for (const change of planned.filter(({ after }) => after === undefined)) {
      if (keepDeletions || !stillHolds(change.entry.path, change.entry.live)) {
        deferred.push(change);
        continue;
      }
      attempted.push(change);
      rmSync(change.entry.path);
    }
    return { applied: attempted, deferred };
  } catch (error) {
    const unrestored = restoreOriginals(attempted);
    if (unrestored.length === 0) throw error;
    throw new Error(`Dream merge failed and could not restore ${unrestored.join(", ")}.`, {
      cause: error,
    });
  } finally {
    for (const { tempPath } of writes) rmSync(tempPath, { force: true });
  }
}

function collectMemoryEntries(
  liveMemoryDir: string,
  baseline: ReadonlyMap<string, FileSnapshot>,
  staged: ReadonlyMap<string, FileSnapshot>,
): readonly MergeEntry[] {
  const place = (name: string) => ({
    name: `memory/${name}`,
    path: resolve(liveMemoryDir, name),
  });
  const removed = [...baseline.keys()].filter((name) => !staged.has(name));
  const renames = new Map<string, string>();
  for (const name of staged.keys()) {
    if (baseline.has(name)) continue;
    const former = removed.find((old) => isSameLiveFile(place(name).path, place(old).path));
    if (former !== undefined) renames.set(former, name);
  }
  const renamedNames = new Set(renames.values());
  return [...new Set([...baseline.keys(), ...staged.keys()])]
    .filter((name) => !renamedNames.has(name))
    .toSorted()
    .map((name) => {
      const newName = renames.get(name);
      return {
        name: place(name).name,
        path: place(name).path,
        renamedTo: newName === undefined ? undefined : place(newName),
        base: baseline.get(name),
        dream: staged.get(newName ?? name),
        live: readSnapshot(place(name).path),
      };
    });
}

export function applyDreamStaging(chatDir: string, staging: DreamStaging): DreamMergeResult {
  const liveMemoryDir = ensureMemoryDir(chatDir);
  const stagedMemory = new Map(
    [...snapshotDirectory(staging.memoryDir)].filter(
      ([path, { content }]) =>
        content.length > 0 || staging.baselineMemory.get(path)?.content.length === 0,
    ),
  );
  const stagedAgentsMd = readSnapshot(staging.agentsMdPath);
  if (!ownsDreamLock(chatDir, staging.runId)) {
    throw new Error("Dream lost its lock before merging; nothing was changed.");
  }
  if (
    !existsSync(staging.memoryDir) ||
    (staging.baselineAgentsMd !== undefined && stagedAgentsMd === undefined)
  ) {
    throw new Error("Dream staging files are missing; nothing was changed.");
  }

  const agentsPath = liveRulesPath(chatDir);
  const agentsEntry: MergeEntry = {
    name: "AGENTS.md",
    path: agentsPath,
    renamedTo: undefined,
    base: staging.baselineAgentsMd,
    dream: stagedAgentsMd,
    live: readSnapshot(agentsPath),
  };
  const planned: PlannedChange[] = [];
  const conflicts: string[] = [];
  for (const entry of [
    ...collectMemoryEntries(liveMemoryDir, staging.baselineMemory, stagedMemory),
    agentsEntry,
  ]) {
    const plan = planChange(staging.root, entry);
    if (plan === "deferred") conflicts.push(entry.name);
    else if (plan !== "unchanged") planned.push(plan);
  }
  const agentsAfter = planned.find(({ entry }) => entry === agentsEntry)?.after;
  const agentsMdDiff =
    agentsAfter === undefined
      ? undefined
      : computeTextDiffSummary(staging.root, agentsEntry.live?.content, agentsAfter.content);

  const committed = commitChanges(planned, conflicts.length > 0);
  pruneEmptySubdirs(liveMemoryDir);

  const deferred = [...conflicts, ...committed.deferred.map(({ entry }) => entry.name)];
  const named = (outcome: AppliedOutcome): string[] =>
    committed.applied
      .filter((change) => change.outcome === outcome && change.entry !== agentsEntry)
      .map(({ entry }) => entry.renamedTo?.name ?? entry.name);
  const agentsOutcome = committed.applied.find(({ entry }) => entry === agentsEntry)?.outcome;

  let agentsMdStatus: DreamMergeResult["agentsMdStatus"] = "unchanged";
  if (deferred.includes(agentsEntry.name)) agentsMdStatus = "deferred";
  else if (agentsOutcome === "merged") agentsMdStatus = "merged";
  else if (agentsOutcome !== undefined) agentsMdStatus = "updated";

  return {
    added: named("added"),
    updated: named("updated"),
    deleted: named("deleted"),
    merged: named("merged"),
    deferred,
    agentsMdStatus,
    agentsMdDiff: agentsOutcome === undefined ? undefined : agentsMdDiff,
  };
}

export function resolveActiveMemoryDir(chatDir: string): string {
  const pointerFile = join(chatDir, "active-memory.json");
  if (!existsSync(pointerFile)) return chatDir;
  const raw: unknown = JSON.parse(readFileSync(pointerFile, "utf8"));
  if (typeof raw !== "string" || (raw !== "." && !/^memories\/[a-f0-9-]{36}$/u.test(raw))) {
    throw new Error("Invalid active memory pointer.");
  }
  const memoryDir = join(chatDir, raw);
  if (!existsSync(join(memoryDir, "main"))) {
    throw new Error("Active memory generation is missing.");
  }
  return memoryDir;
}

function readJsonlRecords(dir: string): unknown[] {
  if (!existsSync(dir)) return [];
  const records: unknown[] = [];
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .toSorted();
  for (const name of names) {
    const file = join(dir, name);
    const lines = readFileSync(file, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
  }
  return records;
}

function entryLabel(entry: ReadOnlyOptChatEntry): string {
  return entry.kind === "user" && AUTOMATED_USER_PREFIX.test(entry.text)
    ? "notification"
    : entry.kind;
}

function flattenLine(text: string): string {
  return text.replaceAll(/[\r\n]+/gu, " ");
}

function treeNodeKey(level: number, index: number): string {
  return `${level}:${index}`;
}

function partStart(part: ReadOnlyOptChatPart): number {
  return part.i * 2 ** part.l;
}

function partEnd(part: ReadOnlyOptChatPart): number {
  return partStart(part) + 2 ** part.l;
}

function parseEntryRecord(item: unknown): ReadOnlyOptChatEntry | undefined {
  if (!isRecord(item)) return undefined;
  const i = item["i"];
  const kind = item["kind"];
  const text = item["text"];
  const date = item["date"];
  if (
    typeof i !== "number" ||
    !Number.isSafeInteger(i) ||
    i < 0 ||
    typeof kind !== "string" ||
    typeof text !== "string" ||
    typeof date !== "string"
  ) {
    return undefined;
  }
  return { i, kind, text, date };
}

function loadContiguousEntries(mainDir: string): ReadOnlyOptChatEntry[] {
  const byIndex = new Map<number, ReadOnlyOptChatEntry>();
  for (const item of readJsonlRecords(mainDir)) {
    const parsed = parseEntryRecord(item);
    if (parsed !== undefined) byIndex.set(parsed.i, parsed);
  }
  const contiguous: ReadOnlyOptChatEntry[] = [];
  for (let i = 0; byIndex.has(i); i += 1) {
    const entry = byIndex.get(i);
    if (entry !== undefined) contiguous.push(entry);
  }
  return contiguous;
}

function loadSummaryTree(treeDir: string, maxEntries: number): Map<string, string> {
  const tree = new Map<string, string>();
  for (const item of readJsonlRecords(treeDir)) {
    if (!isRecord(item)) continue;
    const l = item["l"];
    const i = item["i"];
    const text = item["text"];
    if (
      typeof l === "number" &&
      Number.isSafeInteger(l) &&
      l >= 0 &&
      typeof i === "number" &&
      Number.isSafeInteger(i) &&
      i >= 0 &&
      typeof text === "string" &&
      (i + 1) * 2 ** l <= maxEntries
    ) {
      tree.set(treeNodeKey(l, i), text);
    }
  }
  return tree;
}

function readOptionalFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function loadSavedViewParts(
  viewJson: string | undefined,
  totalEntries: number,
  tree: ReadonlyMap<string, string>,
): ReadOnlyOptChatPart[] {
  const fallback = (): ReadOnlyOptChatPart[] =>
    Array.from({ length: totalEntries }, (_, i) => ({ l: 0, i }));
  if (viewJson === undefined) return fallback();

  let parsed: unknown;
  try {
    parsed = JSON.parse(viewJson);
  } catch {
    return fallback();
  }
  const rawParts = isRecord(parsed) && Array.isArray(parsed["parts"]) ? parsed["parts"] : parsed;
  if (!Array.isArray(rawParts)) return fallback();

  const parts: ReadOnlyOptChatPart[] = [];
  let covered = 0;
  for (const item of rawParts) {
    if (!Array.isArray(item) || item.length < 2) return fallback();
    const l: unknown = item[0];
    const i: unknown = item[1];
    if (typeof l !== "number" || !Number.isSafeInteger(l) || l < 0) return fallback();
    if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0) return fallback();
    const part: ReadOnlyOptChatPart = { l, i };
    if (partStart(part) !== covered || partEnd(part) > totalEntries) return fallback();
    if (l > 0 && !tree.has(treeNodeKey(l, i))) return fallback();
    parts.push(part);
    covered = partEnd(part);
  }

  for (let i = covered; i < totalEntries; i += 1) {
    parts.push({ l: 0, i });
  }
  return parts;
}

function formatTreeRoots(totalEntries: number): string {
  const lines: string[] = [];
  for (let id = 0, n = 2 ** Math.floor(Math.log2(totalEntries || 1)); n >= 1; n /= 2) {
    if (id + n <= totalEntries) {
      lines.push(`${id}+${n}`);
      id += n;
    }
  }
  return lines.join(", ") || "none, the chat is empty";
}

function zoomSingleMessage(
  entry: ReadOnlyOptChatEntry,
  id: number,
  offset?: number,
  limit?: number,
): string {
  const kind = entryLabel(entry);
  const page = Math.min(limit ?? ZOOM_PAGE_CHARS, ZOOM_PAGE_CHARS);
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error("limit must be a positive integer.");
  }
  if (offset === undefined && entry.text.length <= page) {
    return `${id}+1|${kind}: ${entry.text}`;
  }
  if (
    offset !== undefined &&
    (!Number.isSafeInteger(offset) || offset < 0 || offset >= Math.max(1, entry.text.length))
  ) {
    throw new Error(
      `Message ${id} has ${entry.text.length} characters; offset must be 0 to ${Math.max(0, entry.text.length - 1)}.`,
    );
  }
  const startOffset = offset ?? 0;
  const from = /[\uDC00-\uDFFF]/u.test(entry.text[startOffset] ?? "")
    ? startOffset - 1
    : startOffset;
  let to = Math.min(entry.text.length, from + page);
  if (to < entry.text.length && /[\uD800-\uDBFF]/u.test(entry.text[to - 1] ?? "")) {
    to += to - 1 === from ? 1 : -1;
  }
  const nextPage = to < entry.text.length ? `; next page: offset ${to}` : "";
  return `${id}+1|${kind}: ${entry.text.slice(from, to)}\n[showing characters ${from}-${to} of ${entry.text.length}${nextPage}]`;
}

function createReadOnlyOptChatMemory(
  entries: readonly ReadOnlyOptChatEntry[],
  tree: ReadonlyMap<string, string>,
  viewParts: readonly ReadOnlyOptChatPart[],
): ReadOnlyOptChatMemory {
  const nodeText = (part: ReadOnlyOptChatPart): string =>
    tree.get(treeNodeKey(part.l, part.i)) ?? UNBUILT_SUMMARY;

  return {
    root: entries,
    render(): string {
      const body = viewParts
        .map((part) => `${partStart(part)}+${2 ** part.l}|${flattenLine(nodeText(part))}`)
        .join("\n");
      return `<chat>\n${body}\n</chat>`;
    },
    zoom(id: number, n: number, offset?: number, limit?: number): string {
      if (
        !Number.isSafeInteger(id) ||
        id < 0 ||
        !Number.isSafeInteger(n) ||
        n < 1 ||
        !Number.isInteger(Math.log2(n)) ||
        id % n !== 0 ||
        id + n > entries.length
      ) {
        throw new Error(
          `No line ${id}+${n}: n is a power of 2, id a multiple of n. The tree's roots: ${formatTreeRoots(entries.length)}.`,
        );
      }
      if (n === 1) {
        const entry = entries[id];
        if (entry === undefined) throw new Error(`No message ${id}.`);
        return zoomSingleMessage(entry, id, offset, limit);
      }
      if (offset !== undefined) {
        throw new Error("offset and limit page one message: use them with n = 1.");
      }
      const level = Math.log2(n) - 1;
      const baseIndex = (2 * id) / n;
      return [0, 1]
        .map((half) => {
          const part: ReadOnlyOptChatPart = { l: level, i: baseIndex + half };
          return `${partStart(part)}+${2 ** level}|${flattenLine(nodeText(part))}`;
        })
        .join("\n");
    },
    date(id: number): string {
      const entry = entries[id];
      if (entry === undefined) throw new Error(`No message ${id}.`);
      return new Date(entry.date).toString();
    },
  };
}

export function openReadOnlyOptChatMemory(chatDir: string): Promise<ReadOnlyOptChatSnapshot> {
  const memoryDir = resolveActiveMemoryDir(chatDir);
  const savedView = readOptionalFile(join(memoryDir, "view.json"));
  const entries = loadContiguousEntries(join(memoryDir, "main"));
  const tree = loadSummaryTree(join(memoryDir, "tree"), entries.length);
  const viewParts = loadSavedViewParts(savedView, entries.length, tree);
  const memory = createReadOnlyOptChatMemory(entries, tree, viewParts);
  const messageCount = entries.length;
  const lastMessageId = messageCount - 1;
  const viewText = memory.render();

  return Promise.resolve({
    memory,
    messageCount,
    lastMessageId,
    viewText,
    findFirstMessageSince(cutoffMs: number): number | undefined {
      for (const entry of entries) {
        const parsed = Date.parse(entry.date);
        if (Number.isFinite(parsed) && parsed >= cutoffMs) return entry.i;
      }
      return undefined;
    },
  });
}

export function writeDreamRun(chatDir: string, record: DreamRunRecord): string {
  const name = `${record.startedAt.replaceAll(":", "-")}-${record.runId}.json`;
  const path = resolve(dreamRunsDirPath(chatDir), name);
  writePrivateFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

export function readDreamRuns(chatDir: string): readonly DreamRunRecord[] {
  const runsDir = dreamRunsDirPath(chatDir);
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => name.endsWith(".json"))
    .toSorted()
    .toReversed()
    .flatMap((name) => {
      try {
        const raw: unknown = JSON.parse(readFileSync(resolve(runsDir, name), "utf8"));
        const parsed = DreamRunSchema.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });
}

export function formatDreamRun(record: DreamRunRecord): string {
  const lines: string[] = [
    `runId: ${record.runId}`,
    `chat: ${record.profile}`,
    `status: ${record.status}`,
    `startedAt: ${record.startedAt}`,
    `finishedAt: ${record.finishedAt}`,
    `durationMs: ${record.durationMs}`,
  ];
  if (record.model !== undefined) lines.push(`model: ${record.model}`);
  if (record.turns !== undefined) lines.push(`turns: ${record.turns}`);
  if (record.usage !== undefined) {
    const { input, output, cacheRead, cacheWrite, cost } = record.usage;
    lines.push(
      `tokens: input ${input}, cache read ${cacheRead}, cache write ${cacheWrite}, output ${output}`,
      `cost: $${cost.toFixed(3)}`,
    );
  }
  if (record.reviewFromId !== undefined && record.reviewToId !== undefined) {
    lines.push(
      `messagesReviewed: ${record.reviewFromId}..${record.reviewToId} (total: ${record.totalMessages ?? 0})`,
    );
  }
  if (record.merge !== undefined) {
    lines.push(
      `added: ${record.merge.added.join(", ") || "none"}`,
      `updated: ${record.merge.updated.join(", ") || "none"}`,
      `deleted: ${record.merge.deleted.join(", ") || "none"}`,
      `merged: ${record.merge.merged.join(", ") || "none"}`,
      `deferred: ${record.merge.deferred.join(", ") || "none"}`,
      `agentsMd: ${record.merge.agentsMdStatus}`,
    );
  }
  if (record.error !== undefined) {
    lines.push("", "error:", record.error);
  }
  if (record.summary !== undefined && record.summary.trim().length > 0) {
    lines.push("", "summary:", record.summary.trim());
  }
  if (record.merge?.agentsMdDiff !== undefined) {
    lines.push("", "agentsMdDiff:", record.merge.agentsMdDiff);
  }

  return lines.join("\n");
}

export function readDreamIndicator(): "running" | "failed" | undefined {
  const chatDir = mainChatDir();
  if (readActiveDreamLock(chatDir) !== undefined) return "running";
  return loadDreamState(chatDir).lastStatus === "failed" ? "failed" : undefined;
}

export function countMemoryFiles(chatDir: string): number {
  const dir = memoryDirPath(chatDir);
  if (!existsSync(dir)) return 0;
  return snapshotDirectory(dir).size;
}
