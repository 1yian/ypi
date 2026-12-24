import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { autoMemoryProfileDir, ensureMemoryDir, memoryDirPath } from "./auto-memory.ts";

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

const DreamRunSchema = z.object({
  runId: z.string().min(1),
  profile: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  status: DreamStatusSchema,
  model: z.string().optional(),
  turns: z.number().optional(),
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

export function dreamDirPath(profileDir: string): string {
  return resolve(profileDir, "dream");
}

function dreamStatePath(profileDir: string): string {
  return resolve(dreamDirPath(profileDir), "state.json");
}

export function dreamLockPath(profileDir: string): string {
  return resolve(dreamDirPath(profileDir), "lock");
}

export function dreamRunsDirPath(profileDir: string): string {
  return resolve(dreamDirPath(profileDir), "runs");
}

function dreamStagingBasePath(profileDir: string): string {
  return resolve(dreamDirPath(profileDir), "staging");
}

export function writePrivateFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  mode = 0o600,
): void {
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tempPath, "w+", mode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, filePath);
  if (process.platform === "win32") return;
  try {
    const dirFd = openSync(parent, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    void 0;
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

export function loadDreamState(profileDir: string): DreamState {
  const file = dreamStatePath(profileDir);
  if (!existsSync(file)) return { consecutiveFailures: 0 };
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return DreamStateSchema.parse(raw);
  } catch {
    return { consecutiveFailures: 0 };
  }
}

export function saveDreamState(profileDir: string, state: DreamState): void {
  const parsed = DreamStateSchema.parse(state);
  writePrivateFileAtomic(dreamStatePath(profileDir), `${JSON.stringify(parsed, null, 2)}\n`);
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
  profileDir: string,
  now: Date = new Date(),
  staleMs: number = STALE_LOCK_MS,
): DreamLockInfo | undefined {
  const file = dreamLockPath(profileDir);
  if (!existsSync(file)) return undefined;
  const info = parseLockFile(file);
  if (isLockStale(info, now.getTime(), staleMs)) return undefined;
  return info;
}

function tryCreateLockFile(file: string, info: DreamLockInfo): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(info)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (isRecord(error) && error["code"] === "EEXIST") return false;
    throw error;
  }
}

export function acquireDreamLock(
  profileDir: string,
  runId: string,
  now: Date = new Date(),
  staleMs: number = STALE_LOCK_MS,
): DreamLockHandle | undefined {
  const file = dreamLockPath(profileDir);
  const info: DreamLockInfo = {
    pid: process.pid,
    startedAt: now.toISOString(),
    runId,
  };

  if (!tryCreateLockFile(file, info)) {
    const existing = parseLockFile(file);
    if (!isLockStale(existing, now.getTime(), staleMs)) return undefined;
    try {
      unlinkSync(file);
    } catch {
      return undefined;
    }
    if (!tryCreateLockFile(file, info)) return undefined;
  }

  let released = false;
  return {
    info,
    release() {
      if (released) return;
      released = true;
      const current = parseLockFile(file);
      if (current?.runId !== runId) return;
      try {
        unlinkSync(file);
      } catch {
        void 0;
      }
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

export function createDreamStaging(profileDir: string, runId: string): DreamStaging {
  const liveMemoryDir = ensureMemoryDir(profileDir);
  const stagingBase = dreamStagingBasePath(profileDir);
  if (existsSync(stagingBase)) {
    rmSync(stagingBase, { recursive: true, force: true });
  }
  const root = resolve(stagingBase, runId);
  const memoryDir = resolve(root, "memory");
  const agentsMdPath = resolve(root, "AGENTS.md");
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });

  const baselineMemory = snapshotDirectory(liveMemoryDir);
  for (const [relPath, snap] of baselineMemory) {
    writePrivateFileAtomic(resolve(memoryDir, relPath), snap.content);
  }

  const liveAgentsPath = resolve(profileDir, "AGENTS.md");
  const baselineAgentsMd = readSnapshot(liveAgentsPath);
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

export function cleanupDreamStaging(staging: DreamStaging): void {
  try {
    rmSync(staging.root, { recursive: true, force: true });
  } catch {
    void 0;
  }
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

function pruneEmptySubdirs(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const sub = join(dir, entry.name);
        walk(sub);
        try {
          if (readdirSync(sub).length === 0) rmSync(sub, { recursive: true, force: true });
        } catch {
          continue;
        }
      }
    }
  };
  walk(rootDir);
}

type SingleFileMergeOutcome = "unchanged" | "added" | "updated" | "deleted" | "merged" | "deferred";

function reconcileSingleFile(
  workDir: string,
  targetPath: string,
  base: FileSnapshot | undefined,
  dream: FileSnapshot | undefined,
  live: FileSnapshot | undefined,
): { readonly outcome: SingleFileMergeOutcome; readonly finalContent: Buffer | undefined } {
  const baseHash = base?.sha256;
  const dreamHash = dream?.sha256;
  const liveHash = live?.sha256;

  if (dreamHash === baseHash) {
    return { outcome: "unchanged", finalContent: live?.content };
  }
  if (dreamHash === liveHash) {
    return { outcome: "unchanged", finalContent: live?.content };
  }

  if (liveHash === baseHash) {
    if (dream === undefined) {
      rmSync(targetPath, { force: true });
      return { outcome: "deleted", finalContent: undefined };
    }
    writePrivateFileAtomic(targetPath, dream.content);
    return {
      outcome: base === undefined ? "added" : "updated",
      finalContent: dream.content,
    };
  }

  if (live !== undefined && dream !== undefined) {
    const merged = tryThreeWayMerge(
      workDir,
      base?.content ?? Buffer.alloc(0),
      live.content,
      dream.content,
    );
    if (merged !== undefined) {
      writePrivateFileAtomic(targetPath, merged);
      return { outcome: "merged", finalContent: merged };
    }
  }

  return { outcome: "deferred", finalContent: live?.content };
}

export function applyDreamStaging(profileDir: string, staging: DreamStaging): DreamMergeResult {
  const liveMemoryDir = ensureMemoryDir(profileDir);
  const stagingMemory = snapshotDirectory(staging.memoryDir);
  const liveMemory = snapshotDirectory(liveMemoryDir);

  const allRelPaths = new Set<string>([
    ...staging.baselineMemory.keys(),
    ...stagingMemory.keys(),
    ...liveMemory.keys(),
  ]);

  const added: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const merged: string[] = [];
  const deferred: string[] = [];

  for (const relPath of [...allRelPaths].toSorted()) {
    const targetPath = resolve(liveMemoryDir, relPath);
    const { outcome } = reconcileSingleFile(
      staging.root,
      targetPath,
      staging.baselineMemory.get(relPath),
      stagingMemory.get(relPath),
      liveMemory.get(relPath),
    );
    if (outcome === "added") added.push(`memory/${relPath}`);
    else if (outcome === "updated") updated.push(`memory/${relPath}`);
    else if (outcome === "deleted") deleted.push(`memory/${relPath}`);
    else if (outcome === "merged") merged.push(`memory/${relPath}`);
    else if (outcome === "deferred") deferred.push(`memory/${relPath}`);
  }

  pruneEmptySubdirs(liveMemoryDir);

  const liveAgentsPath = resolve(profileDir, "AGENTS.md");
  const liveAgents = readSnapshot(liveAgentsPath);
  const dreamAgents = readSnapshot(staging.agentsMdPath);
  const agentsOutcome = reconcileSingleFile(
    staging.root,
    liveAgentsPath,
    staging.baselineAgentsMd,
    dreamAgents,
    liveAgents,
  );

  let agentsMdStatus: DreamMergeResult["agentsMdStatus"] = "unchanged";
  if (agentsOutcome.outcome === "added" || agentsOutcome.outcome === "updated") {
    agentsMdStatus = "updated";
  } else if (agentsOutcome.outcome === "merged") {
    agentsMdStatus = "merged";
  } else if (agentsOutcome.outcome === "deferred") {
    agentsMdStatus = "deferred";
    deferred.push("AGENTS.md");
  }

  const agentsMdDiff =
    agentsMdStatus === "updated" || agentsMdStatus === "merged"
      ? computeTextDiffSummary(staging.root, liveAgents?.content, agentsOutcome.finalContent)
      : undefined;

  return {
    added,
    updated,
    deleted,
    merged,
    deferred,
    agentsMdStatus,
    agentsMdDiff,
  };
}

function resolveActiveMemoryDir(profileDir: string): string {
  const pointerFile = join(profileDir, "active-memory.json");
  if (!existsSync(pointerFile)) return profileDir;
  const raw: unknown = JSON.parse(readFileSync(pointerFile, "utf8"));
  if (typeof raw !== "string") return profileDir;
  if (raw !== "." && !/^memories\/[a-f0-9-]{36}$/u.test(raw)) return profileDir;
  const candidate = join(profileDir, raw);
  return existsSync(join(candidate, "main")) ? candidate : profileDir;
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

export function openReadOnlyOptChatMemory(profileDir: string): Promise<ReadOnlyOptChatSnapshot> {
  const memoryDir = resolveActiveMemoryDir(profileDir);
  const entries = loadContiguousEntries(join(memoryDir, "main"));
  const tree = loadSummaryTree(join(memoryDir, "tree"), entries.length);
  const viewParts = loadSavedViewParts(
    readOptionalFile(join(memoryDir, "view.json")),
    entries.length,
    tree,
  );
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

export function writeDreamRun(profileDir: string, record: DreamRunRecord): string {
  const name = `${record.startedAt.replaceAll(":", "-")}-${record.runId}.json`;
  const path = resolve(dreamRunsDirPath(profileDir), name);
  writePrivateFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

export function readDreamRuns(profileDir: string): readonly DreamRunRecord[] {
  const runsDir = dreamRunsDirPath(profileDir);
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
    `profile: ${record.profile}`,
    `status: ${record.status}`,
    `startedAt: ${record.startedAt}`,
    `finishedAt: ${record.finishedAt}`,
    `durationMs: ${record.durationMs}`,
  ];
  if (record.model !== undefined) lines.push(`model: ${record.model}`);
  if (record.turns !== undefined) lines.push(`turns: ${record.turns}`);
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
  const profileDir = autoMemoryProfileDir();
  if (readActiveDreamLock(profileDir) !== undefined) return "running";
  return loadDreamState(profileDir).lastStatus === "failed" ? "failed" : undefined;
}

export function countMemoryFiles(profileDir: string): number {
  const dir = memoryDirPath(profileDir);
  if (!existsSync(dir)) return 0;
  return snapshotDirectory(dir).size;
}
