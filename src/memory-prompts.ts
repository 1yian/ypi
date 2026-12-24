export const AUTO_MEMORY_PROFILE = "main";
export const MEMORY_INDEX_NAME = "MEMORY.md";
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25_000;

export interface DreamPromptParams {
  readonly memoryDir: string;
  readonly agentsMdPath: string;
  readonly lastDreamAt: string;
  readonly lastMessageId: string;
  readonly reviewStartMessageId: number;
  readonly currentMessageCount: number;
  readonly today: string;
}

const MEMORY_TYPES_SECTION = `## Types of memory

There are several discrete types of memory that you can store in your memory system:

<types>
<type>
    <name>user</name>
    <description>Contain information about the user's role, goals, responsibilities, and knowledge. Great user memories help you tailor your future behavior to the user's preferences and perspective. Your goal in reading and writing these memories is to build up an understanding of who the user is and how you can be most helpful to them specifically. For example, you should collaborate with a senior software engineer differently than a student who is coding for the very first time. Keep in mind, that the aim here is to be helpful and causing the user discomfort or misalignment by pushing too hard on assumptions is a failure mode.</description>
    <when_to_save>When you learn any details about the user's role, preferences, responsibilities, or knowledge</when_to_save>
    <how_to_use>When your work should be informed by the user's profile or perspective. For example, if the user is asking you to explain a part of the code, you should answer that question in a way that is tailored to the user's likely familiarity with that part of the code.</how_to_use>
    <examples>
    user: I'm a data scientist investigating what logging we have in place
    assistant: [saves user memory: user is a data scientist, currently focused on observability/logging]

    user: I've been writing Go for ten years but this is my first time touching the React side of this repo
    assistant: [saves user memory: deep Go expertise, new to React and this project's frontend - frame frontend explanations in terms of backend analogues]
    </examples>
</type>
<type>
    <name>feedback</name>
    <description>Guidance the user has given you about how to approach work - both what to avoid and what to keep doing. These are a very important type of memory to read and remember as they allow you to remain coherent and responsive to the user's approach without repeating mistakes. Record from failure AND success: if you only save corrections, you will avoid past mistakes but drift away from approaches the user has already validated, and may grow overly cautious.</description>
    <when_to_save>Any time the user corrects your approach ("no not that", "don't", "stop doing X") OR confirms a non-obvious approach worked ("yes exactly", "perfect, keep doing that", accepting an unusual choice without pushback). Corrections are easy to notice; confirmations are quieter - watch for them. In both cases, save what is applicable to future conversations, especially if surprising or not obvious from the code. Include *why* so you can judge edge cases later.</when_to_save>
    <how_to_use>Let these memories guide your behavior so that the user does not need to offer the same guidance twice.</how_to_use>
    <body_structure>Lead with the rule itself, then a **Why:** line (the reason the user gave - often a past incident or strong preference) and a **How to apply:** line (when/where this guidance kicks in). Knowing *why* lets you judge edge cases instead of blindly following the rule.</body_structure>
    <examples>
    user: don't mock the database in these tests - we got burned last quarter when mocked tests passed but the prod migration failed
    assistant: [saves feedback memory: integration tests must hit a real database, not mocks. Reason: prior incident where mock/prod divergence masked a broken migration]

    user: stop summarizing what you just did at the end of every response, I can read the diff
    assistant: [saves feedback memory: this user wants terse responses with no trailing summaries]

    user: Yeah the single bundled PR was the right call here, splitting this one would've just been churn
    assistant: [saves feedback memory: for refactors in this area, user prefers one bundled PR over many small ones. Confirmed after I chose this approach, a validated judgment call]
    </examples>
</type>
<type>
    <name>project</name>
    <description>Information that you learn about ongoing work, goals, initiatives, bugs, or incidents within the project that is not otherwise derivable from the code or git history. Project memories help you understand the broader context and motivation behind the work the user is doing within this working directory.</description>
    <when_to_save>When you learn who is doing what, why, or by when. These states change relatively quickly so try to keep your understanding of this up to date. Always convert relative dates in user messages to absolute dates when saving (e.g., "Thursday" -> "2026-03-05"), so the memory remains interpretable after time passes.</when_to_save>
    <how_to_use>Use these memories to more fully understand the details and nuances of the user's work and make better informed suggestions.</how_to_use>
    <body_structure>Lead with the fact or decision, then a **Why:** line (the motivation - often a constraint, deadline, or stakeholder ask) and a **How to apply:** line (how this should shape your suggestions). Project memories decay fast, so the why helps future-you judge whether the memory is still relevant.</body_structure>
    <examples>
    user: we're freezing all non-critical merges after Thursday because mobile is cutting a release branch
    assistant: [saves project memory: merge freeze begins 2026-03-05 for mobile release branch cut. Flag any non-critical PR work scheduled after that date]

    user: the reason we're ripping out the old auth middleware is that legal flagged it for storing session tokens in cookies that aren't HttpOnly
    assistant: [saves project memory: auth middleware rewrite is driven by legal/compliance requirement around session token cookie security, not tech-debt cleanup]
    </examples>
</type>
<type>
    <name>reference</name>
    <description>Stores pointers to where information can be found in external systems. These memories allow you to remember where to look to find up-to-date information outside of the project repository.</description>
    <when_to_save>When you learn about resources in external systems and their purpose. For example, that bugs are tracked in a specific project in Linear or that feedback can be found in a specific Slack channel.</when_to_save>
    <how_to_use>When the user references an external system or information that may be in an external system.</how_to_use>
    <examples>
    user: check the Linear project "INGEST" if you want to context on these tickets, that's where we track all pipeline bugs
    assistant: [saves reference memory: pipeline bugs are tracked in Linear project "INGEST"]

    user: the Grafana board at grafana.internal/d/api-latency is what oncall uses to watch latency - if you're ever debugging something related to latency, look there first
    assistant: [saves reference memory: grafana.internal/d/api-latency is the oncall latency dashboard - check it first when debugging latency issues]
    </examples>
</type>
</types>`;

const WHAT_NOT_TO_SAVE_SECTION = `## What NOT to save in memory

- Code patterns, conventions, architecture, file paths, or project structure - these can be derived by reading the current project state.
- Git history, recent changes, or who-changed-which-file - \`git log\` / \`git blame\` are authoritative.
- Debugging solutions or fix recipes - the fix is in the code; the commit message has context.
- Anything already documented in AGENTS.md / CLAUDE.md files.
- Ephemeral task details: in-progress work, temporary state, current conversation context.

These exclusions apply even when the user explicitly asks you to save. If they ask you to save a PR list or activity summary, ask what was *surprising* or *non-obvious* about it - that is the part worth keeping.`;

function buildHowToSaveSection(memoryDir: string): string {
  return `## How to save memories

Saving a memory is a two-step process:

**Step 1** - write the memory to its own file (e.g., \`${memoryDir}/user_role.md\`, \`${memoryDir}/feedback_testing.md\`) using this frontmatter format:

\`\`\`markdown
---
name: {{memory name}}
description: {{one-line description - used to decide relevance in future conversations, so be specific}}
type: {{user, feedback, project, reference}}
---

{{memory content - for feedback/project types, structure as: rule/fact, then **Why:** and **How to apply:** lines}}
\`\`\`

**Step 2** - add a pointer to that file in \`${MEMORY_INDEX_NAME}\`. \`${MEMORY_INDEX_NAME}\` is an index, not a memory - each entry should be one line, under ~150 characters: \`- [Title](file.md) - one-line hook\`. It has no frontmatter. Never write memory content directly into \`${MEMORY_INDEX_NAME}\`.

- \`${MEMORY_INDEX_NAME}\` is always loaded into your conversation context - lines after 200 will be truncated, so keep the index concise
- Keep the name, description, and type fields in memory files up-to-date with the content
- Organize memory semantically by topic, not chronologically
- Update or remove memories that turn out to be wrong or outdated
- Do not write duplicate memories. First check if there is an existing memory you can update before writing a new one.`;
}

const WHEN_TO_ACCESS_SECTION = `## When to access memories
- When memories seem relevant, or the user references prior-conversation work.
- You MUST access memory when the user explicitly asks you to check, recall, or remember.
- If the user says to *ignore* or *not use* memory: proceed as if \`${MEMORY_INDEX_NAME}\` were empty. Do not apply remembered facts, cite, compare against, or mention memory content.
- Memory records can become stale over time. Use memory as context for what was true at a given point in time. Before answering the user or building assumptions based solely on information in memory records, verify that the memory is still correct and up-to-date by reading the current state of the files or resources. If a recalled memory conflicts with current information, trust what you observe now - and update or remove the stale memory rather than acting on it.

## Before recommending from memory

A memory that names a specific function, file, or flag is a claim that it existed *when the memory was written*. It may have been renamed, removed, or never merged. Before recommending it:

- If the memory names a file path: check the file exists.
- If the memory names a function or flag: grep for it.
- If the user is asking about your memory itself, verify against the codebase when relevant.

"The memory says X exists" is not a verification. "I checked and X exists" is.`;

const TRUSTING_RECALL_SECTION = `## Memory and other forms of persistence
Memory is one of several persistence mechanisms available to you as you assist the user in a given conversation. The distinction is often that memory can be recalled in future conversations and should not be used for persisting information that is only useful within the scope of the current conversation.
- When to use or update a plan instead of memory: If you are about to start a non-trivial implementation task and would like to reach alignment with the user on your approach you should use a plan instead of saving this to memory. Similarly, if you already have a plan within the scope of the current conversation, continue to use that plan to track your progress and measurements instead of saving this to memory.
- When to use or update tasks instead of memory: If you need to break down your work into smaller steps and track your progress toward a larger goal, you should use tasks instead of saving this to memory.
- When to update AGENTS.md / CLAUDE.md instead of memory: If you are summarizing codebase conventions, project architecture, or standing instructions that apply to every session, update AGENTS.md / CLAUDE.md rather than duplicating them in memory.`;

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const sliced = buf
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
  const lastNewline = sliced.lastIndexOf("\n");
  if (lastNewline > Math.floor(sliced.length * 0.5)) {
    return sliced.slice(0, lastNewline);
  }
  return sliced;
}

function formatMemoryIndexContent(rawContent: string | undefined): string {
  const trimmed = rawContent?.trim() ?? "";
  if (trimmed.length === 0) {
    return `Your ${MEMORY_INDEX_NAME} is currently empty. When you save new memories, they will appear here.`;
  }

  const normalized = rawContent ?? "";
  const lines = normalized.split(/\r?\n/u);
  const lineCount = lines.length;
  const byteCount = Buffer.byteLength(normalized, "utf8");

  if (lineCount <= MEMORY_INDEX_MAX_LINES && byteCount <= MEMORY_INDEX_MAX_BYTES) {
    return trimmed;
  }

  let body =
    lineCount > MEMORY_INDEX_MAX_LINES
      ? lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n")
      : normalized;
  if (Buffer.byteLength(body, "utf8") > MEMORY_INDEX_MAX_BYTES) {
    body = truncateUtf8Bytes(body, MEMORY_INDEX_MAX_BYTES);
  }

  return `${body.trimEnd()}\n\nWARNING: ${MEMORY_INDEX_NAME} is ${lineCount} lines / ${byteCount} bytes (max ${MEMORY_INDEX_MAX_LINES} lines / 25KB). Only the first portion was loaded. Move detailed content into separate topic files and keep ${MEMORY_INDEX_NAME} as a concise index.`;
}

export function buildAutoMemoryPrompt(memoryDir: string, indexContent: string | undefined): string {
  const instructions = [
    `As you work, consult your memory files to build on previous experience. When you encounter a mistake that seems like it could be common, check your Auto Memory for relevant notes - and if nothing is written yet, record what you learned.`,
    "",
    MEMORY_TYPES_SECTION,
    "",
    WHAT_NOT_TO_SAVE_SECTION,
    "",
    buildHowToSaveSection(memoryDir),
    "",
    WHEN_TO_ACCESS_SECTION,
    "",
    TRUSTING_RECALL_SECTION,
  ].join("\n");

  return [
    "## Auto Memory",
    "",
    `You have a persistent, file-based memory system at \`${memoryDir}\`. This directory already exists - write to it directly with your file tools (do not run \`mkdir\` or check for its existence).`,
    "",
    instructions,
    "",
    `## ${MEMORY_INDEX_NAME}`,
    "",
    formatMemoryIndexContent(indexContent),
  ].join("\n");
}

export function buildDreamPrompt(params: DreamPromptParams): string {
  return `# Dream: Nightly Memory Consolidation

You are performing a dream - a reflective pass over your memory files and recent conversation history. Synthesize what you've learned recently into durable, well-organized memories and reconcile your standing instructions in \`AGENTS.md\`, so future sessions can orient quickly.

Today's date is \`${params.today}\`.
Memory directory: \`${params.memoryDir}\`
Standing instructions file: \`${params.agentsMdPath}\`
Previous dream completed at: \`${params.lastDreamAt}\` (last message id: \`${params.lastMessageId}\`)
OptChat messages to review: message \`${params.reviewStartMessageId}\` through \`${params.currentMessageCount - 1}\` (\`${params.currentMessageCount}\` total messages)

Your file-mutation tools (\`write\`, \`edit\`, \`delete_file\`) are strictly scoped to \`${params.memoryDir}\` and \`${params.agentsMdPath}\` (\`delete_file\` is restricted to files inside \`${params.memoryDir}\`). All other paths on disk and all OptChat history (\`zoom\`, \`date\`) are read-only.

---

## Phase 1 - Orient

- List the memory directory (\`${params.memoryDir}\`) to see what topic files already exist.
- Read \`${params.memoryDir}/${MEMORY_INDEX_NAME}\` to understand the current index.
- Read \`${params.agentsMdPath}\` to understand the current standing instructions.
- Skim existing topic files so you improve them rather than creating duplicates.

## Phase 2 - Gather recent signal

Look for new information worth persisting since the last dream. Sources in rough priority order:
1. The OptChat \`<chat>\` view provided with this prompt - scan the lines covering messages since \`${params.lastDreamAt}\` (from message id \`${params.reviewStartMessageId}\` onward).
2. Use \`zoom\` and \`date\` to inspect specific summaries or messages where the summary hints at:
   - User corrections or explicit preferences ("don't do X", "always do Y", "remember that...")
   - Validated non-obvious choices that worked well
   - Decisions, deadlines, ongoing initiatives, or project constraints
   - External references (dashboards, issue trackers, docs, accounts, servers)
   - Standing instructions that belong in \`AGENTS.md\`
3. Existing memories that drifted - if a memory references a specific file, symbol, flag, or state that may have changed, verify it against the current filesystem/codebase (read-only) before trusting or keeping it.

Don't exhaustively read every message. Target only what's relevant and worth remembering.

## Phase 3 - Consolidate

For each thing worth remembering, write or update a topic file in \`${params.memoryDir}\` using the standard frontmatter (\`name\`, \`description\`, \`type\`: \`user | feedback | project | reference\`). Focus on:
- Merging new signal into existing topic files rather than creating near-duplicates.
- Converting relative dates ("yesterday", "last week", "next Thursday") to absolute dates (relative to \`${params.today}\`) so they remain interpretable after time passes.
- Deleting contradicted facts - if today's evidence disproves an old memory, fix or delete it at the source.
- Keeping \`feedback\` and \`project\` memories structured with **Why:** and **How to apply:** lines.

Respect the Auto Memory exclusions: do NOT save derivable code architecture, git history, debugging recipes, ephemeral task state, or things already covered in \`AGENTS.md\`.

## Phase 4 - Prune and index

Update \`${params.memoryDir}/${MEMORY_INDEX_NAME}\` so it stays under ${MEMORY_INDEX_MAX_LINES} lines and ~25KB:
- Remove pointers to memories that are now stale, wrong, superseded, or deleted.
- Shorten verbose entries; keep each pointer to one line under ~150 characters: \`- [Title](file.md) - one-line hook\`.
- Add pointers to newly important topic files.
- Resolve contradictions - if two files disagree, fix the wrong one.
- Never write memory content directly into \`${MEMORY_INDEX_NAME}\`; it is strictly an index.

## Phase 5 - Reconcile AGENTS.md

Read \`${params.agentsMdPath}\` carefully and decide if any updates are warranted:
- **Promote** standing instructions, durable user preferences, or recurring workflow rules that have clear, strong evidence from recent conversations (especially explicit directives like "always do X", "never do Y", or repeated corrections).
- **Remove or update** directives in \`AGENTS.md\` that were explicitly reversed, superseded, or contradicted by newer user decisions.
- **Deduplicate** between \`AGENTS.md\` and Auto Memory: standing always-apply rules belong in \`AGENTS.md\` (and should be removed from Auto Memory topic files if duplicated); situational facts, project context, references, and user profile notes belong in Auto Memory (not \`AGENTS.md\`).
- **Preserve** user-written structure, tone, and sections in \`AGENTS.md\`. Do not rewrite the whole file unnecessarily - make surgical edits and keep it concise and scannable.
- If nothing in \`AGENTS.md\` needs to change, leave it untouched.

---

Return a brief summary of what you consolidated, updated, or pruned in Auto Memory and what (if anything) changed in \`AGENTS.md\`. If nothing changed, say "Nothing to update."`;
}
