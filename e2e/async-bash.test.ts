import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve as resolvePath } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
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
  Theme,
  type ExtensionUIContext,
  type ExtensionWidgetOptions,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager as TuiKeybindingsManager,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  type Component,
  type EditorTheme,
  type Terminal,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { OPTCHAT_COMPACTING_EVENT } from "../src/activity.ts";
import {
  AsyncBashManager,
  DEFAULT_FOREGROUND_TIMEOUT_S,
  DEFAULT_REMIND_AFTER_S,
  MAX_FOREGROUND_TIMEOUT_S,
  MAX_REMIND_AFTER_S,
  type TaskNotification,
} from "../src/async-bash-manager.ts";
import { TASKS_WIDGET_KEY } from "../src/async-bash-ui.ts";
import { NAMED_CHAT_OPENED_EVENT } from "../src/config.ts";
import { TASK_NOTIFICATION_CUSTOM_TYPE, TASK_REMINDER_CUSTOM_TYPE } from "../src/async-bash.ts";

const ROOT = resolvePath(import.meta.dirname, "..");

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TEST_MODEL: Model<"anthropic-messages"> = {
  id: "test-model",
  name: "test-model",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4096,
};

function noop(): void {
  return undefined;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  pollMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(pollMs);
  }
  assert.ok(predicate(), `condition did not become true within ${timeoutMs}ms`);
}

function extractTag(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(xml);
  assert.ok(match?.[1] !== undefined, `missing <${tag}> in:\n${xml}`);
  return match[1];
}

function extractText(
  content: readonly { readonly type: string; readonly text?: string }[],
): string {
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function buildAssistantReply(content: AssistantMessage["content"]): AssistantMessage {
  const hasToolCall = content.some((item) => item.type === "toolCall");
  return {
    role: "assistant",
    content,
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: ZERO_USAGE,
    stopReason: hasToolCall ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

function streamReply(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: "start", partial: message });
    stream.push({
      type: "done",
      reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
      message,
    });
  });
  return stream;
}

interface SentExtensionMessage {
  readonly customType: string;
  readonly content: unknown;
  readonly display: boolean;
  readonly details: unknown;
  readonly options: unknown;
}

interface EnvOverrides {
  readonly YPI_ASYNC_BASH_DIR?: string;
  readonly YPI_ASYNC_BASH_TIMEOUT_S?: string;
  readonly YPI_ASYNC_BASH_REMIND_S?: string;
}

function createDummyTheme(): Theme {
  const fg: Record<string, string> = {
    accent: "#3dffc0",
    border: "#2b3044",
    borderAccent: "#3dffc0",
    borderMuted: "#1f2230",
    success: "#3dffc0",
    error: "#ff5c7a",
    warning: "#ffb454",
    muted: "#adb4ce",
    dim: "#7d849e",
    text: "#e8eaf2",
    thinkingText: "#7d849e",
    scrollbarTrack: "#1f2230",
    scrollbarThumb: "#414761",
    searchMatchText: "#3dffc0",
    userMessageText: "#e8eaf2",
    customMessageText: "#cdd3e8",
    customMessageLabel: "#a794ff",
    toolTitle: "#cdd3e8",
    toolOutput: "#adb4ce",
    mdHeading: "#3dffc0",
    mdLink: "#6eb6ff",
    mdLinkUrl: "#7d849e",
    mdCode: "#7affe0",
    mdCodeBlock: "#cdd3e8",
    mdCodeBlockBorder: "#2b3044",
    mdQuote: "#adb4ce",
    mdQuoteBorder: "#414761",
    mdHr: "#2b3044",
    mdListBullet: "#3dffc0",
    toolDiffAdded: "#3dffc0",
    toolDiffRemoved: "#ff5c7a",
    toolDiffContext: "#adb4ce",
    syntaxComment: "#7d849e",
    syntaxKeyword: "#a794ff",
    syntaxFunction: "#6eb6ff",
    syntaxVariable: "#e8eaf2",
    syntaxString: "#7affe0",
    syntaxNumber: "#ffb454",
    syntaxType: "#5ad2f4",
    syntaxOperator: "#ff859d",
    syntaxPunctuation: "#adb4ce",
    thinkingOff: "#7d849e",
    thinkingMinimal: "#adb4ce",
    thinkingLow: "#6eb6ff",
    thinkingMedium: "#5ad2f4",
    thinkingHigh: "#a794ff",
    thinkingXhigh: "#ffb454",
    thinkingMax: "#ff5c7a",
    bashMode: "#ffb454",
  };
  const bg: Record<string, string> = {
    selectedBg: "#1c3834",
    searchMatchBg: "#1c3834",
    userMessageBg: "#181d2b",
    customMessageBg: "#0e0f15",
    toolPendingBg: "#141620",
    toolSuccessBg: "#0e0f15",
    toolErrorBg: "#2a1721",
  };
  const built: unknown = Reflect.construct(Theme, [
    fg,
    bg,
    "truecolor",
    { name: "test", appearance: "dark" },
  ]);
  assert.ok(built instanceof Theme);
  return built;
}

function extractTextFromUnknown(value: unknown): string {
  if (typeof value !== "object" || value === null || !("content" in value)) return "";
  const content: unknown = value.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content as readonly unknown[]) {
    if (
      typeof item === "object" &&
      item !== null &&
      "type" in item &&
      item.type === "text" &&
      "text" in item &&
      typeof item.text === "string"
    ) {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function messageContentString(content: unknown): string {
  return typeof content === "string" ? content : "";
}

type EditorFactoryFn = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;
type WidgetFactoryFn = (tui: TUI, theme: Theme) => Component & { readonly dispose?: () => void };
type WidgetContent = string[] | WidgetFactoryFn | undefined;

interface InteractivePanelComponent extends Component {
  readonly handleInput?: (data: string) => void;
  readonly dispose?: () => void;
}

interface InteractiveEditorComponent extends Component {
  readonly handleInput: (data: string) => void;
  readonly getText: () => string;
}

interface MountedWidget {
  readonly component: Component & { readonly dispose?: () => void };
  readonly placement: ExtensionWidgetOptions["placement"];
}

interface CustomPanelSession {
  readonly component: InteractivePanelComponent;
}

function isInteractivePanel(value: unknown): value is InteractivePanelComponent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "render") === "function"
  );
}

function isInteractiveEditor(value: unknown): value is InteractiveEditorComponent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "render") === "function" &&
    typeof Reflect.get(value, "handleInput") === "function" &&
    typeof Reflect.get(value, "getText") === "function"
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
    borderColor: (s: string) => s,
    selectList: {
      selectedPrefix: (s: string) => s,
      selectedText: (s: string) => s,
      description: (s: string) => s,
      scrollInfo: (s: string) => s,
      noMatch: (s: string) => s,
    },
  };
}

async function createExtensionHarness(
  dir: string,
  envOverrides: EnvOverrides = {},
  extraExtensionPaths: readonly string[] = [],
) {
  const prevDir = process.env["YPI_ASYNC_BASH_DIR"];
  const prevTimeout = process.env["YPI_ASYNC_BASH_TIMEOUT_S"];
  const prevRemind = process.env["YPI_ASYNC_BASH_REMIND_S"];
  process.env["YPI_CALM_FILE"] = join(dir, "ypi-calm");

  if (envOverrides.YPI_ASYNC_BASH_DIR !== undefined) {
    process.env["YPI_ASYNC_BASH_DIR"] = envOverrides.YPI_ASYNC_BASH_DIR;
  }
  if (envOverrides.YPI_ASYNC_BASH_TIMEOUT_S !== undefined) {
    process.env["YPI_ASYNC_BASH_TIMEOUT_S"] = envOverrides.YPI_ASYNC_BASH_TIMEOUT_S;
  }
  if (envOverrides.YPI_ASYNC_BASH_REMIND_S !== undefined) {
    process.env["YPI_ASYNC_BASH_REMIND_S"] = envOverrides.YPI_ASYNC_BASH_REMIND_S;
  }

  const eventBus = createEventBus();
  const loaded = await discoverAndLoadExtensions(
    [join(ROOT, "src", "async-bash.ts"), ...extraExtensionPaths],
    dir,
    join(dir, "agent"),
    eventBus,
  );
  assert.deepEqual(loaded.errors, []);

  if (prevDir === undefined) delete process.env["YPI_ASYNC_BASH_DIR"];
  else process.env["YPI_ASYNC_BASH_DIR"] = prevDir;
  if (prevTimeout === undefined) delete process.env["YPI_ASYNC_BASH_TIMEOUT_S"];
  else process.env["YPI_ASYNC_BASH_TIMEOUT_S"] = prevTimeout;
  if (prevRemind === undefined) delete process.env["YPI_ASYNC_BASH_REMIND_S"];
  else process.env["YPI_ASYNC_BASH_REMIND_S"] = prevRemind;

  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
  const modelRegistry = new ModelRegistry(modelRuntime);
  const sessionManager = SessionManager.inMemory(dir);
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    dir,
    sessionManager,
    modelRegistry,
  );

  const sentMessages: SentExtensionMessage[] = [];
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, MountedWidget>();
  const notifications: string[] = [];
  const terminalInputListeners = new Set<Parameters<ExtensionUIContext["onTerminalInput"]>[0]>();
  let editorFactory: EditorFactoryFn | undefined;
  let headerComponent: Component | undefined;
  let toolsExpanded = true;
  let activePanel: CustomPanelSession | undefined;
  const fakeTui: TUI = new TuiMainScreen(createHeadlessTerminal());
  const keybindings = new TuiKeybindingsManager(TUI_KEYBINDINGS);

  runner.bindCore(
    {
      sendMessage(message, options) {
        sentMessages.push({
          customType: message.customType,
          content: message.content,
          display: message.display,
          details: message.details,
          options,
        });
      },
      sendUserMessage: noop,
      appendEntry: noop,
      setSessionName: noop,
      getSessionName: () => undefined,
      setLabel: noop,
      getActiveTools: () => ["bash", "task"],
      getAllTools: () => [],
      setActiveTools: noop,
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
      getSystemPrompt: () => "",
      getSystemPromptOptions: () => ({
        selectedTools: [],
        cwd: dir,
        contextFiles: [],
        skills: [],
      }),
      executeTool: () => Promise.reject(new Error("not used")),
      getCallableTools: () => [],
    },
  );

  initTheme("dark");
  const dummyTheme = createDummyTheme();
  const ui: ExtensionUIContext = {
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify(message: string) {
      notifications.push(message);
    },
    onTerminalInput(handler) {
      terminalInputListeners.add(handler);
      return () => {
        terminalInputListeners.delete(handler);
      };
    },
    setStatus(key: string, text: string | undefined) {
      statuses.set(key, text);
    },
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget(key: string, content: WidgetContent, options?: ExtensionWidgetOptions) {
      const prev = widgets.get(key);
      prev?.component.dispose?.();
      if (content === undefined) {
        widgets.delete(key);
        return;
      }
      if (typeof content === "function") {
        const component = content(fakeTui, dummyTheme);
        widgets.set(key, { component, placement: options?.placement });
      }
    },
    setFooter: noop,
    setHeader(factory) {
      headerComponent = factory === undefined ? undefined : factory(fakeTui, dummyTheme);
    },
    setTitle: noop,
    custom<T>(
      factory: (
        tui: TUI,
        theme: Theme,
        kb: KeybindingsManager,
        done: (result: T) => void,
      ) =>
        | (Component & { readonly dispose?: () => void })
        | Promise<Component & { readonly dispose?: () => void }>,
    ): Promise<T> {
      return new Promise<T>((resolve) => {
        let comp: InteractivePanelComponent | undefined;
        const done = (result: T): void => {
          comp?.dispose?.();
          activePanel = undefined;
          resolve(result);
        };
        const created: unknown = Reflect.apply(factory, undefined, [
          fakeTui,
          dummyTheme,
          keybindings,
          done,
        ]);
        void Promise.resolve(created).then((resolved) => {
          if (isInteractivePanel(resolved)) {
            comp = resolved;
            activePanel = { component: comp };
          }
          return undefined;
        });
      });
    },
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: () => Promise.resolve(undefined),
    addAutocompleteProvider: noop,
    setEditorComponent(factory: EditorFactoryFn | undefined) {
      editorFactory = factory;
    },
    getEditorComponent: () => editorFactory,
    theme: dummyTheme,
    getAllThemes: () => [],
    getTheme: () => dummyTheme,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => toolsExpanded,
    setToolsExpanded(expanded: boolean) {
      toolsExpanded = expanded;
    },
  };
  runner.setUIContext(ui, "tui");
  await runner.emit({ type: "session_start", reason: "startup" });

  const bashTool = runner.getToolDefinition("bash");
  const taskTool = runner.getToolDefinition("task");
  assert.ok(bashTool !== undefined, "bash tool must be registered");
  assert.ok(taskTool !== undefined, "task tool must be registered");

  const toolCtx = {
    ...runner.createContext(),
    cwd: dir,
    tools: [],
    executeTool: () => Promise.reject(new Error("not used")),
  };

  return {
    runner,
    eventBus,
    sentMessages,
    statuses,
    widgets,
    notifications,
    dummyTheme,
    fakeTui,
    keybindings,
    bashTool,
    terminalInputListeners,
    getToolsExpanded: () => toolsExpanded,
    getHeaderText(width = 100): string {
      if (headerComponent === undefined) return "";
      return headerComponent
        .render(width)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
    },
    getEditorFactory: () => editorFactory,
    getActivePanel: () => activePanel,
    renderTasksWidget(width = 100): string | undefined {
      const mounted = widgets.get(TASKS_WIDGET_KEY);
      if (mounted === undefined) return undefined;
      return mounted.component
        .render(width)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
    },
    executeBash(
      params: {
        readonly command: string;
        readonly title?: string;
        readonly timeout?: number;
        readonly run_in_background?: boolean;
        readonly remind_after?: number | null;
      },
      signal?: AbortSignal,
      onUpdate?: (partial: unknown) => void,
    ) {
      return bashTool.execute("call-bash", params, signal, onUpdate, toolCtx);
    },
    executeTask(params: {
      readonly action: "list" | "stop" | "remind";
      readonly id?: string;
      readonly remind_after?: number | null;
    }) {
      return taskTool.execute("call-task", params, undefined, undefined, toolCtx);
    },
  };
}

void test("short foreground bash commands complete synchronously with streaming and exit codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-sync-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir });
  try {
    assert.equal(DEFAULT_FOREGROUND_TIMEOUT_S, 30);
    assert.equal(MAX_FOREGROUND_TIMEOUT_S, 600);
    assert.equal(DEFAULT_REMIND_AFTER_S, 1800);
    assert.equal(MAX_REMIND_AFTER_S, 86_400);

    const updates: string[] = [];
    const ok = await harness.executeBash(
      { command: String.raw`printf 'hello\n'; printf 'world\n'` },
      undefined,
      (partial) => {
        const text = extractTextFromUnknown(partial);
        if (text.length > 0) updates.push(text);
      },
    );
    assert.equal(ok.isError, undefined);
    assert.ok(extractText(ok.content).includes("hello\nworld"));
    assert.ok(updates.length > 0, "must stream partial foreground updates");

    const failed = await harness.executeBash({ command: String.raw`printf 'bad\n' >&2; exit 7` });
    assert.equal(failed.isError, true);
    assert.ok(extractText(failed.content).includes("bad"));
    assert.ok(extractText(failed.content).includes("Command exited with code 7"));

    await assert.rejects(
      harness.executeBash({ command: "echo nope", timeout: 601 }),
      /maximum is 600/u,
    );
    await assert.rejects(
      harness.executeBash({ command: "echo nope", timeout: 0 }),
      /positive finite/u,
    );
    await assert.rejects(
      harness.executeBash({ command: "echo nope", remind_after: 86_401 }),
      /maximum is 86400/u,
    );

    assert.equal(harness.sentMessages.length, 0, "sync commands must not emit notifications");
    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("foreground timeout auto-backgrounds without interrupting the process and notifies on completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-timeout-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, {
    YPI_ASYNC_BASH_DIR: outputDir,
    YPI_ASYNC_BASH_TIMEOUT_S: "0.25",
  });
  try {
    const result = await harness.executeBash({
      command: "echo before-timeout; sleep 0.6; echo after-timeout",
      remind_after: null,
    });
    const xml = extractText(result.content);
    assert.ok(xml.includes("<task-backgrounded>"));
    assert.equal(extractTag(xml, "reason"), "timeout");
    const taskId = extractTag(xml, "id");
    const outputFile = extractTag(xml, "output_file");
    assert.equal(extractTag(xml, "remind_after"), "disabled");
    assert.equal(
      harness.widgets.get(TASKS_WIDGET_KEY),
      undefined,
      "a command moved aside by its timeout stays out of the strip",
    );

    await waitForCondition(() => harness.sentMessages.length === 1);
    const notif = harness.sentMessages[0];
    assert.ok(notif !== undefined);
    assert.equal(notif.customType, TASK_NOTIFICATION_CUSTOM_TYPE);
    assert.deepEqual(notif.options, { triggerTurn: true, deliverAs: "followUp" });
    const notifXml = String(notif.content);
    assert.equal(extractTag(notifXml, "id"), taskId);
    assert.equal(extractTag(notifXml, "status"), "completed");
    assert.equal(extractTag(notifXml, "exit_code"), "0");
    assert.ok(extractTag(notifXml, "output_tail").includes("after-timeout"));

    const fullLog = readFileSync(outputFile, "utf8");
    assert.ok(fullLog.includes("before-timeout"));
    assert.ok(fullLog.includes("after-timeout"));
    assert.equal(harness.widgets.get(TASKS_WIDGET_KEY), undefined);

    const longerOk = await harness.executeBash({
      command: "sleep 0.4; echo finished-within-override",
      timeout: 2,
    });
    assert.ok(extractText(longerOk.content).includes("finished-within-override"));
    assert.equal(
      extractText(longerOk.content).includes("<task-backgrounded>"),
      false,
      "model-specified foreground timeout override must keep command in foreground",
    );

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("explicit background execution, failure notification, concurrent tasks, and /tasks management", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-explicit-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir });
  try {
    const r1 = await harness.executeBash({
      command: "sleep 0.2; echo bg-one",
      run_in_background: true,
      remind_after: null,
    });
    const r2 = await harness.executeBash({
      command: "sleep 0.25; echo bg-two-err >&2; exit 4",
      run_in_background: true,
      remind_after: null,
    });
    const r3 = await harness.executeBash({
      command: "sleep 30",
      run_in_background: true,
      remind_after: null,
    });

    const id1 = extractTag(extractText(r1.content), "id");
    const id2 = extractTag(extractText(r2.content), "id");
    const id3 = extractTag(extractText(r3.content), "id");
    assert.equal(extractTag(extractText(r1.content), "reason"), "explicit");
    const widgetText = harness.renderTasksWidget();
    assert.equal(widgetText?.match(/sleep/gu)?.length, 3, "every running job gets its own chip");

    const listed = await harness.executeTask({ action: "list" });
    const listText = extractText(listed.content);
    assert.ok(listText.includes(id1));
    assert.ok(listText.includes(id2));
    assert.ok(listText.includes(id3));

    await waitForCondition(() => harness.sentMessages.length === 2);
    const byId = new Map<string, string>();
    for (const msg of harness.sentMessages) {
      const xml = String(msg.content);
      byId.set(extractTag(xml, "id"), xml);
    }
    assert.equal(extractTag(byId.get(id1) ?? "", "status"), "completed");
    assert.equal(extractTag(byId.get(id1) ?? "", "exit_code"), "0");
    assert.equal(extractTag(byId.get(id2) ?? "", "status"), "failed");
    assert.equal(extractTag(byId.get(id2) ?? "", "exit_code"), "4");
    assert.ok(extractTag(byId.get(id2) ?? "", "output_tail").includes("bg-two-err"));

    const tasksCmd = harness.runner.getCommand("tasks");
    assert.ok(tasksCmd !== undefined, "/tasks command must be registered");
    const panelPromise = tasksCmd.handler("", harness.runner.createCommandContext());
    await waitForCondition(() => harness.getActivePanel() !== undefined);
    const panel = harness.getActivePanel();
    assert.ok(panel !== undefined);

    const renderedList = panel.component
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(renderedList.includes("tasks"));
    assert.ok(renderedList.includes("sleep 30"));
    assert.equal(harness.widgets.get(TASKS_WIDGET_KEY), undefined);

    panel.component.handleInput?.("k");
    const renderedConfirm = panel.component
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(renderedConfirm.includes("k again to stop"));

    panel.component.handleInput?.("k");
    const renderedStopped = panel.component
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(renderedStopped.includes(`Stopped task ${id3}`));

    panel.component.handleInput?.("\u001B");
    await panelPromise;

    await delay(150);
    assert.equal(
      harness.sentMessages.length,
      2,
      "explicitly stopped task must not emit a completion notification",
    );
    assert.equal(harness.widgets.get(TASKS_WIDGET_KEY), undefined);

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("recurring reminders repeat, update, disable, never terminate the process, and stop on completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-remind-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir });
  try {
    const started = await harness.executeBash({
      command: "echo step-1; sleep 0.4; echo step-2; sleep 0.8; echo step-done",
      run_in_background: true,
      remind_after: 0.15,
    });
    const taskId = extractTag(extractText(started.content), "id");

    await waitForCondition(
      () =>
        harness.sentMessages.filter((m) => m.customType === TASK_REMINDER_CUSTOM_TYPE).length >= 2,
      3000,
    );
    const firstReminder = harness.sentMessages.find(
      (m) => m.customType === TASK_REMINDER_CUSTOM_TYPE,
    );
    const firstReminderXml = messageContentString(firstReminder?.content);
    assert.equal(extractTag(firstReminderXml, "id"), taskId);
    assert.ok(extractTag(firstReminderXml, "output_tail").includes("step-1"));
    assert.equal(extractTag(firstReminderXml, "next_reminder"), "0.15s");

    const updated = await harness.executeTask({
      action: "remind",
      id: taskId,
      remind_after: 0.2,
    });
    assert.ok(extractText(updated.content).includes("0.2s"));

    const disabled = await harness.executeTask({
      action: "remind",
      id: taskId,
      remind_after: null,
    });
    assert.ok(extractText(disabled.content).includes("Disabled reminders"));
    const reminderCountWhenDisabled = harness.sentMessages.filter(
      (m) => m.customType === TASK_REMINDER_CUSTOM_TYPE,
    ).length;

    await waitForCondition(
      () => harness.sentMessages.some((m) => m.customType === TASK_NOTIFICATION_CUSTOM_TYPE),
      4000,
    );
    const reminderCountAfterCompletion = harness.sentMessages.filter(
      (m) => m.customType === TASK_REMINDER_CUSTOM_TYPE,
    ).length;
    assert.equal(
      reminderCountAfterCompletion,
      reminderCountWhenDisabled,
      "disabling reminders and completion must prevent any further reminders",
    );

    const completion = harness.sentMessages.find(
      (m) => m.customType === TASK_NOTIFICATION_CUSTOM_TYPE,
    );
    assert.ok(completion !== undefined);
    assert.equal(extractTag(String(completion.content), "status"), "completed");
    assert.ok(extractTag(String(completion.content), "output_tail").includes("step-done"));

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("explicit cancellation and shutdown kill entire process trees without stray notifications", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-kill-"));
  const outputDir = join(dir, "tasks");
  const childPidFile = join(dir, "child.pid");
  const bgChildPidFile = join(dir, "bg-child.pid");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir });
  try {
    const controller = new AbortController();
    const fgPromise = harness.executeBash(
      {
        command: `sleep 60 & echo $! > "${childPidFile}"; wait`,
        timeout: 30,
      },
      controller.signal,
    );

    await waitForCondition(
      () => existsSync(childPidFile) && readFileSync(childPidFile, "utf8").trim().length > 0,
    );
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    assert.ok(Number.isInteger(childPid) && isPidAlive(childPid));

    controller.abort();
    await assert.rejects(fgPromise, /Command aborted/u);
    await waitForCondition(() => !isPidAlive(childPid));

    await harness.executeBash({
      command: `sleep 60 & echo $! > "${bgChildPidFile}"; wait`,
      run_in_background: true,
      remind_after: 0.2,
    });
    await waitForCondition(
      () => existsSync(bgChildPidFile) && readFileSync(bgChildPidFile, "utf8").trim().length > 0,
    );
    const bgChildPid = Number(readFileSync(bgChildPidFile, "utf8").trim());
    assert.ok(Number.isInteger(bgChildPid) && isPidAlive(bgChildPid));

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
    await waitForCondition(() => !isPidAlive(bgChildPid));
    await delay(250);
    assert.equal(harness.sentMessages.length, 0, "shutdown must suppress all notifications");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("automated notifications do not trigger foreground auto-backgrounding and defer cleanly during compaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-compact-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir });
  try {
    const fgPromise = harness.executeBash({
      command: "sleep 0.35; echo fg-stayed-foreground",
      timeout: 5,
    });
    await delay(80);
    await harness.runner.emitInput("automated message", undefined, "extension");
    const fgResult = await fgPromise;
    assert.ok(extractText(fgResult.content).includes("fg-stayed-foreground"));
    assert.equal(
      extractText(fgResult.content).includes("<task-backgrounded>"),
      false,
      "extension-sourced input must never background a foreground bash command",
    );

    harness.eventBus.emit(OPTCHAT_COMPACTING_EVENT, { active: true });
    await harness.executeBash({
      command: "echo c1; sleep 0.25; echo c-done",
      run_in_background: true,
      remind_after: 0.08,
    });

    await delay(450);
    assert.equal(
      harness.sentMessages.length,
      0,
      "notifications must defer while compaction is active",
    );

    harness.eventBus.emit(OPTCHAT_COMPACTING_EVENT, { active: false });
    assert.equal(
      harness.sentMessages.length,
      1,
      "stale reminders queued before completion during compaction must be dropped",
    );
    assert.equal(harness.sentMessages[0]?.customType, TASK_NOTIFICATION_CUSTOM_TYPE);
    assert.equal(extractTag(String(harness.sentMessages[0]?.content), "status"), "completed");

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("AgentSession user steer auto-backgrounds foreground bash, delivers steer once immediately, and wakes idle agent on completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-session-"));
  const agentDir = join(dir, "agent");
  const outputDir = join(dir, "tasks");
  const prevDir = process.env["YPI_ASYNC_BASH_DIR"];
  process.env["YPI_ASYNC_BASH_DIR"] = outputDir;

  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [join(ROOT, "src", "async-bash.ts")],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
  await modelRuntime.setRuntimeApiKey(TEST_MODEL.provider, "test-key");
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
  });
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir,
    modelRuntime,
    model: TEST_MODEL,
    thinkingLevel: "off",
    settingsManager,
    sessionManager: SessionManager.inMemory(dir),
    resourceLoader,
  });

  const observedContexts: Context[] = [];
  let turnIndex = 0;

  session.agent.streamFunction = (_model, context: Context) => {
    observedContexts.push(context);
    turnIndex += 1;
    if (turnIndex === 1) {
      return streamReply(
        buildAssistantReply([
          {
            type: "toolCall",
            id: "bash-long-1",
            name: "bash",
            arguments: {
              command: "echo started-bg; sleep 1.2; echo finished-bg",
              timeout: 30,
              remind_after: null,
            },
          },
        ]),
      );
    }
    if (turnIndex === 2) {
      return streamReply(
        buildAssistantReply([{ type: "text", text: "Handled your steer immediately." }]),
      );
    }
    return streamReply(
      buildAssistantReply([{ type: "text", text: "Noted background completion." }]),
    );
  };

  try {
    const promptStartedAt = Date.now();
    const firstPrompt = session.prompt("run the slow command");

    await waitForCondition(() => turnIndex === 1);
    await delay(120);

    const steerStartedAt = Date.now();
    await session.steer("actually switch focus right now");
    await firstPrompt;
    const steerElapsedMs = Date.now() - steerStartedAt;

    assert.equal(turnIndex, 2, "agent must handle the steer turn immediately");
    assert.ok(
      steerElapsedMs < 800,
      `steer must be processed without waiting for the 1.2s bash command (took ${steerElapsedMs}ms)`,
    );

    const secondContext = observedContexts[1];
    assert.ok(secondContext !== undefined);
    const toolResultMsg = secondContext.messages.find((m) => m.role === "toolResult");
    assert.ok(toolResultMsg !== undefined && toolResultMsg.role === "toolResult");
    const bgXml = extractText(toolResultMsg.content);
    assert.ok(bgXml.includes("<task-backgrounded>"));
    assert.equal(extractTag(bgXml, "reason"), "user_input");

    const steerMatches = secondContext.messages.filter(
      (m) =>
        m.role === "user" &&
        typeof m.content !== "string" &&
        extractText(m.content).includes("actually switch focus right now"),
    );
    assert.equal(steerMatches.length, 1, "user steer must be delivered exactly once");

    await waitForCondition(() => turnIndex === 3, 5000);
    await session.agent.waitForIdle();
    const wakeContext = observedContexts[2];
    assert.ok(wakeContext !== undefined);
    const hasNotification = wakeContext.messages.some((m) => {
      if (m.role !== "user") return false;
      const text = typeof m.content === "string" ? m.content : extractText(m.content);
      return (
        text.includes("<task-notification>") &&
        text.includes("<status>completed</status>") &&
        text.includes("finished-bg")
      );
    });
    assert.ok(hasNotification, "idle agent must wake up with <task-notification>");
    assert.ok(Date.now() - promptStartedAt >= 1000);
  } finally {
    session.dispose();
    if (prevDir === undefined) delete process.env["YPI_ASYNC_BASH_DIR"];
    else process.env["YPI_ASYNC_BASH_DIR"] = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("lifecycle race conditions never double-notify or leak state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-races-"));
  const outputDir = join(dir, "tasks");
  const notifications: TaskNotification[] = [];
  const manager = new AsyncBashManager({
    outputDir,
    onNotification(notification) {
      notifications.push(notification);
    },
  });

  try {
    const raceTimeout = await manager.run({
      command: "sleep 0.05; echo fast-race",
      cwd: dir,
      env: process.env,
      timeout: 0.05,
      remindAfter: null,
    });
    if (raceTimeout.kind === "backgrounded") {
      await waitForCondition(() =>
        notifications.some((n) => n.kind === "completion" && n.task.id === raceTimeout.task.id),
      );
      const count = notifications.filter(
        (n) => n.kind === "completion" && n.task.id === raceTimeout.task.id,
      ).length;
      assert.equal(count, 1, "backgrounded task must emit at most one completion notification");
    } else {
      assert.ok(raceTimeout.text.includes("fast-race"));
    }

    const stopRace = await manager.run({
      command: "sleep 0.08; echo stop-race",
      cwd: dir,
      env: process.env,
      runInBackground: true,
      remindAfter: 0.05,
    });
    assert.equal(stopRace.kind, "backgrounded");
    manager.stopTask(stopRace.task.id);
    await delay(200);
    const stopNotifs = notifications.filter(
      (n) => n.kind === "completion" && n.task.id === stopRace.task.id,
    );
    assert.equal(stopNotifs.length, 0, "stopped task must never emit completion notification");

    const fgUserRace = manager.run({
      command: "sleep 0.12; echo user-race",
      cwd: dir,
      env: process.env,
      timeout: 5,
      remindAfter: null,
    });
    await delay(40);
    manager.backgroundForegroundTasks("user_input");
    const fgUserRes = await fgUserRace;
    assert.equal(fgUserRes.kind, "backgrounded");
    assert.equal(fgUserRes.reason, "user_input");
    await waitForCondition(() =>
      notifications.some((n) => n.kind === "completion" && n.task.id === fgUserRes.task.id),
    );
    assert.equal(
      notifications.filter((n) => n.kind === "completion" && n.task.id === fgUserRes.task.id)
        .length,
      1,
    );
  } finally {
    manager.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("Claude Code-style TUI shows below-editor strip, live output panel via down arrow, ctrl+b backgrounding, and subtle chat indication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-ui-"));
  const outputDir = join(dir, "tasks");
  const harness = await createExtensionHarness(dir, { YPI_ASYNC_BASH_DIR: outputDir }, [
    join(ROOT, "src", "tui.ts"),
  ]);
  try {
    const editorFactory = harness.getEditorFactory();
    assert.ok(editorFactory !== undefined, "tui.ts must install custom editor");
    const rawEditor: unknown = Reflect.apply(editorFactory, undefined, [
      harness.fakeTui,
      createEditorTheme(),
      harness.keybindings,
    ]);
    assert.ok(isInteractiveEditor(rawEditor), "editor must be interactive");
    const editor = rawEditor;

    assert.equal(harness.getToolsExpanded(), false, "session_start must force tools collapsed");
    const headerText = harness.getHeaderText(100);
    assert.equal(headerText.includes("ctrl+o"), false, "header must not advertise ctrl+o");

    let ctrlOConsumed = false;
    for (const listener of harness.terminalInputListeners) {
      if (listener("\u000F")?.consume === true) ctrlOConsumed = true;
    }
    assert.equal(ctrlOConsumed, true, "onTerminalInput must swallow ctrl+o");
    let kittyCtrlOConsumed = false;
    for (const listener of harness.terminalInputListeners) {
      if (listener("\u001B[111;5u")?.consume === true) kittyCtrlOConsumed = true;
    }
    assert.equal(kittyCtrlOConsumed, true, "onTerminalInput must swallow Kitty ctrl+o");

    const bgRes = await harness.executeBash({
      command:
        "echo live-line-alpha; sleep 0.12; echo live-line-beta; sleep 0.12; echo live-line-gamma; sleep 30",
      run_in_background: true,
      remind_after: null,
    });
    const bgId = extractTag(extractText(bgRes.content), "id");

    await waitForCondition(() => {
      const text = harness.renderTasksWidget(100);
      return text !== undefined && text.includes("live-line");
    });
    const widgetLine = harness.renderTasksWidget(100);
    assert.ok(widgetLine !== undefined);
    assert.equal(widgetLine.includes(bgId), false, "raw task ids stay out of the strip");

    const toolRenderers = harness.runner.resolveToolRenderers("bash", () => ({
      ...(harness.bashTool.renderCall !== undefined
        ? { renderCall: harness.bashTool.renderCall }
        : {}),
      ...(harness.bashTool.renderResult !== undefined
        ? { renderResult: harness.bashTool.renderResult }
        : {}),
    }));
    assert.ok(toolRenderers?.renderCall !== undefined);
    assert.ok(toolRenderers.renderResult !== undefined);

    const sharedState: Record<string, unknown> = {};
    const renderCtx = {
      args: {
        command:
          "echo live-line-alpha; sleep 0.12; echo live-line-beta; sleep 0.12; echo live-line-gamma; sleep 30",
        run_in_background: true,
      },
      toolCallId: "tc-bg-1",
      invalidate: noop,
      lastComponent: undefined,
      state: sharedState,
      cwd: dir,
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: 12,
      outputPad: 0,
      keyText: () => "",
      keyHint: () => "",
    };
    const callComp = toolRenderers.renderCall(renderCtx.args, harness.dummyTheme, renderCtx);
    toolRenderers.renderResult(
      bgRes,
      { expanded: false, isPartial: false },
      harness.dummyTheme,
      renderCtx,
    );
    const collapsedRow = callComp
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(collapsedRow.includes("↳"), `expected subtle ↳ glyph, got: ${collapsedRow}`);
    assert.equal(collapsedRow.includes(bgId), false, "raw task ids stay out of the chat");
    assert.equal(collapsedRow.includes("lines"), false);
    assert.equal(collapsedRow.includes("<task-backgrounded>"), false);

    assert.equal(harness.widgets.get(TASKS_WIDGET_KEY)?.placement, "belowEditor");
    editor.handleInput("\u001B[B");
    const selectedStrip = harness.renderTasksWidget(100);
    assert.ok(selectedStrip !== undefined);
    assert.ok(selectedStrip.includes("⏎"), `down arrow must select bottom strip: ${selectedStrip}`);
    assert.equal(
      harness.getActivePanel(),
      undefined,
      "first down arrow selects bar before opening",
    );

    editor.handleInput("\u001B[A");
    const unselectedStrip = harness.renderTasksWidget(100);
    assert.ok(unselectedStrip !== undefined);
    assert.equal(unselectedStrip.includes("⏎"), false, "up arrow returns focus to prompt");

    editor.handleInput("\u001B[B");
    editor.handleInput("h");
    assert.equal(editor.getText(), "h", "typing while bar selected returns to editor seamlessly");
    assert.equal(harness.renderTasksWidget(100)?.includes("⏎"), false);
    editor.handleInput("\u007F");

    editor.handleInput("\u001B[B");
    editor.handleInput("\r");
    await waitForCondition(() => harness.getActivePanel() !== undefined);
    const panel = harness.getActivePanel();
    assert.ok(panel !== undefined);

    await waitForCondition(() => {
      const listText = panel.component
        .render(100)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
      return listText.includes("live-line-gamma") && listText.includes("●");
    });

    panel.component.handleInput?.("\r");
    const detailText = panel.component
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(detailText.includes("running"));
    assert.ok(detailText.includes("live-line-alpha"));
    assert.ok(detailText.includes("live-line-beta"));
    assert.ok(detailText.includes("live-line-gamma"));

    panel.component.handleInput?.("\u001B[D");
    const backToList = panel.component
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
    assert.ok(backToList.includes("⏎ output"));

    panel.component.handleInput?.("\u001B");
    await waitForCondition(
      () =>
        harness.getActivePanel() === undefined &&
        harness.widgets.get(TASKS_WIDGET_KEY) !== undefined,
    );

    const mountedWidget = harness.widgets.get(TASKS_WIDGET_KEY);
    assert.ok(mountedWidget !== undefined);
    const baseMouse: Omit<TuiMouseEvent, "type"> = {
      button: "left",
      x: 4,
      y: 0,
      screenX: 4,
      screenY: 28,
      width: 100,
      height: 1,
      shift: false,
      alt: false,
      ctrl: false,
    };
    const pressRes = mountedWidget.component.handleMouse?.({ ...baseMouse, type: "press" });
    assert.equal(pressRes?.handled, true, "bottom strip must handle mouse press");
    const clickRes = mountedWidget.component.handleMouse?.({ ...baseMouse, type: "click" });
    assert.equal(clickRes?.handled, true, "bottom strip must open panel on mouse click");
    await waitForCondition(() => harness.getActivePanel() !== undefined);
    const panelFromClick = harness.getActivePanel();
    assert.ok(panelFromClick !== undefined);

    panelFromClick.component.handleInput?.("k");
    panelFromClick.component.handleInput?.("k");
    panelFromClick.component.handleInput?.("\u001B");
    await waitForCondition(() => harness.getActivePanel() === undefined);
    assert.equal(harness.widgets.get(TASKS_WIDGET_KEY), undefined);

    const fgPromise = harness.executeBash({
      command: "sleep 30",
      timeout: 60,
      remind_after: null,
    });
    await delay(50);
    editor.handleInput("\u0002");
    const fgBackgrounded = await fgPromise;
    const fgXml = extractText(fgBackgrounded.content);
    assert.ok(fgXml.includes("<task-backgrounded>"));
    assert.equal(extractTag(fgXml, "reason"), "user_input");
    const fgId = extractTag(fgXml, "id");
    assert.equal(
      harness.widgets.get(TASKS_WIDGET_KEY),
      undefined,
      "a command moved aside by input stays out of the strip",
    );
    await harness.executeTask({ action: "stop", id: fgId });

    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a reopened chat shows its tasks in the strip and /tasks, and can stop them there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-reopen-"));
  const opened = { dir: join(dir, "chat"), hasUI: true, watchDigestTime: { hour: 23, minute: 59 } };
  const pidFile = join(dir, "pid");
  try {
    const before = await createExtensionHarness(dir);
    before.eventBus.emit(NAMED_CHAT_OPENED_EVENT, opened);
    const started = await before.executeBash({
      command: `echo $$ > ${pidFile}; echo still-here; sleep 60`,
      title: "long haul",
      run_in_background: true,
      remind_after: 900,
    });
    const id = extractTag(extractText(started.content), "id");
    const outputFile = extractTag(extractText(started.content), "output_file");
    assert.ok(outputFile.startsWith(join(dir, "chat", "tasks")));
    await waitForCondition(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    await before.runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.ok(isPidAlive(pid));

    const after = await createExtensionHarness(dir);
    after.eventBus.emit(NAMED_CHAT_OPENED_EVENT, opened);
    assert.match(after.renderTasksWidget(100) ?? "", /long haul/u, "the strip has it again");
    const list = await after.executeTask({ action: "list" });
    const listed = extractText(list.content);
    for (const part of [id, "remind=900s", outputFile]) assert.ok(listed.includes(part), listed);

    const command = after.runner.getCommand("tasks");
    assert.ok(command !== undefined);
    const closed = command.handler("", after.runner.createCommandContext());
    await waitForCondition(() => after.getActivePanel() !== undefined);
    const panel = after.getActivePanel()?.component;
    assert.ok(panel !== undefined);
    const screen = (): string =>
      panel
        .render(100)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
    assert.match(screen(), /long haul/u);
    panel.handleInput?.("\r");
    assert.match(screen(), /long haul · running[\s\S]*still-here/u);
    panel.handleInput?.("k");
    panel.handleInput?.("k");
    await waitForCondition(() => !isPidAlive(pid));
    assert.match(screen(), new RegExp(`Stopped task ${id}`, "u"));
    panel.handleInput?.("\u001B");
    panel.handleInput?.("\u001B");
    await closed;
    assert.equal(after.sentMessages.length, 0, "a task you stopped is not reported");
    await after.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the main chat shows scheduled entries in the strip and /tasks, and can remove them there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-ab-schedule-"));
  const saved = { ...process.env };
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["launchctl", "systemctl", "loginctl"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  process.env["HOME"] = join(dir, "home");
  process.env["PATH"] = `${bin}${delimiter}${saved["PATH"] ?? ""}`;
  delete process.env["XDG_CONFIG_HOME"];
  const memoryHome = join(dir, "optchat");
  const chatDir = join(memoryHome, "profiles", "main");
  const schedule = (...args: string[]): void => {
    const done = spawnSync(process.execPath, [join(ROOT, "src", "bin.ts"), "schedule", ...args], {
      encoding: "utf8",
      env: { ...process.env, OPTCHAT_HOME: memoryHome },
    });
    assert.equal(done.status, 0, done.stderr);
  };
  try {
    schedule("add", "tax-day", "--at", "2099-04-15 09:00", "pay the tax before noon");
    const harness = await createExtensionHarness(dir);
    harness.eventBus.emit(NAMED_CHAT_OPENED_EVENT, {
      dir: chatDir,
      hasUI: true,
      watchDigestTime: { hour: 23, minute: 59 },
    });
    assert.match(harness.renderTasksWidget(100) ?? "", /◷ tax-day in \d+d/u);
    schedule("add", "water", "--at", "07:00", "water the plants");
    await waitForCondition(() => /water/u.test(harness.renderTasksWidget(100) ?? ""));

    const command = harness.runner.getCommand("tasks");
    assert.ok(command !== undefined);
    const closed = command.handler("", harness.runner.createCommandContext());
    await waitForCondition(() => harness.getActivePanel() !== undefined);
    const panel = harness.getActivePanel()?.component;
    assert.ok(panel !== undefined);
    const screen = (): string =>
      panel
        .render(100)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
    assert.match(screen(), /◷ water +water the plants\s+\w{3} \w{3} \d+ 07:00 · in \d+/u);
    assert.match(screen(), /◷ tax-day +pay the tax before noon\s+\w{3} Apr 15 2099 09:00 · in/u);
    panel.handleInput?.("\u001B[B");
    panel.handleInput?.("\r");
    assert.match(
      screen(),
      /tax-day · scheduled[\s\S]*next \w{3} Apr 15 2099 09:00[\s\S]*once[\s\S]*pay the tax before noon/u,
    );
    panel.handleInput?.("k");
    assert.match(screen(), /k again to remove/u);
    panel.handleInput?.("k");
    assert.match(screen(), /Removed tax-day/u);
    assert.doesNotMatch(screen(), /◷ tax-day/u);
    panel.handleInput?.("\u001B");
    await closed;
    assert.doesNotMatch(harness.renderTasksWidget(100) ?? "", /tax-day/u);
    await harness.runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
