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
import { stripTerminalSequences, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";

const ROOT = resolvePath(import.meta.dirname, "..");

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

type FooterFactory = Parameters<ExtensionUIContext["setFooter"]>[0];

function createUiContext(
  theme: ExtensionUIContext["theme"],
  onFooter: (factory: FooterFactory) => void,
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
      errorNotifications,
    ),
    "tui",
  );

  return {
    runner,
    session,
    errorNotifications,
    getFooterText: () => renderFooter(footerFactory, theme),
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

    const afterSuccess = harness.getFooterText();
    assert.ok(
      afterSuccess.includes("51k/1.0M 5.1%"),
      `expected footer to reflect provider-reported OptChat usage, got:\n${afterSuccess}`,
    );

    const foldCmd = harness.runner.getCommand("fold");
    assert.ok(foldCmd !== undefined, "/fold command must be registered");
    await foldCmd.handler("", harness.runner.createCommandContext());

    const afterFold = harness.getFooterText();
    assert.ok(
      !afterFold.includes("51k/1.0M") && !afterFold.includes("1.5M"),
      `footer must drop from pre-fold 51k after /fold, got:\n${afterFold}`,
    );
    assert.match(afterFold, /\b(?:\d+(?:\.\d+)?k|\d+)\/1\.0M 0\.\d%/u);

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
      content: [{ type: "text" as const, text: "r".repeat(12_000) }],
      isError: false,
      timestamp: 14,
    };
    sessionManager.appendMessage(toolResult);
    await harness.runner.emitMessageEnd({ type: "message_end", message: toolResult });

    const afterToolResult = harness.getFooterText();
    assert.ok(
      afterToolResult.includes("54k/1.0M 5.4%"),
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

    const afterTimeout = harness.getFooterText();
    assert.ok(
      afterTimeout.includes("54k/1.0M 5.4%"),
      `footer must stay at OptChat context after failed request context_edit, got:\n${afterTimeout}`,
    );
    assert.ok(
      !afterTimeout.includes("1.5M") && !afterTimeout.includes("150%"),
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

    const afterResume = resumed.getFooterText();
    assert.ok(
      !afterResume.includes("1.5M") && !afterResume.includes("150%"),
      `resumed footer after trailing context_edit must not show raw Pi blowup, got:\n${afterResume}`,
    );
    assert.match(afterResume, /\b(?:\d+(?:\.\d+)?k|\d+)\/1\.0M 0\.\d%/u);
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

    const rendered = harness.getFooterText();
    assert.ok(
      rendered.includes("125k/1.0M 13%"),
      `plain Pi footer must preserve Pi getContextUsage(), got:\n${rendered}`,
    );
  } finally {
    if (harness !== undefined) await harness.shutdown();
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});
