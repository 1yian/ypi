import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface ToolGroups {
  readonly leaderOf: ReadonlyMap<string, string>;
  readonly membersOf: ReadonlyMap<string, readonly string[]>;
}

type GroupItem =
  | { readonly kind: "break" }
  | { readonly kind: "assistant"; readonly message: AgentMessage };

function toItem(entry: SessionEntry): GroupItem | undefined {
  if (entry.type === "custom_message") return entry.display ? { kind: "break" } : undefined;
  if (entry.type === "compaction" || entry.type === "branch_summary") return { kind: "break" };
  if (entry.type !== "message" || entry.message.role === "toolResult") return undefined;
  if (entry.message.role !== "assistant") return { kind: "break" };
  return { kind: "assistant", message: entry.message };
}

export function groupToolCalls(
  branch: readonly SessionEntry[],
  streaming: AgentMessage | undefined,
): ToolGroups {
  const leaderOf = new Map<string, string>();
  const membersOf = new Map<string, string[]>();
  let open: { readonly leader: string; readonly members: string[] } | undefined;

  const addCall = (id: string): void => {
    if (leaderOf.has(id)) return;
    if (open === undefined) {
      open = { leader: id, members: [] };
      membersOf.set(id, open.members);
    }
    open.members.push(id);
    leaderOf.set(id, open.leader);
  };

  const addAssistant = (message: AgentMessage): void => {
    if (message.role !== "assistant") return;
    for (const block of message.content) {
      if (block.type === "text" && block.text.trim().length > 0) open = undefined;
      else if (block.type === "thinking" && block.thinking.trim().length > 0) open = undefined;
      else if (block.type === "toolCall") addCall(block.id);
    }
  };

  for (const entry of branch) {
    const item = toItem(entry);
    if (item?.kind === "break") open = undefined;
    else if (item?.kind === "assistant") addAssistant(item.message);
  }
  if (streaming !== undefined) addAssistant(streaming);
  return { leaderOf, membersOf };
}
