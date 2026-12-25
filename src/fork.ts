import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import {
  openReadOnlyOptChatMemory,
  writePrivateFileAtomic,
  type ReadOnlyOptChatSnapshot,
} from "./dream-store.ts";

export const FORK_ENV = "YPI_FORK";
export const IN_FORK_ENV = "YPI_IN_FORK";

const ZOOM_PAGE = 25_000;
const NO_RESULT = "Forked here; no result.";

const ForkPointSchema = z.object({
  session: z.string(),
  cwd: z.string(),
  provider: z.string(),
  model: z.string(),
  thinking: z.string(),
  messages: z.array(z.custom<AgentMessage>()),
});

const ForkSchema = ForkPointSchema.extend({
  chatDir: z.string(),
  allowTools: z.array(z.string()).optional(),
  writeRoot: z.string().optional(),
  instructions: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
});

export type ForkPoint = z.infer<typeof ForkPointSchema>;
export type Fork = z.infer<typeof ForkSchema>;

export function forkTask(task: string): string {
  return `You are a fork of this conversation. Do only the task below, nothing else asked above. Only your final answer goes back.\n\n${task}`;
}

function forkPointPath(chatDir: string): string {
  return join(chatDir, "runs", "fork-point.json");
}

export function hasForkPoint(chatDir: string): boolean {
  return existsSync(forkPointPath(chatDir));
}

export function readForkPoint(chatDir: string): ForkPoint {
  if (!hasForkPoint(chatDir)) {
    throw new Error(
      `Chat ${basename(chatDir)} has nothing to fork yet. It is saved after each reply, so send that chat one message first.`,
    );
  }
  const saved = readFileSync(forkPointPath(chatDir), "utf8");
  return ForkPointSchema.parse(JSON.parse(saved));
}

export function keepForkPoint(pi: ExtensionAPI, chatDir: () => string | undefined): void {
  let sent: readonly AgentMessage[] = [];

  pi.on("context_with_system", (event) => {
    sent = event.messages;
  });

  pi.on("message_end", (event, ctx) => {
    const reply = event.message;
    if (reply.role !== "assistant" || sent.length === 0) return;
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return;
    const dir = chatDir();
    if (dir === undefined) return;
    const point: ForkPoint = {
      session: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      provider: reply.provider,
      model: reply.model,
      thinking: reply.thinkingLevel ?? pi.getThinkingLevel(),
      messages: [...sent, reply],
    };
    sent = [];
    writePrivateFileAtomic(forkPointPath(dir), JSON.stringify(point));
  });
}

function unanswered(messages: readonly AgentMessage[]): AgentMessage[] {
  const reply = messages.at(-1);
  if (reply?.role !== "assistant") return [];
  return reply.content.flatMap((block) =>
    block.type === "toolCall"
      ? [
          {
            role: "toolResult" as const,
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text" as const, text: NO_RESULT }],
            isError: false,
            timestamp: reply.timestamp,
          },
        ]
      : [],
  );
}

function declaredTools(messages: readonly AgentMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
  }
  return [...names];
}

const TakesSystemMidway = z.looseObject({ supportsMidConvoSystemMessages: z.literal(true) });

function withInstructions(
  own: readonly AgentMessage[],
  instructions: string | undefined,
  compat: unknown,
): readonly AgentMessage[] {
  const task = own.findIndex((message) => message.role === "user");
  const asked = own[task];
  if (instructions === undefined || asked?.role !== "user") return own;
  const role = TakesSystemMidway.safeParse(compat).success ? "system" : "user";
  const added = { role, content: instructions, timestamp: asked.timestamp } as const;
  return own.toSpliced(task + 1, 0, added);
}

function canonicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonicalPath(parent), basename(path));
}

function isInside(dir: string, path: string): boolean {
  const rel = relative(canonicalPath(dir), canonicalPath(path));
  return rel.length > 0 && !rel.startsWith("..");
}

function refusal(fork: Fork, tool: string, input: unknown, cwd: string): string | undefined {
  if (fork.allowTools !== undefined && !fork.allowTools.includes(tool)) {
    return `This fork may only use these tools: ${fork.allowTools.join(", ")}.`;
  }
  if (tool !== "write" && tool !== "edit") return undefined;
  const { data } = z.object({ path: z.string() }).safeParse(input);
  if (data === undefined) return undefined;
  const path = resolve(cwd, data.path.replace(/^@/u, "").replace(/^~(?=\/|$)/u, homedir()));
  if (fork.writeRoot !== undefined) {
    return isInside(fork.writeRoot, path)
      ? undefined
      : `This fork may only write inside ${fork.writeRoot}.`;
  }
  return isInside(fork.chatDir, path)
    ? "A fork never writes to the chat it was forked from."
    : undefined;
}

const tObject = Type.Object.bind(Type);
const tInteger = Type.Integer.bind(Type);
const tOptional = Type.Optional.bind(Type);

const ZoomSchema = tObject({
  id: tInteger({ minimum: 0 }),
  n: tOptional(tInteger({ minimum: 1 })),
  offset: tOptional(tInteger({ minimum: 0 })),
  limit: tOptional(tInteger({ minimum: 1, maximum: ZOOM_PAGE })),
});
const DateSchema = tObject({ id: tInteger({ minimum: 0 }) });

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function registerRecallTools(pi: ExtensionAPI, chatDir: string): void {
  let opened: Promise<ReadOnlyOptChatSnapshot> | undefined;
  const snapshot = () => (opened ??= openReadOnlyOptChatMemory(chatDir));
  pi.registerTool({
    name: "zoom",
    label: "Zoom memory",
    description: "Open the line id+n of the view; n = 1 gives the message whole.",
    parameters: ZoomSchema,
    async execute(_id, args) {
      const { memory } = await snapshot();
      return textResult(memory.zoom(args.id, args.n ?? 1, args.offset, args.limit));
    },
  });
  pi.registerTool({
    name: "date",
    label: "Memory date",
    description: "The date and time of message id.",
    parameters: DateSchema,
    async execute(_id, args) {
      const { memory } = await snapshot();
      return textResult(memory.date(args.id));
    },
  });
}

const CacheModule = z.object({
  anthropicRequest: z.custom<(model: unknown, payload: unknown) => boolean>(),
  cachePayload: z.custom<(payload: unknown) => unknown>(),
});

export async function startFork(pi: ExtensionAPI, path: string): Promise<void> {
  const fork = ForkSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  Reflect.deleteProperty(process.env, FORK_ENV);
  process.env[IN_FORK_ENV] = "1";

  const { anthropicRequest, cachePayload } = CacheModule.parse(
    await import(new URL("../vendor/optchat/src/cache.ts", import.meta.url).href),
  );
  const inherited = [...fork.messages, ...unanswered(fork.messages)];
  let turns = 0;

  registerRecallTools(pi, fork.chatDir);

  pi.on("before_agent_start", () => {
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...declaredTools(inherited)])]);
  });

  pi.on("context_with_system", (event, ctx) => {
    const own = event.messages.filter((message) => message.role !== "system");
    return {
      messages: [...inherited, ...withInstructions(own, fork.instructions, ctx.model?.compat)],
    };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = anthropicRequest(ctx.model, event.payload)
      ? cachePayload(event.payload)
      : event.payload;
    const { success, data } = z.looseObject({ prompt_cache_key: z.string() }).safeParse(payload);
    return success ? { ...data, prompt_cache_key: fork.session } : payload;
  });

  pi.on("tool_call", (event, ctx) => {
    const reason = refusal(fork, event.toolName, event.input, ctx.cwd);
    return reason === undefined ? undefined : { block: true, reason };
  });

  pi.on("turn_start", (_event, ctx) => {
    turns += 1;
    if (fork.maxTurns !== undefined && turns > fork.maxTurns) ctx.abort();
  });

  pi.on("session_before_compact", () => ({ cancel: true }));
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
}
