import type { AssistantMessage } from "@earendil-works/pi-ai";

const CHARS_PER_TOKEN = 4;
const MIN_REPLY_MS = 250;
const MIN_AVERAGE_MS = 1000;
const ESTIMATE_REFRESH_MS = 1000;

export interface SpeedMeter {
  readonly rate: () => number | undefined;
  readonly stream: (delta: string) => void;
  readonly finishReply: (message: AssistantMessage) => void;
  readonly finishTurn: () => void;
}

function perSecond(tokens: number, ms: number): number {
  return tokens / (ms / 1000);
}

function generatedTokens({ usage, content }: AssistantMessage): number {
  const hidden = content.some((block) => block.type === "thinking") ? 0 : (usage.reasoning ?? 0);
  return Math.max(0, usage.output - hidden);
}

export function createSpeedMeter(): SpeedMeter {
  let turn = { tokens: 0, ms: 0 };
  let reply: { readonly startedAt: number; chars: number } | undefined;
  let average: number | undefined;
  let estimate: { readonly at: number; readonly rate: number } | undefined;

  return {
    rate: () => average ?? estimate?.rate,
    stream(delta) {
      const now = Date.now();
      reply ??= { startedAt: now, chars: 0 };
      reply.chars += delta.length;
      const ms = now - reply.startedAt;
      if (average !== undefined || ms < MIN_AVERAGE_MS) return;
      if (estimate !== undefined && now - estimate.at < ESTIMATE_REFRESH_MS) return;
      estimate = { at: now, rate: perSecond(reply.chars / CHARS_PER_TOKEN, ms) };
    },
    finishReply(message) {
      const streamed = reply;
      reply = undefined;
      if (streamed === undefined) return;
      if (message.stopReason === "aborted" || message.stopReason === "error") return;
      const ms = Date.now() - streamed.startedAt;
      if (ms < MIN_REPLY_MS) return;
      const tokens = generatedTokens(message) || streamed.chars / CHARS_PER_TOKEN;
      turn = { tokens: turn.tokens + tokens, ms: turn.ms + ms };
      if (turn.ms >= MIN_AVERAGE_MS) average = perSecond(turn.tokens, turn.ms);
    },
    finishTurn() {
      turn = { tokens: 0, ms: 0 };
      reply = undefined;
    },
  };
}
