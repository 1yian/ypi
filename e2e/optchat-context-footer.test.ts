import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  type Component,
  type Terminal,
} from "@earendil-works/pi-tui";

const ROOT = resolvePath(import.meta.dirname, "..");

function noop(): void {
  return undefined;
}

const identity = (text: string) => text;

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

type FooterFactory = Parameters<ExtensionUIContext["setFooter"]>[0];
type EditorFactory = Parameters<ExtensionUIContext["setEditorComponent"]>[0];

function createUiContext(
  theme: ExtensionUIContext["theme"],
  onFooter: (factory: FooterFactory) => void,
  onEditor: (factory: EditorFactory) => void,
  notifications: string[],
): ExtensionUIContext {
  return {
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify(message: string, level?: string) {
      if (level === "error") notifications.push(message);
    },
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter(factory) {
      onFooter(factory);
    },
    setHeader: noop,
    setTitle: noop,
    custom: () => Promise.reject(new Error("custom UI not used in headless test")),
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: () => Promise.resolve(undefined),
    addAutocompleteProvider: noop,
    setEditorComponent(factory) {
      onEditor(factory);
    },
    getEditorComponent: () => undefined,
    theme,
    getAllThemes: () => [],
    getTheme: () => theme,
    setTheme: () => ({ success: true }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
}

function createHeadlessTerminal(): Terminal {
  return {
    start: noop,
    stop: noop,
    drainInput: () => Promise.resolve(),
    write: noop,
    columns: 120,
    rows: 40,
    kittyProtocolActive: false,
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
    setProgramStatus: noop,
  };
}

function renderFooter(factory: FooterFactory, theme: ExtensionUIContext["theme"]): string {
  assert.ok(factory !== undefined, "footer factory must be installed");
  const fakeTui = new TuiMainScreen(createHeadlessTerminal());
  const component = factory(fakeTui, theme, {
    getGitBranch: () => null,
    getExtensionStatuses: () => new Map(),
    onBranchChange: () => noop,
    getAvailableProviderCount: () => 1,
  });
  try {
    return component
      .render(120)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
  } finally {
    component.dispose?.();
  }
}

function isComponent(value: unknown): value is Component {
  return (
    typeof value === "object" &&
    value !== null &&
    "render" in value &&
    typeof value.render === "function"
  );
}

function renderEditor(factory: EditorFactory): string {
  assert.ok(factory !== undefined, "editor factory must be installed");
  const editor: unknown = Reflect.apply(factory, undefined, [
    new TuiMainScreen(createHeadlessTerminal()),
    {
      borderColor: identity,
      selectList: {
        selectedPrefix: identity,
        selectedText: identity,
        description: identity,
        scrollInfo: identity,
        noMatch: identity,
      },
    },
    new KeybindingsManager(TUI_KEYBINDINGS),
  ]);
  assert.ok(isComponent(editor), "editor factory must build a component");
  return editor
    .render(120)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
}

async function createFooterHarness(options: {
  readonly dir: string;
  readonly agentDir: string;
  readonly sessionManager: SessionManager;
  readonly extensions: readonly string[];
}) {
  const loader = new DefaultResourceLoader({
    cwd: options.dir,
    agentDir: options.agentDir,
    additionalThemePaths: [join(ROOT, "themes", "ypi.json")],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
  });
  await loader.reload();
  const theme = loader.getThemes().themes[0];
  assert.ok(theme !== undefined, "expected ypi theme to load");
  const { session } = await createAgentSession({
    cwd: options.dir,
    agentDir: options.agentDir,
    model: TEST_MODEL,
    sessionManager: options.sessionManager,
    resourceLoader: loader,
    settingsManager: SettingsManager.inMemory(),
  });

  const eventBus = createEventBus();
  const loaded = await discoverAndLoadExtensions(
    [...options.extensions],
    options.dir,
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
    options.dir,
    options.sessionManager,
    modelRegistry,
  );

  const activeTools = new Set<string>(["zoom", "date"]);
  let lastSystemPrompt = "";
  let footerFactory: FooterFactory;
  let editorFactory: EditorFactory;
  const errorNotifications: string[] = [];

  runner.bindCore(
    {
      sendMessage: noop,
      sendUserMessage: noop,
      appendEntry(customType: string, data?: unknown) {
        options.sessionManager.appendCustomEntry(customType, data);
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
      getThinkingLevel: () => "medium",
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
      shutdown: noop,
      hasPendingMessages: () => false,
      getContextUsage: () => session.getContextUsage(),
      compact: noop,
      getSystemPrompt: () => lastSystemPrompt,
      getSystemPromptOptions: () => ({
        selectedTools: [],
        cwd: options.dir,
        contextFiles: [],
        skills: [],
      }),
      executeTool: () => Promise.reject(new Error("not used")),
      getCallableTools: () => [],
    },
  );

  runner.setUIContext(
    createUiContext(
      theme,
      (factory) => {
        footerFactory = factory;
      },
      (factory) => {
        editorFactory = factory;
      },
      errorNotifications,
    ),
    "tui",
  );

  return {
    runner,
    session,
    errorNotifications,
    getScreenText: () => `${renderEditor(editorFactory)}\n${renderFooter(footerFactory, theme)}`,
    setSystemPrompt(prompt: string) {
      lastSystemPrompt = prompt;
    },
    async shutdown() {
      await runner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
}

void test("footer shows OptChat active context instead of raw Pi history after failed request context_edit, resume, and /fold", async () => {
  const dir = mkdtempSync("/tmp/ypi-cf-");
  const agentDir = join(dir, "a");
  const sessionsDir = join(dir, "s");
  const memoryHome = join(dir, "m");
  const configPath = join(dir, "optchat.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      memoryHome,
      compactorProvider: "anthropic",
      compactorModel: "test-model",
      thinking: "off",
    }),
  );

  const prevConfig = process.env["YPI_OPTCHAT_CONFIG"];
  const prevCalm = process.env["YPI_CALM_FILE"];
  process.env["YPI_OPTCHAT_CONFIG"] = configPath;
  process.env["YPI_CALM_FILE"] = join(dir, "calm.json");

  initTheme("dark");

  const sessionManager = SessionManager.create(dir, sessionsDir);
  const largeHistoricalBlob = "a".repeat(2_000_000);
  sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "historical turn" }],
    timestamp: 1,
  });
  sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: largeHistoricalBlob }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 50_000,
      output: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 51_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  });
  sessionManager.appendMessage({
    role: "toolResult",
    toolCallId: "hist-1",
    toolName: "read",
    content: [{ type: "text", text: largeHistoricalBlob + largeHistoricalBlob }],
    isError: false,
    timestamp: 3,
  });

  const extensions = [join(ROOT, "src", "optchat.ts"), join(ROOT, "src", "tui.ts")];
  let harness: Awaited<ReturnType<typeof createFooterHarness>> | undefined;
  let resumed: Awaited<ReturnType<typeof createFooterHarness>> | undefined;

  try {
    harness = await createFooterHarness({
      dir,
      agentDir,
      sessionManager,
      extensions,
    });
    await harness.runner.emit({ type: "session_start", reason: "startup" });
    assert.deepEqual(harness.errorNotifications, []);

    await harness.runner.emitInput("check runtime.ts", undefined, "interactive");
    const before = await harness.runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "check runtime.ts" },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    const systemPrompt = before.systemPromptOptions.customPrompt ?? "";
    harness.setSystemPrompt(systemPrompt);
    await harness.runner.emit({ type: "agent_start" });

    const userMsg = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "check runtime.ts" }],
      timestamp: 10,
    };
    sessionManager.appendMessage(userMsg);
    await harness.runner.emitMessageEnd({ type: "message_end", message: userMsg });
    await harness.runner.emitContext([
      { role: "system", content: systemPrompt, timestamp: 0 },
      userMsg,
    ]);

    const okAssistant = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "inspecting runtime.ts" }],
      api: "anthropic-messages" as const,
      provider: "anthropic",
      model: "test-model",
      usage: {
        input: 50_000,
        output: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 51_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: 11,
    };
    sessionManager.appendMessage(okAssistant);
    await harness.runner.emitMessageEnd({ type: "message_end", message: okAssistant });

    const afterSuccess = harness.getScreenText();
    assert.ok(
      afterSuccess.includes(" 5% "),
      `expected footer to reflect provider-reported OptChat usage, got:\n${afterSuccess}`,
    );

    await harness.runner.emit({ type: "agent_settled", aborted: false });
    const foldCmd = harness.runner.getCommand("fold");
    assert.ok(foldCmd !== undefined, "/fold command must be registered");
    await foldCmd.handler("", harness.runner.createCommandContext());

    const afterFold = harness.getScreenText();
    assert.ok(
      !afterFold.includes(" 5% "),
      `footer must drop from pre-fold 51k after /fold, got:\n${afterFold}`,
    );
    assert.ok(afterFold.includes(" <1% "));

    await harness.runner.emitInput("read runtime.ts", undefined, "interactive");
    const before2 = await harness.runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "read runtime.ts" },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    const systemPrompt2 = before2.systemPromptOptions.customPrompt ?? "";
    harness.setSystemPrompt(systemPrompt2);
    await harness.runner.emit({ type: "agent_start" });

    const userMsg2 = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "read runtime.ts" }],
      timestamp: 12,
    };
    sessionManager.appendMessage(userMsg2);
    await harness.runner.emitMessageEnd({ type: "message_end", message: userMsg2 });
    await harness.runner.emitContext([
      { role: "system", content: systemPrompt2, timestamp: 0 },
      userMsg2,
    ]);

    const okAssistant2 = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "reading runtime.ts" }],
      api: "anthropic-messages" as const,
      provider: "anthropic",
      model: "test-model",
      usage: {
        input: 50_000,
        output: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 51_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: 13,
    };
    sessionManager.appendMessage(okAssistant2);
    await harness.runner.emitMessageEnd({ type: "message_end", message: okAssistant2 });

    const toolResult = {
      role: "toolResult" as const,
      toolCallId: "read-1",
      toolName: "read",
      content: [{ type: "text" as const, text: "r".repeat(120_000) }],
      isError: false,
      timestamp: 14,
    };
    sessionManager.appendMessage(toolResult);
    await harness.runner.emitMessageEnd({ type: "message_end", message: toolResult });

    const afterToolResult = harness.getScreenText();
    assert.ok(
      afterToolResult.includes(" 6% "),
      `footer must include trailing tool result tokens on top of OptChat usage, got:\n${afterToolResult}`,
    );

    const failedAssistant = {
      role: "assistant" as const,
      content: [],
      api: "anthropic-messages" as const,
      provider: "anthropic",
      model: "test-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error" as const,
      errorMessage: "UND_ERR_BODY_TIMEOUT",
      timestamp: 15,
    };
    const failedId = sessionManager.appendMessage(failedAssistant);
    await harness.runner.emitMessageEnd({ type: "message_end", message: failedAssistant });
    sessionManager.appendContextEdit(failedId, null);

    const rawPiUsage = harness.session.getContextUsage();
    assert.ok(
      rawPiUsage !== undefined && rawPiUsage.tokens !== null && rawPiUsage.tokens > 1_400_000,
      `expected Pi raw usage to blow up past 1.4M after context_edit, got ${JSON.stringify(rawPiUsage)}`,
    );

    const afterTimeout = harness.getScreenText();
    assert.ok(
      afterTimeout.includes(" 6% "),
      `footer must stay at OptChat context after failed request context_edit, got:\n${afterTimeout}`,
    );
    assert.ok(
      !afterTimeout.includes("100%") && !afterTimeout.includes("150%"),
      `footer must not show raw Pi history blowup, got:\n${afterTimeout}`,
    );

    await harness.shutdown();
    harness = undefined;

    resumed = await createFooterHarness({
      dir,
      agentDir,
      sessionManager,
      extensions,
    });
    await resumed.runner.emit({ type: "session_start", reason: "resume" });

    const afterResume = resumed.getScreenText();
    assert.ok(
      !afterResume.includes("100%") && !afterResume.includes("150%"),
      `resumed footer after trailing context_edit must not show raw Pi blowup, got:\n${afterResume}`,
    );
    assert.ok(afterResume.includes(" <1% "));
  } finally {
    if (harness !== undefined) await harness.shutdown();
    if (resumed !== undefined) await resumed.shutdown();
    if (prevConfig === undefined) delete process.env["YPI_OPTCHAT_CONFIG"];
    else process.env["YPI_OPTCHAT_CONFIG"] = prevConfig;
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("footer still renders Pi context usage when OptChat is not active", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ctx-plain-"));
  const agentDir = join(dir, "agent");
  const prevCalm = process.env["YPI_CALM_FILE"];
  process.env["YPI_CALM_FILE"] = join(dir, "calm.json");

  initTheme("dark");
  const sessionManager = SessionManager.inMemory(dir);
  sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "plain pi prompt" }],
    timestamp: 1,
  });
  sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "plain pi reply" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 120_000,
      output: 5000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 125_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  });

  let harness: Awaited<ReturnType<typeof createFooterHarness>> | undefined;
  try {
    harness = await createFooterHarness({
      dir,
      agentDir,
      sessionManager,
      extensions: [join(ROOT, "src", "tui.ts")],
    });
    await harness.runner.emit({ type: "session_start", reason: "startup" });

    const rendered = harness.getScreenText();
    assert.ok(
      rendered.includes(" 13% "),
      `plain Pi footer must preserve Pi getContextUsage(), got:\n${rendered}`,
    );
  } finally {
    if (harness !== undefined) await harness.shutdown();
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a long turn folds on the provider's real token count before it reaches the model's context limit", async () => {
  const dir = mkdtempSync("/tmp/ypi-lim-");
  const configPath = join(dir, "optchat.json");
  writeFileSync(configPath, JSON.stringify({ memoryHome: join(dir, "m") }));
  const prevConfig = process.env["YPI_OPTCHAT_CONFIG"];
  const prevCalm = process.env["YPI_CALM_FILE"];
  process.env["YPI_OPTCHAT_CONFIG"] = configPath;
  process.env["YPI_CALM_FILE"] = join(dir, "calm.json");
  initTheme("dark");
  const sessionManager = SessionManager.create(dir, join(dir, "s"));
  let harness: Awaited<ReturnType<typeof createFooterHarness>> | undefined;
  try {
    harness = await createFooterHarness({
      dir,
      agentDir: join(dir, "a"),
      sessionManager,
      extensions: [join(ROOT, "src", "optchat.ts"), join(ROOT, "src", "tui.ts")],
    });
    const { runner } = harness;
    await runner.emit({ type: "session_start", reason: "startup" });
    await runner.emitInput("go", undefined, "interactive");
    const before = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "go" },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    const systemPrompt = before.systemPromptOptions.customPrompt ?? "";
    harness.setSystemPrompt(systemPrompt);
    await runner.emit({ type: "agent_start" });

    const task = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "go" }],
      timestamp: 10,
    };
    const system = { role: "system" as const, content: systemPrompt, timestamp: 0 };
    sessionManager.appendMessage(task);
    await runner.emitMessageEnd({ type: "message_end", message: task });
    await runner.emitContext([system, task]);

    const reply = async (text: string, totalTokens: number): Promise<string> => {
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text }],
        api: "anthropic-messages" as const,
        provider: "anthropic",
        model: "test-model",
        usage: {
          input: totalTokens,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop" as const,
        timestamp: 11,
      };
      sessionManager.appendMessage(message);
      await runner.emitMessageEnd({ type: "message_end", message });
      return JSON.stringify(await runner.emitContext([system, task, message]));
    };

    const early = "early step ".repeat(30);
    await reply(early, 600_000);
    const roomy = await reply("b", 900_000);
    assert.ok(
      roomy.includes(`"text":"${early}"`),
      "900k of a 1M window still fits, so nothing folds",
    );

    const earlyCompaction = await runner.emit({
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "",
        messagesToSummarize: [],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 900_000,
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: { enabled: true, reserveTokens: 131_072, keepRecentTokens: 20_000 },
      },
      branchEntries: sessionManager.getBranch(),
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    });
    assert.equal(earlyCompaction?.cancel, true);
    const uninterrupted = await reply("still here", 910_000);
    assert.ok(
      uninterrupted.includes(`"text":"${early}"`),
      "Pi's own compaction threshold does not touch a turn in progress",
    );
    assert.equal(
      SettingsManager.inMemory({
        compaction: { reserveTokens: 131_072 },
      }).getCompactionSettings().reserveTokens,
      0,
      "Pi leaves the threshold to OptChat",
    );

    const folded = await reply("c", 975_000);
    assert.equal(folded.includes(`"text":"${early}"`), false, "the early step moved into memory");
    assert.ok(folded.includes('"text":"c"'), "the latest step stays word for word");

    await reply("later step", 300_000);
    await runner.getCommand("fold")?.handler("", runner.createCommandContext());
    const foldedByHand = await reply("d", 310_000);
    assert.ok(foldedByHand.includes("go"), "folding by hand mid-turn keeps the task");
    assert.equal(foldedByHand.includes('"text":"later step"'), false);
    assert.ok(foldedByHand.includes('"text":"d"'));
    assert.ok(harness.getScreenText().includes(" <1% "), harness.getScreenText());
    assert.deepEqual(harness.errorNotifications, []);
  } finally {
    if (harness !== undefined) await harness.shutdown();
    if (prevConfig === undefined) delete process.env["YPI_OPTCHAT_CONFIG"];
    else process.env["YPI_OPTCHAT_CONFIG"] = prevConfig;
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});
