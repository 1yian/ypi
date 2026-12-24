import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  writePrivateFileAtomic,
  type DreamStaging,
  type ReadOnlyOptChatSnapshot,
} from "./dream-store.ts";

const OPTCHAT_ZOOM_PAGE_LIMIT = 25_000;

const tObject = Type.Object.bind(Type);
const tString = Type.String.bind(Type);
const tInteger = Type.Integer.bind(Type);
const tOptional = Type.Optional.bind(Type);

export const DREAM_TOOL_NAMES = [
  "read",
  "ls",
  "find",
  "grep",
  "write",
  "edit",
  "delete_file",
  "zoom",
  "date",
] as const;

function canonicalizeTargetPath(rawTarget: string): string {
  const resolved = resolve(rawTarget);
  const missingSegments: string[] = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(relative(parent, cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? resolve(realBase, ...missingSegments) : realBase;
}

function isInsideDir(dir: string, candidate: string): boolean {
  const rel = relative(dir, candidate);
  return rel.length > 0 && !rel.startsWith("..") && rel !== "..";
}

export function resolveAllowedDreamMutationPath(
  staging: DreamStaging,
  rawPath: string,
  options: { readonly allowAgentsMd: boolean },
): string | undefined {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  const normalizedInput = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  const candidate = resolve(staging.root, normalizedInput);
  const canonicalCandidate = canonicalizeTargetPath(candidate);
  const canonicalMemoryDir = canonicalizeTargetPath(staging.memoryDir);
  const canonicalAgentsMd = canonicalizeTargetPath(staging.agentsMdPath);

  if (options.allowAgentsMd && canonicalCandidate === canonicalAgentsMd) {
    return canonicalCandidate;
  }
  if (isInsideDir(canonicalMemoryDir, canonicalCandidate)) {
    return canonicalCandidate;
  }
  return undefined;
}

function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: {},
  };
}

const writeParamsSchema = tObject({
  path: tString({
    description: "Path inside the dream memory directory or AGENTS.md.",
  }),
  content: tString({
    description: "Complete UTF-8 file contents to write.",
  }),
});

const editParamsSchema = tObject({
  path: tString({
    description: "Path inside the dream memory directory or AGENTS.md.",
  }),
  oldText: tString({
    description: "Exact unique text to replace.",
  }),
  newText: tString({
    description: "Replacement text.",
  }),
});

const deleteParamsSchema = tObject({
  path: tString({
    description: "Path to an obsolete topic file strictly inside the dream memory directory.",
  }),
});

const zoomParamsSchema = tObject({
  id: tInteger({ minimum: 0 }),
  n: tOptional(tInteger({ minimum: 1 })),
  offset: tOptional(tInteger({ minimum: 0 })),
  limit: tOptional(tInteger({ minimum: 1, maximum: OPTCHAT_ZOOM_PAGE_LIMIT })),
});

const dateParamsSchema = tObject({
  id: tInteger({ minimum: 0 }),
});

export function createDreamScopedTools(staging: DreamStaging, snapshot: ReadOnlyOptChatSnapshot) {
  const writeTool = {
    name: "write",
    label: "Write memory",
    description: `Write or overwrite a file inside ${staging.memoryDir} or ${staging.agentsMdPath}. Refuses any path outside those locations.`,
    parameters: writeParamsSchema,
    execute(_toolCallId: string, params: { readonly path: string; readonly content: string }) {
      const target = resolveAllowedDreamMutationPath(staging, params.path, {
        allowAgentsMd: true,
      });
      if (target === undefined) {
        return Promise.reject(
          new Error(
            `Permission denied: dream write is restricted to ${staging.memoryDir} and ${staging.agentsMdPath}.`,
          ),
        );
      }
      if (existsSync(target) && lstatSync(target).isDirectory()) {
        return Promise.reject(new Error(`Cannot overwrite directory: ${target}`));
      }
      writePrivateFileAtomic(target, params.content);
      return Promise.resolve(
        textResult(`Wrote ${Buffer.byteLength(params.content, "utf8")} bytes to ${target}`),
      );
    },
  };

  const editTool = {
    name: "edit",
    label: "Edit memory",
    description: `Replace an exact unique substring inside ${staging.memoryDir} or ${staging.agentsMdPath}. Refuses any path outside those locations.`,
    parameters: editParamsSchema,
    execute(
      _toolCallId: string,
      params: { readonly path: string; readonly oldText: string; readonly newText: string },
    ) {
      const target = resolveAllowedDreamMutationPath(staging, params.path, {
        allowAgentsMd: true,
      });
      if (target === undefined) {
        return Promise.reject(
          new Error(
            `Permission denied: dream edit is restricted to ${staging.memoryDir} and ${staging.agentsMdPath}.`,
          ),
        );
      }
      if (!existsSync(target) || !lstatSync(target).isFile()) {
        return Promise.reject(new Error(`File does not exist: ${target}`));
      }
      const original = readFileSync(target, "utf8");
      const firstIndex = original.indexOf(params.oldText);
      if (firstIndex === -1) {
        return Promise.reject(new Error(`Could not find exact oldText in ${target}.`));
      }
      if (original.includes(params.oldText, firstIndex + 1)) {
        return Promise.reject(
          new Error(`oldText matches multiple locations in ${target}; provide more context.`),
        );
      }
      const updated = `${original.slice(0, firstIndex)}${params.newText}${original.slice(firstIndex + params.oldText.length)}`;
      writePrivateFileAtomic(target, updated);
      return Promise.resolve(textResult(`Updated ${target}`));
    },
  };

  const deleteTool = {
    name: "delete_file",
    label: "Delete memory file",
    description: `Delete an obsolete memory file strictly inside ${staging.memoryDir}. Cannot delete AGENTS.md or paths outside the memory directory.`,
    parameters: deleteParamsSchema,
    execute(_toolCallId: string, params: { readonly path: string }) {
      const target = resolveAllowedDreamMutationPath(staging, params.path, {
        allowAgentsMd: false,
      });
      if (target === undefined) {
        return Promise.reject(
          new Error(
            `Permission denied: delete_file is restricted to files inside ${staging.memoryDir}.`,
          ),
        );
      }
      if (!existsSync(target)) {
        return Promise.resolve(textResult(`File already absent: ${target}`));
      }
      if (!lstatSync(target).isFile()) {
        return Promise.reject(new Error(`Refusing to delete non-file path: ${target}`));
      }
      rmSync(target, { force: true });
      return Promise.resolve(textResult(`Deleted ${target}`));
    },
  };

  const zoomTool = {
    name: "zoom",
    label: "Zoom memory",
    description: `Open the line id+n of the OptChat view into the two lines of n/2 under it; n = 1 (the default) gives the message whole. Messages over ${OPTCHAT_ZOOM_PAGE_LIMIT.toLocaleString("en-US")} characters can be paged with offset and limit.`,
    parameters: zoomParamsSchema,
    execute(
      _toolCallId: string,
      params: {
        readonly id: number;
        readonly n?: number;
        readonly offset?: number;
        readonly limit?: number;
      },
    ) {
      return Promise.resolve(
        textResult(snapshot.memory.zoom(params.id, params.n ?? 1, params.offset, params.limit)),
      );
    },
  };

  const dateTool = {
    name: "date",
    label: "Memory date",
    description: "Return the date and time of OptChat message id.",
    parameters: dateParamsSchema,
    execute(_toolCallId: string, params: { readonly id: number }) {
      return Promise.resolve(textResult(snapshot.memory.date(params.id)));
    },
  };

  return { writeTool, editTool, deleteTool, zoomTool, dateTool };
}

export function registerDreamTools(
  pi: ExtensionAPI,
  staging: DreamStaging,
  snapshot: ReadOnlyOptChatSnapshot,
): void {
  const { writeTool, editTool, deleteTool, zoomTool, dateTool } = createDreamScopedTools(
    staging,
    snapshot,
  );
  pi.registerTool(createReadToolDefinition(staging.root));
  pi.registerTool(createLsToolDefinition(staging.root));
  pi.registerTool(createFindToolDefinition(staging.root));
  pi.registerTool(createGrepToolDefinition(staging.root));
  pi.registerTool(writeTool);
  pi.registerTool(editTool);
  pi.registerTool(deleteTool);
  pi.registerTool(zoomTool);
  pi.registerTool(dateTool);
}
