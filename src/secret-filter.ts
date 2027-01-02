import { existsSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { FILE_WRITTEN_EVENT, loadSecretFilterConfig } from "./config.ts";
import { SecretSource } from "./secret-source.ts";

const STATUS_KEY = "secret-filter";
const PROBLEM_MESSAGE_TYPE = "ypi-secret-filter";

const FileWrittenSchema = z.object({ path: z.string() });

function withoutStaleSignatures(before: AgentMessage, after: AgentMessage): AgentMessage {
  if (before.role !== "assistant" || after.role !== "assistant") return after;
  const content = after.content.map((block, i) => {
    if (block.type !== "thinking" || block === before.content[i]) return block;
    const { thinkingSignature: _stale, ...unsigned } = block;
    return unsigned;
  });
  return { ...after, content };
}

export default function ypiSecretFilter(pi: ExtensionAPI): void {
  const config = loadSecretFilterConfig();
  if (config === undefined) return;
  const source = new SecretSource(config);
  const writtenByModel = new Map<string, Readonly<Record<string, unknown>>>();
  let reported: string | undefined;

  const report = (ctx: ExtensionContext): void => {
    if (source.problem === reported) return;
    reported = source.problem;
    ctx.ui.setStatus(STATUS_KEY, reported === undefined ? undefined : "secrets are not hidden");
    if (reported === undefined) return;
    const text = `The secret filter could not read the secrets, so new ones are not being hidden: ${reported}`;
    ctx.ui.notify(text, "error");
    if (ctx.mode !== "tui") process.stderr.write(`ypi: ${text}\n`);
    pi.sendMessage(
      { customType: PROBLEM_MESSAGE_TYPE, content: text, display: true },
      { deliverAs: "nextTurn" },
    );
  };

  const upToDate = async (ctx: ExtensionContext) => {
    await source.refresh();
    report(ctx);
    return source.matcher;
  };

  pi.on("session_start", () => {
    void source.refresh();
  });

  pi.on("input", async (event, ctx) => {
    const matcher = await upToDate(ctx);
    const text = matcher.hide(event.text);
    if (text === event.text) return { action: "continue" };
    return { action: "transform", text, ...(event.images && { images: event.images }) };
  });

  pi.on("message_end", async (event, ctx) => {
    const { message } = event;
    const matcher = await upToDate(ctx);
    const hidden = matcher.hideAll(message);
    if (hidden === message) return undefined;
    if (message.role === "assistant" && hidden.role === "assistant") {
      for (const [i, block] of message.content.entries()) {
        if (block.type === "toolCall" && block !== hidden.content[i]) {
          writtenByModel.set(block.id, block.arguments);
        }
      }
    }
    return { message: withoutStaleSignatures(message, hidden) };
  });

  pi.on("tool_call", (event) => {
    const written = writtenByModel.get(event.toolCallId);
    if (written === undefined) return;
    writtenByModel.delete(event.toolCallId);
    Object.assign(event.input, structuredClone(written));
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const matcher = await upToDate(ctx);
    return matcher.hideAll(event.payload);
  });

  pi.events.on(FILE_WRITTEN_EVENT, (data: unknown) => {
    const { path } = FileWrittenSchema.parse(data);
    if (existsSync(path)) source.matcher.scanFile(path, { mask: true });
  });
}
