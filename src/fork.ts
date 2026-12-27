import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { writePrivateFileAtomic } from "./dream-store.ts";

export const FORK_ENV = "YPI_FORK";
export const IN_FORK_ENV = "YPI_IN_FORK";

const FORK_NOTE =
  "You are a fork of this conversation. Do only the task below, nothing else asked above. Only your final answer goes back.";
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
  return `${FORK_NOTE}\n\n${task}`;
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

const TakesSystemMidway = z.looseObject({ supportsMidConvoSystemMessages: z.literal(true) });

function isForkTask(message: AgentMessage): boolean {
  return message.role === "user" && JSON.stringify(message.content).includes(FORK_NOTE);
}

function withInstructions(
  messages: readonly AgentMessage[],
  instructions: string,
  compat: unknown,
): readonly AgentMessage[] {
  const at = messages.findLastIndex((message) => isForkTask(message));
  const task = messages[at];
  if (instructions === "" || task === undefined) return messages;
  const role = TakesSystemMidway.safeParse(compat).success ? "system" : "user";
  const added = { role, content: instructions, timestamp: task.timestamp } as const;
  return messages.toSpliced(at + 1, 0, added);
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

function projectFilesMissingFrom(
  prompt: string,
  files: readonly { readonly path: string; readonly content: string }[],
): string[] {
  return files
    .filter(({ content }) => !prompt.includes(`\n${content}\n</project_instructions>`))
    .map(
      ({ path, content }) =>
        `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    );
}

export function takeFork(): Fork | undefined {
  const path = process.env[FORK_ENV];
  if (path === undefined) return undefined;
  Reflect.deleteProperty(process.env, FORK_ENV);
  process.env[IN_FORK_ENV] = "1";
  return ForkSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function liveMessages({ messages }: Fork): readonly AgentMessage[] {
  return [...messages.slice(1), ...unanswered(messages)];
}

export function applyForkRules(pi: ExtensionAPI, fork: Fork): void {
  const [prompt] = fork.messages;
  const currentPrompt = getCurrentSystemMessage([...fork.messages]);
  if (prompt?.role !== "system" || currentPrompt === undefined)
    throw new Error("The forked chat was saved without its prompt.");
  const inheritedPrompt = getSystemMessageText(currentPrompt);
  const updates = new Set(fork.messages.slice(1).filter((message) => message.role === "system"));
  let instructions = "";
  let turns = 0;

  pi.on("before_agent_start", (event) => {
    const projectFiles = event.systemPromptOptions.contextFiles;
    instructions = [
      ...projectFilesMissingFrom(inheritedPrompt, projectFiles),
      ...(fork.instructions === undefined ? [] : [fork.instructions]),
    ].join("\n\n");
    const declared = (currentPrompt.toolsAdded ?? []).map((tool) => tool.name);
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...declared])]);
  });

  pi.on("context_with_system", (event, ctx) => {
    const conversation = event.messages.filter(
      (message) => message.role !== "system" || updates.has(message),
    );
    const head = conversation.some((message) => message.role === "system") ? prompt : currentPrompt;
    return {
      messages: [head, ...withInstructions(conversation, instructions, ctx.model?.compat)],
    };
  });

  pi.on("before_provider_request", (event) => {
    const { success, data } = z
      .looseObject({ prompt_cache_key: z.string() })
      .safeParse(event.payload);
    return success ? { ...data, prompt_cache_key: fork.session } : event.payload;
  });

  pi.on("tool_call", (event, ctx) => {
    const reason = refusal(fork, event.toolName, event.input, ctx.cwd);
    return reason === undefined ? undefined : { block: true, reason };
  });

  pi.on("turn_start", (_event, ctx) => {
    turns += 1;
    if (fork.maxTurns !== undefined && turns > fork.maxTurns) ctx.abort();
  });
}
