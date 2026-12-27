import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chatPath, resolveMemoryHome } from "./config.ts";
import {
  MAIN_CHAT,
  buildAutoMemoryPrompt,
  buildMemoryIndexPrompt,
  MEMORY_INDEX_NAME,
} from "./memory-prompts.ts";

export function isMainChat(chatName: string | undefined): boolean {
  return chatName === MAIN_CHAT;
}

export function mainChatDir(env: NodeJS.ProcessEnv = process.env): string {
  return chatPath(resolveMemoryHome(env), MAIN_CHAT);
}

export function memoryDirPath(chatDir: string): string {
  return resolve(chatDir, "memory");
}

export function memoryIndexPath(chatDir: string): string {
  return resolve(chatDir, "memory", MEMORY_INDEX_NAME);
}

export function ensureMemoryDir(chatDir: string): string {
  const dir = memoryDirPath(chatDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readMemoryIndex(chatDir: string): string | undefined {
  const indexFile = memoryIndexPath(chatDir);
  if (!existsSync(indexFile)) return undefined;
  try {
    return readFileSync(indexFile, "utf8");
  } catch {
    return undefined;
  }
}

export function autoMemorySections(
  chatName: string | undefined,
  chatDir: string,
): Record<string, string> {
  if (!isMainChat(chatName)) return {};
  return {
    auto_memory: buildAutoMemoryPrompt(ensureMemoryDir(chatDir)),
    memory_index: buildMemoryIndexPrompt(readMemoryIndex(chatDir)),
  };
}
