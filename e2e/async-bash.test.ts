import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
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
} from "@earendil-works/pi-coding-agent";
import { OPTCHAT_COMPACTING_EVENT } from "../src/activity.ts";
import {
  AsyncBashManager,
  DEFAULT_FOREGROUND_TIMEOUT_S,
  DEFAULT_REMIND_AFTER_S,
  MAX_FOREGROUND_TIMEOUT_S,
  MAX_REMIND_AFTER_S,
  type TaskNotification,
} from "../src/async-bash-manager.ts";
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

async function createExtensionHarness(dir: string, envOverrides: EnvOverrides = {}) {
  const prevDir = process.env["YPI_ASYNC_BASH_DIR"];
  const prevTimeout = process.env["YPI_ASYNC_BASH_TIMEOUT_S"];
  const prevRemind = process.env["YPI_ASYNC_BASH_REMIND_S"];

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
    [join(ROOT, "src", "async-bash.ts")],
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
  const notifications: string[] = [];
  let selectQueue: (string | undefined)[] = [];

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
    select: () => Promise.resolve(selectQueue.shift()),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    notify(message: string) {
      notifications.push(message);
    },
    onTerminalInput: () => noop,
    setStatus(key: string, text: string | undefined) {
      statuses.set(key, text);
    },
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
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: dummyTheme,
    getAllThemes: () => [],
    getTheme: () => dummyTheme,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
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
    notifications,
    setSelectQueue(items: (string | undefined)[]) {
      selectQueue = [...items];
    },
    executeBash(
      params: {
        readonly command: string;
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
    assert.equal(harness.statuses.get("tasks"), "bg: 1 running");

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
    assert.equal(harness.statuses.get("tasks"), undefined);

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
    assert.equal(harness.statuses.get("tasks"), "bg: 3 running");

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
    const listedAfterResult = await harness.executeTask({ action: "list" });
    const listedAfter = extractText(listedAfterResult.content);
    const lineForId3 = listedAfter.split("\n").find((line) => line.startsWith(id3));
    assert.ok(lineForId3 !== undefined);
    harness.setSelectQueue([lineForId3, "Stop task"]);
    await tasksCmd.handler("", harness.runner.createCommandContext());
    assert.ok(harness.notifications.some((n) => n.includes(`Stopped task ${id3}`)));

    await delay(150);
    assert.equal(
      harness.sentMessages.length,
      2,
      "explicitly stopped task must not emit a completion notification",
    );
    assert.equal(harness.statuses.get("tasks"), undefined);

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
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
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
