import {
  createBashToolDefinition,
  type BashToolDetails,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { OPTCHAT_COMPACTING_EVENT, parseCompactingEvent } from "./activity.ts";
import {
  AsyncBashManager,
  type TaskNotification,
  type TaskSnapshot,
} from "./async-bash-manager.ts";
import {
  createTasksStatusWidget,
  formatTaskDuration,
  parseBackgroundedTaskDetails,
  parseTasksBarSelectEvent,
  renderBackgroundedResult,
  showTasksPanel,
  TASKS_BACKGROUND_FOREGROUND_EVENT,
  TASKS_BAR_SELECT_EVENT,
  TASKS_OPEN_EVENT,
  TASKS_STATE_EVENT,
  TASKS_WIDGET_KEY,
  type BackgroundedTaskDetails,
} from "./async-bash-ui.ts";

const FOREGROUND_HINT_DELAY_MS = 1500;
const WIDGET_OUTPUT_RENDER_THROTTLE_MS = 100;

export const TASK_NOTIFICATION_CUSTOM_TYPE = "ypi-task-notification";
export const TASK_REMINDER_CUSTOM_TYPE = "ypi-task-reminder";

const BASH_TOOL_DESCRIPTION =
  "Execute a bash command in the current working directory. Bash commands exceeding their foreground timeout (default 30 seconds, max 600 seconds) or interrupted by new user input continue in the background. Background commands automatically notify you upon completion. You may explicitly request background execution, specify longer foreground timeouts and configure recurring reminders (default 1800 seconds, max 86400 seconds, or null to disable). Use task to inspect, stop or adjust reminders for running commands.";

const TASK_TOOL_DESCRIPTION =
  "Inspect, stop, or adjust reminders for background bash tasks. Use read on a task's output_file to inspect full output.";

const tObject = Type.Object.bind(Type);
const tString = Type.String.bind(Type);
const tNumber = Type.Number.bind(Type);
const tBoolean = Type.Boolean.bind(Type);
const tOptional = Type.Optional.bind(Type);
const tUnion = Type.Union.bind(Type);
const tNull = Type.Null.bind(Type);
const tLiteral = Type.Literal.bind(Type);

const remindAfterNumberSchema = tNumber({
  description:
    "Recurring reminder interval in seconds while running in the background (default: 1800, maximum: 86400)",
});

const remindAfterUnionSchema = tUnion([remindAfterNumberSchema, tNull()], {
  description:
    "Recurring reminder interval in seconds while running in the background (default: 1800, maximum: 86400), or null to disable reminders",
});

const bashParamsSchema = tObject({
  command: tString({ description: "Shell command to execute" }),
  timeout: tOptional(
    tNumber({
      description:
        "Foreground timeout in seconds (default: 30, maximum: 600). Commands exceeding this continue in the background.",
    }),
  ),
  run_in_background: tOptional(
    tBoolean({
      description: "Start immediately in the background without waiting (default: false)",
    }),
  ),
  remind_after: tOptional(remindAfterUnionSchema),
});

const taskActionSchema = tUnion([tLiteral("list"), tLiteral("stop"), tLiteral("remind")], {
  description: "Action to perform: list, stop, or remind",
});

const taskRemindAfterSchema = tUnion([tNumber(), tNull()], {
  description: "Reminder interval in seconds (1 to 86400) or null to disable (required for remind)",
});

const taskParamsSchema = tObject({
  action: taskActionSchema,
  id: tOptional(tString({ description: "Task ID (required for stop and remind)" })),
  remind_after: tOptional(taskRemindAfterSchema),
});

interface NotificationMessageDetails {
  readonly kind: TaskNotification["kind"];
  readonly taskId: string;
  readonly status: TaskSnapshot["status"];
  readonly command: string;
  readonly exitCode: number | undefined;
  readonly outputFile: string;
}

function buildShellEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["PI_SESSION_ID"];
  delete env["PI_SESSION_FILE"];
  delete env["PI_PROVIDER"];
  delete env["PI_MODEL"];
  delete env["PI_REASONING_LEVEL"];

  env["PI_SESSION_ID"] = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile !== undefined) {
    env["PI_SESSION_FILE"] = sessionFile;
  }
  if (ctx.model !== undefined) {
    env["PI_PROVIDER"] = ctx.model.provider;
    env["PI_MODEL"] = ctx.model.id;
  }
  return env;
}

function formatTaskLine(task: TaskSnapshot, now: number): string {
  const endTime = task.endedAt ?? now;
  const runtime = formatTaskDuration(endTime - task.startedAt);
  const exitText = task.exitCode !== undefined ? ` exit=${task.exitCode}` : "";
  const remindText =
    task.status === "running"
      ? task.remindAfterSeconds === null
        ? " remind=off"
        : ` remind=${task.remindAfterSeconds}s`
      : "";
  const commandPreview =
    task.command.length > 72 ? `${task.command.slice(0, 69)}...` : task.command;
  return `${task.id}  [${task.status}]  ${runtime}${exitText}${remindText}  ${commandPreview}  (${task.outputFile})`;
}

function formatTaskList(tasks: readonly TaskSnapshot[]): string {
  if (tasks.length === 0) return "No background bash tasks.";
  const now = Date.now();
  return tasks.map((task) => formatTaskLine(task, now)).join("\n");
}

function resolveEnvNumber(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isNotificationDetails(value: unknown): value is NotificationMessageDetails {
  return (
    typeof value === "object" &&
    value !== null &&
    "taskId" in value &&
    typeof value.taskId === "string" &&
    "command" in value &&
    typeof value.command === "string"
  );
}

export default function ypiAsyncBash(pi: ExtensionAPI): void {
  let activeCtx: ExtensionContext | undefined;
  let piCompacting = false;
  let optchatCompacting = false;
  let panelOpen = false;
  let barSelected = false;
  let widgetMounted = false;
  let foregroundHintVisible = false;
  let foregroundHintTimer: ReturnType<typeof setTimeout> | undefined;
  let widgetOutputRenderTimer: ReturnType<typeof setTimeout> | undefined;
  let lastWidgetOutputRenderAt = 0;
  let requestWidgetRender: (() => void) | undefined;
  const outputListeners = new Set<(taskId: string) => void>();
  const deferredNotifications: TaskNotification[] = [];

  const isCompacting = (): boolean => piCompacting || optchatCompacting;

  const clearForegroundHintTimer = (): void => {
    if (foregroundHintTimer !== undefined) {
      clearTimeout(foregroundHintTimer);
      foregroundHintTimer = undefined;
    }
  };

  const clearWidgetOutputRenderTimer = (): void => {
    if (widgetOutputRenderTimer !== undefined) {
      clearTimeout(widgetOutputRenderTimer);
      widgetOutputRenderTimer = undefined;
    }
  };

  const scheduleWidgetOutputRender = (): void => {
    if (!widgetMounted || panelOpen || requestWidgetRender === undefined) return;
    const now = Date.now();
    const elapsed = now - lastWidgetOutputRenderAt;
    if (elapsed >= WIDGET_OUTPUT_RENDER_THROTTLE_MS) {
      lastWidgetOutputRenderAt = now;
      clearWidgetOutputRenderTimer();
      requestWidgetRender();
      return;
    }
    if (widgetOutputRenderTimer === undefined) {
      widgetOutputRenderTimer = setTimeout(() => {
        widgetOutputRenderTimer = undefined;
        lastWidgetOutputRenderAt = Date.now();
        requestWidgetRender?.();
      }, WIDGET_OUTPUT_RENDER_THROTTLE_MS - elapsed);
      widgetOutputRenderTimer.unref();
    }
  };

  const uiSync: { run?: () => void; openPanel?: (ctx: ExtensionContext) => Promise<void> } = {};

  const deliverNotification = (notification: TaskNotification): void => {
    const customType =
      notification.kind === "reminder" ? TASK_REMINDER_CUSTOM_TYPE : TASK_NOTIFICATION_CUSTOM_TYPE;
    const details: NotificationMessageDetails = {
      kind: notification.kind,
      taskId: notification.task.id,
      status: notification.task.status,
      command: notification.task.command,
      exitCode: notification.task.exitCode,
      outputFile: notification.task.outputFile,
    };
    pi.sendMessage<NotificationMessageDetails>(
      {
        customType,
        content: notification.xml,
        display: true,
        details,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  const enqueueOrDeliver = (notification: TaskNotification): void => {
    if (!isCompacting()) {
      deliverNotification(notification);
      return;
    }
    if (notification.kind === "completion") {
      for (let i = deferredNotifications.length - 1; i >= 0; i -= 1) {
        const queued = deferredNotifications[i];
        if (queued?.kind === "reminder" && queued.task.id === notification.task.id) {
          deferredNotifications.splice(i, 1);
        }
      }
    }
    deferredNotifications.push(notification);
  };

  const flushDeferredNotifications = (): void => {
    if (isCompacting() || deferredNotifications.length === 0) return;
    const queued = deferredNotifications.splice(0);
    for (const notification of queued) {
      deliverNotification(notification);
    }
  };

  const outputDir = process.env["YPI_ASYNC_BASH_DIR"]?.trim();
  const defaultTimeout = resolveEnvNumber("YPI_ASYNC_BASH_TIMEOUT_S");
  const defaultRemind = resolveEnvNumber("YPI_ASYNC_BASH_REMIND_S");
  const manager = new AsyncBashManager({
    ...(outputDir !== undefined && outputDir.length > 0 ? { outputDir } : {}),
    ...(defaultTimeout !== undefined ? { defaultForegroundTimeoutSeconds: defaultTimeout } : {}),
    ...(defaultRemind !== undefined ? { defaultRemindAfterSeconds: defaultRemind } : {}),
    onNotification: enqueueOrDeliver,
    onTasksChanged: () => {
      uiSync.run?.();
    },
    onTaskOutput: (taskId) => {
      for (const listener of outputListeners) {
        listener(taskId);
      }
      scheduleWidgetOutputRender();
    },
  });

  const syncWidget = (): void => {
    if (activeCtx?.hasUI !== true) return;
    const tasks = manager.listTasks();
    const runningBg = tasks.some((t) => t.mode === "background" && t.status === "running");
    const shouldMount = !panelOpen && (runningBg || foregroundHintVisible);
    if (shouldMount) {
      if (!widgetMounted) {
        widgetMounted = true;
        activeCtx.ui.setWidget(
          TASKS_WIDGET_KEY,
          (tui, theme) => {
            requestWidgetRender = () => {
              tui.requestRender();
            };
            const widget = createTasksStatusWidget(
              {
                listTasks: () => manager.listTasks(),
                showForegroundHint: () => foregroundHintVisible,
                isSelected: () => barSelected,
                getLiveOutput: (id) => manager.getTaskLiveOutput(id),
                onOpenTasks: () => {
                  if (activeCtx !== undefined) {
                    void uiSync.openPanel?.(activeCtx);
                  }
                },
                onBackgroundForeground: () => {
                  if (manager.hasForegroundTasks()) {
                    manager.backgroundForegroundTasks("user_input");
                  }
                },
              },
              tui,
              theme,
            );
            return {
              render: (width) => widget.render(width),
              handleMouse: (event) => widget.handleMouse?.(event),
              invalidate: () => {
                widget.invalidate();
              },
              dispose() {
                widget.dispose();
                requestWidgetRender = undefined;
              },
            };
          },
          { placement: "belowEditor" },
        );
      } else {
        requestWidgetRender?.();
      }
    } else if (widgetMounted) {
      widgetMounted = false;
      clearWidgetOutputRenderTimer();
      requestWidgetRender = undefined;
      activeCtx.ui.setWidget(TASKS_WIDGET_KEY, undefined);
    }
  };

  const syncTasksUi = (): void => {
    const tasks = manager.listTasks();
    const runningBackground = tasks.filter(
      (t) => t.mode === "background" && t.status === "running",
    ).length;
    const runningForeground = tasks.filter(
      (t) => t.mode === "foreground" && t.status === "running",
    ).length;
    if (runningBackground === 0 && barSelected) {
      barSelected = false;
      pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected: false });
    }
    pi.events.emit(TASKS_STATE_EVENT, {
      runningBackground,
      runningForeground,
      total: tasks.length,
    });

    if (runningForeground > 0) {
      if (!foregroundHintVisible && foregroundHintTimer === undefined) {
        foregroundHintTimer = setTimeout(() => {
          foregroundHintTimer = undefined;
          if (manager.hasForegroundTasks()) {
            foregroundHintVisible = true;
            syncWidget();
          }
        }, FOREGROUND_HINT_DELAY_MS);
        foregroundHintTimer.unref();
      }
    } else {
      clearForegroundHintTimer();
      foregroundHintVisible = false;
    }

    syncWidget();
  };

  uiSync.run = syncTasksUi;

  const openTasksPanel = async (ctx: ExtensionContext): Promise<void> => {
    if (panelOpen) return;
    if (barSelected) {
      barSelected = false;
      pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected: false });
    }
    const tasks = manager.listTasks();
    if (tasks.length === 0) {
      ctx.ui.notify("No background bash tasks.", "info");
      return;
    }
    if (!ctx.hasUI) {
      ctx.ui.notify(formatTaskList(tasks), "info");
      return;
    }
    panelOpen = true;
    syncWidget();
    try {
      await showTasksPanel(ctx, {
        listTasks: () => manager.listTasks(),
        stopTask: (id) => manager.stopTask(id),
        getLiveOutput: (id) => manager.getTaskLiveOutput(id),
        subscribeOutput: (listener) => {
          outputListeners.add(listener);
          return () => {
            outputListeners.delete(listener);
          };
        },
      });
    } finally {
      panelOpen = false;
      syncTasksUi();
    }
  };

  uiSync.openPanel = openTasksPanel;

  const baseBash = createBashToolDefinition(process.cwd());

  pi.registerMessageRenderer<NotificationMessageDetails>(
    TASK_NOTIFICATION_CUSTOM_TYPE,
    (message, options, theme) => {
      const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
      const details = isNotificationDetails(message.details) ? message.details : undefined;
      const badge =
        details?.status === "completed"
          ? theme.fg("success", `task ${details.taskId} completed`)
          : theme.fg("error", `task ${details?.taskId ?? ""} failed`);
      const exitSuffix =
        details?.exitCode !== undefined ? theme.fg("dim", ` (exit ${details.exitCode})`) : "";
      const cmdSuffix = details !== undefined ? theme.fg("muted", ` · ${details.command}`) : "";
      box.addChild(new Text(`${badge}${exitSuffix}${cmdSuffix}`, 0, 0));
      if (options.expanded && typeof message.content === "string") {
        box.addChild(new Text(theme.fg("toolOutput", message.content), 0, 0));
      }
      return box;
    },
  );

  pi.registerMessageRenderer<NotificationMessageDetails>(
    TASK_REMINDER_CUSTOM_TYPE,
    (message, options, theme) => {
      const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
      const details = isNotificationDetails(message.details) ? message.details : undefined;
      const badge = theme.fg("warning", `task ${details?.taskId ?? ""} still running`);
      const cmdSuffix = details !== undefined ? theme.fg("muted", ` · ${details.command}`) : "";
      box.addChild(new Text(`${badge}${cmdSuffix}`, 0, 0));
      if (options.expanded && typeof message.content === "string") {
        box.addChild(new Text(theme.fg("toolOutput", message.content), 0, 0));
      }
      return box;
    },
  );

  type AsyncBashToolDetails = BashToolDetails & {
    readonly backgroundedTask?: BackgroundedTaskDetails;
  };
  type BaseBashRenderState = Parameters<NonNullable<typeof baseBash.renderResult>>[3]["state"];

  pi.registerTool<typeof bashParamsSchema, AsyncBashToolDetails | undefined, BaseBashRenderState>({
    name: "bash",
    label: "bash",
    description: BASH_TOOL_DESCRIPTION,
    promptSnippet: "Execute bash commands (foreground with auto-backgrounding and async wakes)",
    promptGuidelines: [
      "You can inspect PI_* environment variables for current model and session details.",
      "Never fire-and-forget long-running work: assume this session runs forever and track every long-running job with a backgrounded bash task (run_in_background: true or auto-backgrounded) that exits when the job completes.",
    ],
    parameters: bashParamsSchema,
    ...(baseBash.renderCall !== undefined ? { renderCall: baseBash.renderCall } : {}),
    renderResult(result, options, theme, context) {
      const bg = parseBackgroundedTaskDetails(result.details);
      if (bg !== undefined) {
        return renderBackgroundedResult(bg, options.expanded, theme);
      }
      if (baseBash.renderResult !== undefined) {
        return baseBash.renderResult(result, options, theme, {
          ...context,
          args: {
            command: context.args.command,
            ...(context.args.timeout !== undefined ? { timeout: context.args.timeout } : {}),
          },
        });
      }
      return new Text("", 0, 0);
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const settings = pi.getSettings();
      const commandPrefix = settings.shellCommandPrefix;
      const resolvedCommand =
        commandPrefix !== undefined && commandPrefix.length > 0
          ? `${commandPrefix}\n${params.command}`
          : params.command;
      const env = buildShellEnv(ctx);
      env["PI_REASONING_LEVEL"] = pi.getThinkingLevel();

      if (onUpdate !== undefined) {
        onUpdate({ content: [], details: undefined });
      }

      const result = await manager.run({
        command: resolvedCommand,
        cwd: ctx.cwd,
        env,
        ...(settings.shellPath !== undefined ? { shellPath: settings.shellPath } : {}),
        ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
        ...(params.run_in_background !== undefined
          ? { runInBackground: params.run_in_background }
          : {}),
        ...(params.remind_after !== undefined ? { remindAfter: params.remind_after } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(onUpdate !== undefined
          ? {
              onUpdate: (progress) => {
                const details: BashToolDetails = {
                  ...(progress.truncation !== undefined ? { truncation: progress.truncation } : {}),
                  ...(progress.fullOutputPath !== undefined
                    ? { fullOutputPath: progress.fullOutputPath }
                    : {}),
                };
                onUpdate({
                  content: [{ type: "text", text: progress.text }],
                  details,
                });
              },
            }
          : {}),
      });

      if (result.kind === "backgrounded") {
        const backgroundedTask: BackgroundedTaskDetails = {
          id: result.task.id,
          reason: result.reason,
          outputFile: result.task.outputFile,
          remindAfterSeconds: result.task.remindAfterSeconds,
        };
        const bgDetails: BashToolDetails & { readonly backgroundedTask: BackgroundedTaskDetails } =
          {
            fullOutputPath: result.task.outputFile,
            backgroundedTask,
          };
        return {
          content: [{ type: "text", text: result.xml }],
          details: bgDetails,
        };
      }

      const completedDetails: BashToolDetails = {
        ...(result.truncation !== undefined ? { truncation: result.truncation } : {}),
        ...(result.fullOutputPath !== undefined ? { fullOutputPath: result.fullOutputPath } : {}),
      };
      return {
        content: [{ type: "text", text: result.text }],
        details: completedDetails,
        ...(result.isError ? { isError: true } : {}),
      };
    },
  });

  interface TaskToolDetails {
    readonly tasks?: readonly TaskSnapshot[];
    readonly task?: TaskSnapshot;
  }

  pi.registerTool<typeof taskParamsSchema, TaskToolDetails>({
    name: "task",
    label: "task",
    description: TASK_TOOL_DESCRIPTION,
    promptSnippet: "Inspect, stop, or adjust reminders for background bash tasks",
    parameters: taskParamsSchema,
    execute(_toolCallId, params) {
      if (params.action === "list") {
        const tasks = manager.listTasks();
        return Promise.resolve({
          content: [{ type: "text", text: formatTaskList(tasks) }],
          details: { tasks },
        });
      }

      const id = params.id?.trim();
      if (id === undefined || id.length === 0) {
        throw new Error(`task action "${params.action}" requires id`);
      }

      if (params.action === "stop") {
        const stopped = manager.stopTask(id);
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: `Stopped task ${stopped.id} (${stopped.command}). Output: ${stopped.outputFile}`,
            },
          ],
          details: { task: stopped },
        });
      }

      if (params.remind_after === undefined) {
        throw new Error('task action "remind" requires remind_after (seconds or null)');
      }
      const updated = manager.updateReminder(id, params.remind_after);
      const summary =
        updated.remindAfterSeconds === null
          ? `Disabled reminders for task ${updated.id}.`
          : `Updated reminder for task ${updated.id} to every ${updated.remindAfterSeconds}s.`;
      return Promise.resolve({
        content: [{ type: "text", text: summary }],
        details: { task: updated },
      });
    },
  });

  pi.registerCommand("tasks", {
    description: "Inspect and stop background bash tasks",
    handler: async (_args, ctx) => {
      await openTasksPanel(ctx);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    piCompacting = false;
    optchatCompacting = false;
    panelOpen = false;
    barSelected = false;
    widgetMounted = false;
    clearForegroundHintTimer();
    clearWidgetOutputRenderTimer();
    foregroundHintVisible = false;
    syncTasksUi();
  });

  pi.events.on(TASKS_BAR_SELECT_EVENT, (data: unknown) => {
    const parsed = parseTasksBarSelectEvent(data);
    if (parsed === undefined) return;
    if (barSelected === parsed.selected) return;
    barSelected = parsed.selected;
    requestWidgetRender?.();
  });

  pi.events.on(TASKS_OPEN_EVENT, () => {
    if (activeCtx !== undefined) {
      void openTasksPanel(activeCtx);
    }
  });

  pi.events.on(TASKS_BACKGROUND_FOREGROUND_EVENT, () => {
    if (manager.hasForegroundTasks()) {
      manager.backgroundForegroundTasks("user_input");
    }
  });

  pi.on("input", (event) => {
    if (event.source === "extension" || !manager.hasForegroundTasks()) {
      return undefined;
    }
    setImmediate(() => {
      manager.backgroundForegroundTasks("user_input");
    });
    return { action: "continue" };
  });

  pi.on("session_before_compact", () => {
    piCompacting = true;
  });

  pi.on("session_compact", () => {
    piCompacting = false;
    flushDeferredNotifications();
  });

  pi.on("session_compact_failed", () => {
    piCompacting = false;
    flushDeferredNotifications();
  });

  pi.events.on(OPTCHAT_COMPACTING_EVENT, (data: unknown) => {
    const parsed = parseCompactingEvent(data);
    if (parsed === undefined) return;
    optchatCompacting = parsed.active;
    if (!parsed.active) {
      flushDeferredNotifications();
    }
  });

  pi.on("session_shutdown", () => {
    deferredNotifications.length = 0;
    outputListeners.clear();
    clearForegroundHintTimer();
    clearWidgetOutputRenderTimer();
    foregroundHintVisible = false;
    panelOpen = false;
    barSelected = false;
    manager.shutdown();
    if (widgetMounted && activeCtx?.hasUI === true) {
      activeCtx.ui.setWidget(TASKS_WIDGET_KEY, undefined);
    }
    widgetMounted = false;
    requestWidgetRender = undefined;
    pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected: false });
    pi.events.emit(TASKS_STATE_EVENT, {
      runningBackground: 0,
      runningForeground: 0,
      total: 0,
    });
    activeCtx = undefined;
  });
}
