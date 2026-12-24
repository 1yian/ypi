import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveMemoryHome } from "./config.ts";
import { AUTO_MEMORY_PROFILE, buildAutoMemoryPrompt, MEMORY_INDEX_NAME } from "./memory-prompts.ts";

export function isAutoMemoryProfile(profileName: string | undefined): boolean {
  return profileName === AUTO_MEMORY_PROFILE;
}

export function autoMemoryProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(resolveMemoryHome(env), "profiles", AUTO_MEMORY_PROFILE);
}

export function memoryDirPath(profileDir: string): string {
  return resolve(profileDir, "memory");
}

export function memoryIndexPath(profileDir: string): string {
  return resolve(profileDir, "memory", MEMORY_INDEX_NAME);
}

export function ensureMemoryDir(profileDir: string): string {
  const dir = memoryDirPath(profileDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readMemoryIndex(profileDir: string): string | undefined {
  const indexFile = memoryIndexPath(profileDir);
  if (!existsSync(indexFile)) return undefined;
  try {
    return readFileSync(indexFile, "utf8");
  } catch {
    return undefined;
  }
}

export function renderAutoMemoryForProfile(
  profileName: string | undefined,
  profileDir: string,
): string | undefined {
  if (!isAutoMemoryProfile(profileName)) return undefined;
  const dir = ensureMemoryDir(profileDir);
  const indexContent = readMemoryIndex(profileDir);
  return buildAutoMemoryPrompt(dir, indexContent);
}
