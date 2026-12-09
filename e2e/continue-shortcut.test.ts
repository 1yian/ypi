import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createEventBus,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager as TuiKeybindingsManager,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  type EditorTheme,
  type Terminal,
} from "@earendil-works/pi-tui";

const ROOT = resolvePath(import.meta.dirname, "..");

function noop(): void {
  return undefined;
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const OK_USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 120,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type EditorFactory = Parameters<ExtensionUIContext["setEditorComponent"]>[0];

interface InteractiveEditor {
  readonly setText: (text: string) => void;
  readonly getText: () => string;
  readonly handleInput: (data: string) => void;
}

function isInteractiveEditor(value: unknown): value is InteractiveEditor {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "setText") === "function" &&
    typeof Reflect.get(value, "getText") === "function" &&
    typeof Reflect.get(value, "handleInput") === "function"
  );
}

function createHeadlessTerminal(): Terminal {
  return {
    start: noop,
    stop: noop,
    drainInput: () => Promise.resolve(),
    write: noop,
    columns: 100,
    rows: 30,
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

function createEditorTheme(): EditorTheme {
  return {
    borderColor: (text) => text,
    selectList: {
      selectedPrefix: (text) => text,
      selectedText: (text) => text,
      description: (text) => text,
      scrollInfo: (text) => text,
      noMatch: (text) => text,
    },
  };
}

function messageText(messages: readonly AgentMessage[]): string {
  return messages
    .map((m) => {
      if (!("content" in m)) return "";
      if (typeof m.content === "string") return m.content;
      if (!Array.isArray(m.content)) return "";
      return m.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    })
    .join("\n---\n");
}

async function createContinueHarness(options: {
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
  const sentMessages: {
    readonly customType: string;
    readonly content: string | readonly unknown[];
    readonly display: boolean;
    readonly triggerTurn: boolean | undefined;
  }[] = [];
  const notifications: string[] = [];
  let editorFactory: EditorFactory;
  let lastSystemPrompt = "";

  runner.bindCore(
    {
      sendMessage(message, opts) {
        sentMessages.push({
          customType: message.customType,
          content: message.content,
          display: message.display,
          triggerTurn: opts?.triggerTurn,
        });
      },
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
      getModel: () => undefined,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      getSignal: () => undefined,
      abort: noop,
      shutdown: noop,
      hasPendingMessages: () => false,
      getContextUsage: () => undefined,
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
    {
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
      custom: () => Promise.reject(new Error("custom UI not used")),
      pasteToEditor: noop,
      setEditorText: noop,
      getEditorText: () => "",
      editor: () => Promise.resolve(undefined),
      addAutocompleteProvider: noop,
      setEditorComponent(factory) {
        editorFactory = factory;
      },
      getEditorComponent: () => editorFactory,
      theme,
      getAllThemes: () => [],
      getTheme: () => theme,
      setTheme: () => ({ success: true }),
      getToolsExpanded: () => false,
      setToolsExpanded: noop,
    },
    "tui",
  );

  return {
    runner,
    sentMessages,
    notifications,
    setSystemPrompt(prompt: string) {
      lastSystemPrompt = prompt;
    },
    createEditor(): InteractiveEditor {
      assert.ok(editorFactory !== undefined, "editor factory must be registered");
      const raw: unknown = Reflect.apply(editorFactory, undefined, [
        new TuiMainScreen(createHeadlessTerminal()),
        createEditorTheme(),
        new TuiKeybindingsManager(TUI_KEYBINDINGS),
      ]);
      assert.ok(isInteractiveEditor(raw), "expected interactive editor");
      return raw;
    },
  };
}

void test("plain Pi '.' shortcut resends the interrupted request as-is without adding a user or system-notice message", async () => {
  const dir = mkdtempSync("/tmp/ypi-cont-pi-");
  const prevCalm = process.env["YPI_CALM_FILE"];
  process.env["YPI_CALM_FILE"] = join(dir, "calm.json");
  initTheme("dark");

  const sessionManager = SessionManager.inMemory(dir);
  const harness = await createContinueHarness({
    dir,
    agentDir: join(dir, "a"),
    sessionManager,
    extensions: [join(ROOT, "src", "tui.ts")],
  });

  try {
    await harness.runner.emit({ type: "session_start", reason: "startup" });
    const editor = harness.createEditor();

    const userMsg: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "rewrite runtime.ts" }],
      timestamp: 1,
    };
    const toolCallAssistant: AgentMessage = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "runtime.ts" } },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: OK_USAGE,
      stopReason: "toolUse",
      timestamp: 2,
    };
    const toolResultMsg: AgentMessage = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "export const ok = true;" }],
      isError: false,
      timestamp: 3,
    };
    const abortedAssistant: AgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: ZERO_USAGE,
      stopReason: "aborted",
      timestamp: 4,
    };
    sessionManager.appendMessage(userMsg);
    sessionManager.appendMessage(toolCallAssistant);
    sessionManager.appendMessage(toolResultMsg);
    sessionManager.appendMessage(abortedAssistant);

    editor.setText(".");
    editor.handleInput("\r");

    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.customType, "ypi-continue");
    assert.equal(harness.sentMessages[0]?.content, "");

    const triggerMsg: AgentMessage = {
      role: "custom",
      customType: "ypi-continue",
      content: "",
      display: false,
      timestamp: 5,
    };
    const outgoing = await harness.runner.emitContext([
      { role: "system", content: "base prompt", timestamp: 0 },
      userMsg,
      toolCallAssistant,
      toolResultMsg,
      abortedAssistant,
      triggerMsg,
    ]);

    assert.deepEqual(
      outgoing.map((m) => m.role),
      ["system", "user", "assistant", "toolResult"],
    );
    const rendered = messageText(outgoing);
    assert.ok(rendered.includes("rewrite runtime.ts"));
    assert.ok(rendered.includes("export const ok = true;"));
    assert.equal(rendered.includes("system-notice"), false);
    assert.equal(rendered.includes("MUST resume"), false);

    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: OK_USAGE,
      stopReason: "stop",
      timestamp: 6,
    });
    editor.setText(".");
    editor.handleInput("\r");
    assert.equal(
      harness.sentMessages.length,
      1,
      "completed plain Pi turn must not send a continue message",
    );
    assert.ok(harness.notifications.includes("Nothing interrupted to continue."));

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("OptChat '.' shortcut resends the interrupted warm turn as-is and uses memory view alone after restart without system-notice", async () => {
  const dir = mkdtempSync("/tmp/ypi-cont-oc-");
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
  const extensions = [join(ROOT, "src", "optchat.ts"), join(ROOT, "src", "tui.ts")];
  const harness = await createContinueHarness({
    dir,
    agentDir: join(dir, "a"),
    sessionManager,
    extensions,
  });
  let resumed: Awaited<ReturnType<typeof createContinueHarness>> | undefined;

  try {
    await harness.runner.emit({ type: "session_start", reason: "startup" });
    const editor = harness.createEditor();

    await harness.runner.emitInput("rewrite runtime.ts", undefined, "interactive");
    const before1 = await harness.runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "rewrite runtime.ts" },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    const sysPrompt = before1.systemPromptOptions.customPrompt ?? "";
    harness.setSystemPrompt(sysPrompt);
    await harness.runner.emit({ type: "agent_start" });

    const userMsg: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "rewrite runtime.ts" }],
      timestamp: 10,
    };
    sessionManager.appendMessage(userMsg);
    await harness.runner.emitMessageEnd({ type: "message_end", message: userMsg });
    await harness.runner.emitContext([
      { role: "system", content: sysPrompt, timestamp: 0 },
      userMsg,
    ]);

    const toolCallAssistant: AgentMessage = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "runtime.ts" } },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: OK_USAGE,
      stopReason: "toolUse",
      timestamp: 11,
    };
    sessionManager.appendMessage(toolCallAssistant);
    await harness.runner.emitMessageEnd({ type: "message_end", message: toolCallAssistant });

    const toolResultMsg: AgentMessage = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "export const ok = true;" }],
      isError: false,
      timestamp: 12,
    };
    sessionManager.appendMessage(toolResultMsg);
    await harness.runner.emitMessageEnd({ type: "message_end", message: toolResultMsg });

    const abortedAssistant: AgentMessage = {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      usage: ZERO_USAGE,
      stopReason: "aborted",
      timestamp: 13,
    };
    sessionManager.appendMessage(abortedAssistant);
    await harness.runner.emitMessageEnd({ type: "message_end", message: abortedAssistant });
    await harness.runner.emit({ type: "agent_settled", aborted: true });

    editor.setText(".");
    editor.handleInput("\r");
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0]?.customType, "ypi-continue");
    assert.equal(harness.sentMessages[0]?.content, "");

    const triggerMsg: AgentMessage = {
      role: "custom",
      customType: "ypi-continue",
      content: "",
      display: false,
      timestamp: 14,
    };
    const before2 = await harness.runner.emitBeforeAgentStart(
      { messageType: "custom", message: triggerMsg },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    harness.setSystemPrompt(before2.systemPromptOptions.customPrompt ?? sysPrompt);
    await harness.runner.emit({ type: "agent_start" });
    await harness.runner.emitMessageEnd({ type: "message_end", message: triggerMsg });

    const warmOutgoing = await harness.runner.emitContext([
      { role: "system", content: sysPrompt, timestamp: 0 },
      userMsg,
      toolCallAssistant,
      toolResultMsg,
      abortedAssistant,
      triggerMsg,
    ]);

    assert.deepEqual(
      warmOutgoing.map((m) => m.role),
      ["system", "user", "assistant", "toolResult"],
    );
    const warmText = messageText(warmOutgoing);
    assert.ok(warmText.includes("rewrite runtime.ts"));
    assert.ok(warmText.includes("export const ok = true;"));
    assert.equal(warmText.includes("system-notice"), false);
    assert.equal(warmText.includes("MUST resume"), false);

    await harness.runner.emit({ type: "agent_settled", aborted: false });
    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });

    resumed = await createContinueHarness({
      dir,
      agentDir: join(dir, "a"),
      sessionManager,
      extensions,
    });
    await resumed.runner.emit({ type: "session_start", reason: "resume" });
    const resumedEditor = resumed.createEditor();
    resumedEditor.setText(".");
    resumedEditor.handleInput("\r");
    assert.equal(resumed.sentMessages.length, 1);
    assert.equal(resumed.sentMessages[0]?.content, "");

    const trigger2: AgentMessage = {
      role: "custom",
      customType: "ypi-continue",
      content: "",
      display: false,
      timestamp: 15,
    };
    const before3 = await resumed.runner.emitBeforeAgentStart(
      { messageType: "custom", message: trigger2 },
      { selectedTools: [], cwd: dir, contextFiles: [], skills: [] },
    );
    const sys3 = before3.systemPromptOptions.customPrompt ?? "";
    resumed.setSystemPrompt(sys3);
    await resumed.runner.emit({ type: "agent_start" });
    await resumed.runner.emitMessageEnd({ type: "message_end", message: trigger2 });

    const coldOutgoing = await resumed.runner.emitContext([
      { role: "system", content: sys3, timestamp: 0 },
      trigger2,
    ]);

    assert.deepEqual(
      coldOutgoing.map((m) => m.role),
      ["system", "user"],
    );
    const coldUser = coldOutgoing[1];
    assert.ok(coldUser !== undefined && coldUser.role === "user");
    assert.ok(Array.isArray(coldUser.content) && coldUser.content.length === 1);
    const coldText = messageText(coldOutgoing);
    assert.ok(coldText.includes("<chat>"));
    assert.ok(coldText.includes("rewrite runtime.ts"));
    assert.equal(coldText.includes("system-notice"), false);
    assert.equal(coldText.includes("MUST resume"), false);

    await resumed.runner.emit({ type: "agent_settled", aborted: false });
    await resumed.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    if (prevConfig === undefined) delete process.env["YPI_OPTCHAT_CONFIG"];
    else process.env["YPI_OPTCHAT_CONFIG"] = prevConfig;
    if (prevCalm === undefined) delete process.env["YPI_CALM_FILE"];
    else process.env["YPI_CALM_FILE"] = prevCalm;
    rmSync(dir, { recursive: true, force: true });
  }
});
