import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createEventBus,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { memoryDirPath, memoryIndexPath } from "../src/auto-memory.ts";
import {
  buildLaunchAgentPlist,
  LAUNCH_AGENT_LABEL,
  runDream,
  type DreamExecutionInput,
} from "../src/dream.ts";
import {
  acquireDreamLock,
  dreamLockPath,
  dreamRunsDirPath,
  dueDreamSlotDate,
  isDreamDue,
  loadDreamState,
  msUntilNextDream,
  openReadOnlyOptChatMemory,
  STALE_LOCK_MS,
} from "../src/dream-store.ts";
import { createDreamScopedTools, resolveAllowedDreamMutationPath } from "../src/dream-tools.ts";
import { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES } from "../src/memory-prompts.ts";

const ROOT = resolve(import.meta.dirname, "..");

function noop(): void {
  return undefined;
}

const TEST_MODEL = {
  id: "test-model",
  name: "test-model",
  api: "anthropic-messages" as const,
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:1",
  reasoning: true,
  input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 8192,
};

function createStubUiContext(
  theme: ExtensionUIContext["theme"],
  notifications: string[],
): ExtensionUIContext {
  return {
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify(message: string) {
      notifications.push(message);
    },
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: () => Promise.reject(new Error("custom UI unused in headless test")),
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: () => Promise.resolve(undefined),
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme,
    getAllThemes: () => [],
    getTheme: () => theme,
    setTheme: () => ({ success: true }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
}

function seedOptChatProfile(
  memoryHome: string,
  profileName: string,
  entries: readonly {
    readonly i: number;
    readonly kind: string;
    readonly text: string;
    readonly date: string;
  }[],
  options: {
    readonly agentsMd?: string;
    readonly useActiveMemoryPointer?: boolean;
    readonly appendTornLine?: boolean;
  } = {},
): string {
  const profileDir = resolve(memoryHome, "profiles", profileName);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(profileDir, "config.json"),
    JSON.stringify(
      {
        compactor: { provider: "anthropic", model: "test-model", thinking: "low" },
        subagent: { provider: "anthropic", model: "test-model", thinking: "medium" },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(profileDir, "AGENTS.md"),
    options.agentsMd ?? `# ${profileName}\n\nKeep responses concise.\n`,
  );

  let dataDir = profileDir;
  if (options.useActiveMemoryPointer === true) {
    const genRel = "memories/077b2980-2d18-4157-9b0f-8585f7a84804";
    dataDir = join(profileDir, genRel);
    writeFileSync(join(profileDir, "active-memory.json"), JSON.stringify(genRel));
  }

  const mainDir = join(dataDir, "main");
  const treeDir = join(dataDir, "tree");
  mkdirSync(mainDir, { recursive: true, mode: 0o700 });
  mkdirSync(treeDir, { recursive: true, mode: 0o700 });

  const jsonl = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n${options.appendTornLine === true ? '{"i":999,"kind":"user","text":"torn' : ""}`;
  writeFileSync(join(mainDir, "2026-12-24.jsonl"), jsonl);
  const treeJsonl = `${entries.map((entry) => JSON.stringify({ l: 0, i: entry.i, text: `${entry.kind}: ${entry.text}` })).join("\n")}\n`;
  writeFileSync(join(treeDir, "2026-12-24.jsonl"), treeJsonl);
  return profileDir;
}

async function runOptChatPromptProbe(options: {
  readonly memoryHome: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly profileName: string;
}) {
  const prevEnv = {
    PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    YPI_OPTCHAT_PROFILE: process.env["YPI_OPTCHAT_PROFILE"],
    YPI_DREAM: process.env["YPI_DREAM"],
    OPTCHAT_HOME: process.env["OPTCHAT_HOME"],
  };
  process.env["PI_CODING_AGENT_DIR"] = options.agentDir;
  process.env["YPI_OPTCHAT_PROFILE"] = options.profileName;
  process.env["YPI_DREAM"] = "0";
  process.env["OPTCHAT_HOME"] = options.memoryHome;

  try {
    const configPath = join(options.agentDir, "optchat.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        memoryHome: options.memoryHome,
        profile: options.profileName,
        dream: { enabled: false },
      }),
    );

    const sessionsDir = join(options.agentDir, "sessions", options.profileName);
    mkdirSync(sessionsDir, { recursive: true });
    const sessionManager = SessionManager.create(options.cwd, sessionsDir);
    const eventBus = createEventBus();
    const loaded = await discoverAndLoadExtensions(
      [join(ROOT, "src", "optchat.ts")],
      options.cwd,
      options.agentDir,
      eventBus,
    );
    assert.deepEqual(loaded.errors, []);

    const modelRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: null,
    });
    const modelRegistry = new ModelRegistry(modelRuntime);
    const runner = new ExtensionRunner(
      loaded.extensions,
      loaded.runtime,
      options.cwd,
      sessionManager,
      modelRegistry,
    );

    const notifications: string[] = [];
    const activeTools = new Set<string>(["read", "edit", "write", "zoom", "date"]);

    runner.bindCore(
      {
        sendMessage: noop,
        sendUserMessage: noop,
        appendEntry(customType: string, data?: unknown) {
          sessionManager.appendCustomEntry(customType, data);
        },
        setSessionName: noop,
        getSessionName: () => undefined,
        setLabel: noop,
        getActiveTools: () => [...activeTools],
        getAllTools: () => [],
        setActiveTools(names: string[]) {
          activeTools.clear();
          for (const name of names) activeTools.add(name);
        },
        refreshTools: noop,
        getCommands: () => [],
        setModel: () => Promise.resolve(false),
        getThinkingLevel: () => "low",
        setThinkingLevel: noop,
        getSettings: () => ({}),
      },
      {
        getModel: () => TEST_MODEL,
        getScopedModels: () => [],
        isIdle: () => true,
        isProjectTrusted: () => true,
        getSignal: () => undefined,
        abort: noop,
        hasPendingMessages: () => false,
        shutdown: noop,
        getContextUsage: () => undefined,
        compact: noop,
        getSystemPrompt: () => "",
        getSystemPromptOptions: () => ({
          selectedTools: ["read", "edit", "write", "zoom", "date"],
          cwd: options.cwd,
          contextFiles: [],
          skills: [],
        }),
        executeTool: () => Promise.reject(new Error("not used")),
        getCallableTools: () => [],
      },
    );
    const loader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: options.agentDir,
      additionalThemePaths: [join(ROOT, "themes", "ypi.json")],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
    });
    await loader.reload();
    const theme = loader.getThemes().themes[0];
    assert.ok(theme !== undefined, "expected ypi theme to load");
    runner.setUIContext(createStubUiContext(theme, notifications), "tui");

    await runner.emit({ type: "session_start", reason: "startup" });

    const fireBeforeAgentStart = async () => {
      const result = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "hello" },
        {
          cwd: options.cwd,
          selectedTools: ["read", "edit", "write", "zoom", "date"],
          hiddenTools: [],
          toolSnippets: {},
          toolGuidelines: {},
          promptGuidelines: [],
          appendSystemPrompt: "",
          sections: {},
          contextFiles: [],
          skills: [],
        },
      );
      return result.systemPromptOptions;
    };

    const runDreamCommand = async (args: string) => {
      const cmd = runner.getCommand("dream");
      assert.ok(cmd !== undefined, "expected /dream command to be registered");
      await cmd.handler(args, runner.createCommandContext());
    };

    const shutdown = async () => {
      await runner.emit({ type: "session_shutdown", reason: "quit" });
    };

    return { fireBeforeAgentStart, runDreamCommand, notifications, shutdown };
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}

void test("Auto Memory injects only for main profile, stays prompt-cache stable, reloads MEMORY.md, and enforces 200-line/25KB truncation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-automem-e2e-"));
  const memoryHome = join(dir, "optchat");
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  try {
    const mainProfileDir = seedOptChatProfile(memoryHome, "main", [
      {
        i: 0,
        kind: "user",
        text: "remember I prefer plain dashes",
        date: "2026-12-24T10:00:00.000Z",
      },
    ]);
    const mainProbe = await runOptChatPromptProbe({
      memoryHome,
      agentDir,
      cwd,
      profileName: "main",
    });

    try {
      const turn1 = await mainProbe.fireBeforeAgentStart();
      const autoMem1 = turn1.sections["auto_memory"];
      assert.ok(autoMem1 !== undefined, "expected auto_memory section for main profile");
      assert.ok(autoMem1.includes("## Auto Memory"));
      assert.ok(autoMem1.includes(memoryDirPath(mainProfileDir)));
      assert.ok(autoMem1.includes("Your MEMORY.md is currently empty."));
      assert.ok(existsSync(memoryDirPath(mainProfileDir)));
      assert.equal(statSync(memoryDirPath(mainProfileDir)).mode % 0o1000, 0o700);

      const turn2 = await mainProbe.fireBeforeAgentStart();
      assert.equal(
        turn2.sections["auto_memory"],
        autoMem1,
        "unchanged MEMORY.md must produce byte-for-byte identical prompt for cache stability",
      );

      writeFileSync(
        memoryIndexPath(mainProfileDir),
        "- [Testing rules](feedback_testing.md) - Never mock Postgres in e2e tests\n",
        { mode: 0o600 },
      );
      const turn3 = await mainProbe.fireBeforeAgentStart();
      const autoMem3 = turn3.sections["auto_memory"];
      assert.ok(autoMem3 !== undefined);
      assert.ok(autoMem3.includes("feedback_testing.md"));
      assert.ok(!autoMem3.includes("currently empty"));

      const hugeLines = Array.from(
        { length: MEMORY_INDEX_MAX_LINES + 25 },
        (_, idx) => `- [Entry ${idx}](entry_${idx}.md) - ${"x".repeat(120)}`,
      ).join("\n");
      assert.ok(Buffer.byteLength(hugeLines, "utf8") > MEMORY_INDEX_MAX_BYTES);
      writeFileSync(memoryIndexPath(mainProfileDir), hugeLines, { mode: 0o600 });

      const turn4 = await mainProbe.fireBeforeAgentStart();
      const autoMem4 = turn4.sections["auto_memory"];
      assert.ok(autoMem4 !== undefined);
      assert.ok(autoMem4.includes("WARNING: MEMORY.md is 225 lines /"));
      assert.ok(!autoMem4.includes("entry_224.md"));

      await mainProbe.runDreamCommand("status");
      assert.ok(mainProbe.notifications.some((msg) => msg.includes("Profile: main")));
    } finally {
      await mainProbe.shutdown();
    }

    const workProfileDir = seedOptChatProfile(memoryHome, "work", [
      { i: 0, kind: "user", text: "unrelated work session", date: "2026-12-24T10:00:00.000Z" },
    ]);
    const workProbe = await runOptChatPromptProbe({
      memoryHome,
      agentDir,
      cwd,
      profileName: "work",
    });

    try {
      const workTurn = await workProbe.fireBeforeAgentStart();
      assert.equal(workTurn.sections["auto_memory"], undefined);
      assert.equal(existsSync(memoryDirPath(workProfileDir)), false);

      await workProbe.runDreamCommand("status");
      assert.ok(
        workProbe.notifications.some((msg) =>
          msg.includes('only apply when the active OptChat profile is "main"'),
        ),
      );
    } finally {
      await workProbe.shutdown();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("Dreamer tools enforce strict staging boundaries, symlink isolation, and read-only OptChat zoom/date across active-memory generations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-dream-tools-e2e-"));
  const memoryHome = join(dir, "optchat");
  const outsideFile = join(dir, "outside.txt");
  writeFileSync(outsideFile, "do not touch\n");

  try {
    const profileDir = seedOptChatProfile(
      memoryHome,
      "main",
      [
        { i: 0, kind: "user", text: "first message", date: "2026-12-20T09:00:00.000Z" },
        { i: 1, kind: "talk", text: "first reply", date: "2026-12-20T09:01:00.000Z" },
      ],
      { useActiveMemoryPointer: true, appendTornLine: true },
    );

    const snapshot = await openReadOnlyOptChatMemory(profileDir);
    assert.equal(snapshot.messageCount, 2);
    assert.equal(snapshot.lastMessageId, 1);
    assert.equal(existsSync(join(profileDir, "lock.sock")), false);

    const stagingRoot = join(dir, "staging-run");
    const stagingMemory = join(stagingRoot, "memory");
    const stagingAgents = join(stagingRoot, "AGENTS.md");
    mkdirSync(stagingMemory, { recursive: true, mode: 0o700 });
    writeFileSync(stagingAgents, "# main\n\nOriginal instruction.\n");
    const symlinkEscape = join(stagingMemory, "escape.md");
    symlinkSync(outsideFile, symlinkEscape);

    const staging = {
      runId: "testrun1",
      root: stagingRoot,
      memoryDir: stagingMemory,
      agentsMdPath: stagingAgents,
      baselineMemory: new Map(),
      baselineAgentsMd: undefined,
    };

    assert.equal(
      resolveAllowedDreamMutationPath(staging, outsideFile, { allowAgentsMd: true }),
      undefined,
    );
    assert.equal(
      resolveAllowedDreamMutationPath(staging, "../outside.txt", { allowAgentsMd: true }),
      undefined,
    );
    assert.equal(
      resolveAllowedDreamMutationPath(staging, symlinkEscape, { allowAgentsMd: true }),
      undefined,
    );
    assert.equal(
      resolveAllowedDreamMutationPath(staging, stagingAgents, { allowAgentsMd: false }),
      undefined,
    );
    assert.ok(
      resolveAllowedDreamMutationPath(staging, stagingAgents, { allowAgentsMd: true }) !==
        undefined,
    );

    const tools = createDreamScopedTools(staging, snapshot);

    const zoomOut = await tools.zoomTool.execute("z1", { id: 0, n: 1 });
    assert.equal(zoomOut.content[0]?.text.includes("first message"), true);

    const dateOut = await tools.dateTool.execute("d1", { id: 1 });
    assert.equal(dateOut.content[0]?.text.includes("2026"), true);

    await tools.writeTool.execute("w1", {
      path: join(stagingMemory, "user_prefs.md"),
      content:
        "---\nname: Prefs\ndescription: User preferences\ntype: user\n---\n\nPlain dashes.\n",
    });
    assert.equal(statSync(join(stagingMemory, "user_prefs.md")).mode % 0o1000, 0o600);

    await tools.editTool.execute("e1", {
      path: stagingAgents,
      oldText: "Original instruction.",
      newText: "Updated instruction.",
    });
    assert.ok(readFileSync(stagingAgents, "utf8").includes("Updated instruction."));

    await assert.rejects(
      () => tools.writeTool.execute("w2", { path: outsideFile, content: "pwned" }),
      /Permission denied/u,
    );
    await assert.rejects(
      () => tools.writeTool.execute("w3", { path: symlinkEscape, content: "pwned" }),
      /Permission denied/u,
    );
    await assert.rejects(
      () => tools.deleteTool.execute("del1", { path: stagingAgents }),
      /Permission denied/u,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "do not touch\n");

    await tools.deleteTool.execute("del2", { path: join(stagingMemory, "user_prefs.md") });
    assert.equal(existsSync(join(stagingMemory, "user_prefs.md")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("Nightly dream consolidates 7-day window, handles 3-way merges vs conflicts, rolls back on failure, and recovers stale locks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-dream-lifecycle-e2e-"));
  const memoryHome = join(dir, "optchat");
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });

  try {
    const profileDir = seedOptChatProfile(
      memoryHome,
      "main",
      [
        { i: 0, kind: "user", text: "old message 30 days ago", date: "2026-11-20T10:00:00.000Z" },
        {
          i: 1,
          kind: "user",
          text: "recent correction: always verify on disk",
          date: "2026-12-23T18:00:00.000Z",
        },
        { i: 2, kind: "talk", text: "understood", date: "2026-12-23T18:01:00.000Z" },
      ],
      {
        agentsMd: "# main\n\n## Style\n- Keep replies short.\n\n## Notes\n- Existing note.\n",
      },
    );

    const nonMainSkip = await runDream({
      memoryHome,
      profileName: "work",
      agentDir,
    });
    assert.deepEqual(nonMainSkip, { status: "skipped", reason: "not_main_profile" });

    const day1Morning = new Date(2026, 11, 24, 3, 5, 0);
    assert.equal(dueDreamSlotDate(day1Morning), "2026-12-24");
    assert.equal(dueDreamSlotDate(new Date(2026, 11, 24, 2, 30, 0)), "2026-12-23");
    assert.equal(isDreamDue({ consecutiveFailures: 0 }, day1Morning), true);
    assert.ok(msUntilNextDream(day1Morning) > 23 * 60 * 60 * 1000);

    let capturedPrompt = "";
    const firstResult = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      checkSchedule: true,
      now: day1Morning,
      execute: (input: DreamExecutionInput) => {
        capturedPrompt = input.prompt;
        writeFileSync(
          join(input.staging.memoryDir, "feedback_verify.md"),
          "---\nname: Verify on disk\ndescription: Always verify facts against disk\ntype: feedback\n---\n\nVerify before answering.\n",
        );
        writeFileSync(
          join(input.staging.memoryDir, "MEMORY.md"),
          "- [Verify on disk](feedback_verify.md) - Always verify facts against disk\n",
        );
        writeFileSync(
          input.staging.agentsMdPath,
          "# main\n\n## Style\n- Keep replies short.\n- Never use em dashes.\n\n## Notes\n- Existing note.\n",
        );
        return Promise.resolve({
          summary: "Added feedback_verify.md and promoted plain-dash rule to AGENTS.md.",
          turns: 3,
          model: "mock/reasoning",
        });
      },
    });

    assert.equal(firstResult.status, "ok");
    assert.ok(
      capturedPrompt.includes("message `1` through `2`"),
      "first run should review only last 7 days (starting at message 1, skipping 30-day-old message 0)",
    );
    assert.equal(firstResult.state.lastDreamDate, "2026-12-24");
    assert.equal(firstResult.state.lastMessageId, 2);
    assert.equal(firstResult.merge.agentsMdStatus, "updated");
    assert.ok(existsSync(join(profileDir, "memory", "feedback_verify.md")));
    assert.ok(readFileSync(join(profileDir, "AGENTS.md"), "utf8").includes("Never use em dashes."));
    assert.ok(existsSync(firstResult.logPath));

    const sameDaySkip = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      checkSchedule: true,
      now: new Date(2026, 11, 24, 9, 0, 0),
      execute: () => Promise.reject(new Error("should not execute")),
    });
    assert.deepEqual(sameDaySkip, { status: "skipped", reason: "already_dreamed_today" });

    const nextDayNoNew = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      checkSchedule: true,
      now: new Date(2026, 11, 25, 3, 0, 0),
      execute: () => Promise.reject(new Error("should not execute")),
    });
    assert.deepEqual(nextDayNoNew, { status: "skipped", reason: "no_new_messages" });

    writeFileSync(
      join(profileDir, "main", "2026-12-25.jsonl"),
      `${JSON.stringify({ i: 3, kind: "user", text: "new message on Dec 25", date: "2026-12-25T01:00:00.000Z" })}\n`,
    );

    const failResult = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      checkSchedule: true,
      now: new Date(2026, 11, 25, 3, 0, 0),
      execute: (input) => {
        writeFileSync(join(input.staging.memoryDir, "should_not_land.md"), "corrupt");
        return Promise.reject(new Error("simulated LLM timeout"));
      },
    });
    assert.equal(failResult.status, "failed");
    assert.equal(existsSync(join(profileDir, "memory", "should_not_land.md")), false);
    assert.equal(loadDreamState(profileDir).lastDreamDate, "2026-12-24");
    assert.equal(loadDreamState(profileDir).lastMessageId, 2);
    assert.equal(loadDreamState(profileDir).consecutiveFailures, 1);

    const conflictResult = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      checkSchedule: true,
      now: new Date(2026, 11, 25, 3, 10, 0),
      execute: (input) => {
        writeFileSync(
          join(profileDir, "AGENTS.md"),
          "# main\n\n## Style\n- Keep replies short.\n- Never use em dashes.\n\n## Notes\n- Existing note.\n- Live user note added during dream.\n",
        );
        writeFileSync(
          input.staging.agentsMdPath,
          "# main\n\n## Style\n- Keep replies super concise.\n- Never use em dashes.\n\n## Notes\n- Existing note.\n",
        );

        writeFileSync(
          join(profileDir, "memory", "feedback_verify.md"),
          "---\nname: Verify on disk\ndescription: Always verify facts against disk\ntype: feedback\n---\n\nLIVE USER EDIT WINS.\n",
        );
        writeFileSync(
          join(input.staging.memoryDir, "feedback_verify.md"),
          "---\nname: Verify on disk\ndescription: Always verify facts against disk\ntype: feedback\n---\n\nDREAMER CONFLICTING EDIT.\n",
        );

        return Promise.resolve({
          summary: "Tested concurrent disjoint merge and overlapping conflict deferral.",
          turns: 2,
          model: "mock/reasoning",
        });
      },
    });

    assert.equal(conflictResult.status, "ok");
    assert.equal(conflictResult.merge.agentsMdStatus, "merged");
    const mergedAgents = readFileSync(join(profileDir, "AGENTS.md"), "utf8");
    assert.ok(mergedAgents.includes("Keep replies super concise."));
    assert.ok(mergedAgents.includes("Live user note added during dream."));

    assert.deepEqual(conflictResult.merge.deferred, ["memory/feedback_verify.md"]);
    assert.ok(
      readFileSync(join(profileDir, "memory", "feedback_verify.md"), "utf8").includes(
        "LIVE USER EDIT WINS.",
      ),
      "conflicting dream edit must NEVER overwrite a concurrent live user edit",
    );
    assert.equal(
      conflictResult.state.lastMessageId,
      2,
      "when a file is deferred, lastMessageId stays at previous cursor for next dream reconciliation",
    );

    const activeLock = acquireDreamLock(profileDir, "live-lock");
    assert.ok(activeLock !== undefined);
    try {
      const busySkip = await runDream({
        memoryHome,
        profileName: "main",
        agentDir,
        force: true,
        execute: () => Promise.reject(new Error("should not execute while locked")),
      });
      assert.deepEqual(busySkip, { status: "skipped", reason: "already_running" });
    } finally {
      activeLock.release();
    }

    const staleStartedAt = new Date(Date.now() - STALE_LOCK_MS - 60_000).toISOString();
    writeFileSync(
      dreamLockPath(profileDir),
      JSON.stringify({
        pid: 999_999_999,
        startedAt: staleStartedAt,
        runId: "deadrun",
      }),
    );
    const recovered = await runDream({
      memoryHome,
      profileName: "main",
      agentDir,
      force: true,
      now: new Date(2026, 11, 26, 3, 0, 0),
      execute: () =>
        Promise.resolve({
          summary: "Recovered stale lock cleanly.",
          turns: 1,
          model: "mock/reasoning",
        }),
    });
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.state.lastMessageId, 3);
    assert.equal(existsSync(dreamLockPath(profileDir)), false);
    assert.ok(existsSync(dreamRunsDirPath(profileDir)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("ypi dream CLI and macOS LaunchAgent plist generation work end-to-end", () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-dream-cli-e2e-"));
  const memoryHome = join(dir, "optchat");
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });

  try {
    const profileDir = seedOptChatProfile(memoryHome, "main", [
      { i: 0, kind: "user", text: "cli status test", date: "2026-12-24T05:00:00.000Z" },
    ]);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      OPTCHAT_HOME: memoryHome,
    };

    const help = spawnSync(process.execPath, [join(ROOT, "src", "bin.ts"), "dream", "--help"], {
      encoding: "utf8",
      env,
    });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes("ypi dream"));

    const status = spawnSync(process.execPath, [join(ROOT, "src", "bin.ts"), "dream", "--status"], {
      encoding: "utf8",
      env,
    });
    assert.equal(status.status, 0);
    assert.ok(status.stdout.includes(`Profile: main (${profileDir})`));
    assert.ok(status.stdout.includes("Last dream date: never"));

    const plist = buildLaunchAgentPlist({
      nodeBin: "/usr/local/bin/node",
      ypiBin: "/Users/test/ypi/src/bin.ts",
      profileDir,
      hour: 3,
      minute: 0,
      env: { HOME: "/Users/test", PATH: "/usr/local/bin:/usr/bin:/bin" },
    });
    assert.ok(plist.includes(`<string>${LAUNCH_AGENT_LABEL}</string>`));
    assert.ok(plist.includes("<key>Hour</key>\n    <integer>3</integer>"));
    assert.ok(plist.includes("<key>Minute</key>\n    <integer>0</integer>"));
    assert.ok(plist.includes("<string>dream</string>"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
