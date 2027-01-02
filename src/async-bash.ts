import {
  createBashToolDefinition,
  type BashToolDetails,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { z } from "zod";
import { OPTCHAT_COMPACTING_EVENT, parseCompactingEvent } from "./activity.ts";
import {
  AsyncBashManager,
  taskReportKey,
  type TaskNotification,
  type TaskSnapshot,
} from "./async-bash-manager.ts";
import {
  createTasksStatusWidget,
  formatTaskDuration,
  taskName,
  parseBackgroundedTaskDetails,
  parseTasksBarSelectEvent,
  renderBackgroundedResult,
  showTasksPanel,
  belongsInTasksBar,
  TASKS_BACKGROUND_FOREGROUND_EVENT,
  TASKS_BAR_SELECT_EVENT,
  TASKS_OPEN_EVENT,
  TASKS_STATE_EVENT,
  TASKS_WIDGET_KEY,
  type BackgroundedTaskDetails,
} from "./async-bash-ui.ts";
import {
  FILE_WRITTEN_EVENT,
  NAMED_CHAT_OPENED_EVENT,
  NamedChatOpenedSchema,
  type DailyTime,
} from "./config.ts";
import { watchSchedules } from "./schedule-watch.ts";
import { describeCommand, fit, shortDuration } from "./visuals.ts";
import {
  composeWatchDigest,
  dueDigestSlot,
  isWatch,
  WATCH_DIGEST_CUSTOM_TYPE,
  WatchDigestDetailsSchema,
} from "./watch-digest.ts";

const WIDGET_OUTPUT_RENDER_THROTTLE_MS = 100;
const DELIVERY_POLL_MS = 100;
const DIGEST_CLOCK_MS = 10_000;

export const TASK_NOTIFICATION_CUSTOM_TYPE = "ypi-task-notification";
export const TASK_REMINDER_CUSTOM_TYPE = "ypi-task-reminder";

const BASH_TOOL_DESCRIPTION =
  "Execute a bash command in the current working directory. Bash commands exceeding their foreground timeout (default 30 seconds, max 600 seconds) or interrupted by new user input continue in the background. Background commands automatically notify you upon completion. You may explicitly request background execution, specify longer foreground timeouts and configure recurring reminders (default 1800 seconds, max 86400 seconds, or null to disable). Use task to inspect, stop or adjust reminders for running commands. In a named chat, running tasks with reminders off are listed back to you once a day.";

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

const bashOutputSchema = tObject({
  output: tString({ description: "Combined stdout and stderr, possibly truncated" }),
  truncated: tBoolean(),
  full_output_path: tOptional(tString({ description: "Full output, when truncated" })),
  exit_code: tOptional(tNumber({ description: "Missing when the command is in the background" })),
  wall_time_seconds: tOptional(tNumber()),
  background_task_id: tOptional(
    tString({
      description: "Set when the command is still running; output then holds the task notice",
    }),
  ),
});

const remindAfterNumberSchema = tNumber({
  description:
    "Recurring reminder interval in seconds while running in the background (default: 1800, maximum: 86400)",
});

const waitsForSchema = tOptional(
  tString({
    description:
      "What the command is waiting for, in one short line, such as 'CI on PR 12 to pass'. Set it when remind_after is null: the daily watch digest shows it.",
  }),
);

const remindAfterUnionSchema = tUnion([remindAfterNumberSchema, tNull()], {
  description:
    "Recurring reminder interval in seconds while running in the background (default: 1800, maximum: 86400), or null to disable reminders",
});

const bashParamsSchema = tObject({
  command: tString({ description: "Shell command to execute" }),
  title: tOptional(
    tString({
      description:
        "Plain name for this work in 2 to 5 words, such as 'nightly backup'. Shown to the user while it runs. Always set it when run_in_background is true.",
    }),
  ),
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
  waits_for: waitsForSchema,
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
  waits_for: waitsForSchema,
});

const ReportedSchema = z.object({
  kind: z.literal("completion"),
  taskId: z.string(),
  startedAt: z.number(),
});

interface NotificationMessageDetails {
  readonly kind: TaskNotification["kind"];
  readonly taskId: string;
  readonly startedAt: number;
  readonly title: string;
  readonly runtimeMs: number;
  readonly status: TaskSnapshot["status"];
  readonly command: string;
  readonly exitCode: number | undefined;
  readonly outputFile: string;
}

interface DigestSchedule {
  readonly time: DailyTime;
  sentDay: string | undefined;
  readonly listTasks: () => readonly TaskSnapshot[];
}

function isDeadWatch({ kind, task }: TaskNotification): boolean {
  return kind === "completion" && task.status === "lost" && isWatch(task);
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

interface ChatReports {
  readonly reported: ReadonlySet<string>;
  readonly digestDay: string | undefined;
}

function readChatReports(ctx: ExtensionContext): ChatReports {
  const reported = new Set<string>();
  let digestDay: string | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom_message") continue;
    if (entry.customType === TASK_NOTIFICATION_CUSTOM_TYPE) {
      const report = ReportedSchema.safeParse(entry.details).data;
      if (report !== undefined) reported.add(taskReportKey(report.taskId, report.startedAt));
    } else if (entry.customType === WATCH_DIGEST_CUSTOM_TYPE) {
      const digest = WatchDigestDetailsSchema.safeParse(entry.details).data;
      if (digest === undefined) continue;
      digestDay = digest.day;
      for (const { taskId, startedAt } of digest.lost) {
        reported.add(taskReportKey(taskId, startedAt));
      }
    }
  }
  return { reported, digestDay };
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

function failureLabel(details: NotificationMessageDetails): string | undefined {
  if (details.status === "lost") return "lost";
  if (details.status !== "failed" || details.exitCode === undefined) return undefined;
  return `exit ${details.exitCode}`;
}

const renderNotification: MessageRenderer<NotificationMessageDetails> = (
  message,
  options,
  theme,
) => {
  const details = isNotificationDetails(message.details) ? message.details : undefined;
  const failed = details?.status === "failed" || details?.status === "lost";
  const glyph =
    details?.kind === "reminder"
      ? theme.fg("accent", "●")
      : failed
        ? theme.fg("error", "✗")
        : theme.fg("success", "✓");
  const title = details?.title ?? describeCommand(details?.command ?? "background task");
  const runtime =
    details?.runtimeMs === undefined
      ? ""
      : theme.fg("dim", `  ${shortDuration(details.runtimeMs)}`);
  const failure = details === undefined ? undefined : failureLabel(details);
  const exit = failure === undefined ? "" : theme.fg("error", `  ${failure}`);
  const line = ` ${glyph} ${theme.fg(failed ? "text" : "muted", title)}${runtime}${exit}`;
  const output = typeof message.content === "string" ? message.content : "";
  return {
    invalidate: () => undefined,
    render: (width) => [
      fit(line, width),
      ...(options.expanded ? new Text(theme.fg("toolOutput", output), 1, 0).render(width) : []),
    ],
  };
};
const renderDigest: MessageRenderer = (message, options, theme) => {
  const details = WatchDigestDetailsSchema.safeParse(message.details).data;
  const counts = [
    ...(details !== undefined && details.running > 0 ? [`${details.running} running`] : []),
    ...(details !== undefined && details.lost.length > 0 ? [`${details.lost.length} died`] : []),
  ].join(", ");
  const line = ` ${theme.fg("accent", "●")} ${theme.fg("muted", "Watch digest")}  ${theme.fg("dim", counts)}`;
  const body = typeof message.content === "string" ? message.content : "";
  return {
    invalidate: () => undefined,
    render: (width) => [
      fit(line, width),
      ...(options.expanded ? new Text(theme.fg("toolOutput", body), 1, 0).render(width) : []),
    ],
  };
};

export default function ypiAsyncBash(pi: ExtensionAPI): void {
  let activeCtx: ExtensionContext | undefined;
  let piCompacting = false;
  let optchatCompacting = false;
  let panelOpen = false;
  let barSelected = false;
  let widgetMounted = false;
  let widgetOutputRenderTimer: ReturnType<typeof setTimeout> | undefined;
  let lastWidgetOutputRenderAt = 0;
  let requestWidgetRender: (() => void) | undefined;
  const outputListeners = new Set<(taskId: string) => void>();
  const waitingNotifications: TaskNotification[] = [];
  let deliveryTimer: ReturnType<typeof setInterval> | undefined;
  let digest: DigestSchedule | undefined;
  let digestClock: ReturnType<typeof setInterval> | undefined;

  const uiSync: { run?: () => void; openPanel?: (ctx: ExtensionContext) => Promise<void> } = {};

  const isCompacting = (): boolean => piCompacting || optchatCompacting;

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

  const deliverNotification = (notification: TaskNotification): void => {
    const customType =
      notification.kind === "reminder" ? TASK_REMINDER_CUSTOM_TYPE : TASK_NOTIFICATION_CUSTOM_TYPE;
    const details: NotificationMessageDetails = {
      kind: notification.kind,
      taskId: notification.task.id,
      startedAt: notification.task.startedAt,
      title: taskName(notification.task),
      runtimeMs: (notification.task.endedAt ?? Date.now()) - notification.task.startedAt,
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

  const stopDelivering = (): void => {
    clearInterval(deliveryTimer);
    deliveryTimer = undefined;
  };

  const dueDigest = () =>
    digest === undefined ? undefined : dueDigestSlot(new Date(), digest.time, digest.sentDay);

  const deliverDigest = (): boolean => {
    const slot = dueDigest();
    if (digest === undefined || slot === undefined) return false;
    digest.sentDay = slot.day;
    const running = digest.listTasks().filter((task) => task.status === "running");
    const dead = waitingNotifications.filter((n) => isDeadWatch(n)).map((n) => n.task);
    const message = composeWatchDigest([...running, ...dead], slot, Date.now());
    if (message === undefined) return false;
    for (let i = waitingNotifications.length - 1; i >= 0; i -= 1) {
      const waiting = waitingNotifications[i];
      if (waiting !== undefined && isDeadWatch(waiting)) waitingNotifications.splice(i, 1);
    }
    pi.sendMessage(
      { customType: WATCH_DIGEST_CUSTOM_TYPE, display: true, ...message },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    return true;
  };

  const deliverWaiting = (): void => {
    if (isCompacting()) return;
    const waiting = waitingNotifications.length;
    if (activeCtx?.hasUI !== true) {
      for (const notification of waitingNotifications.splice(0)) deliverNotification(notification);
    } else if (activeCtx.isIdle() && !deliverDigest()) {
      const next = waitingNotifications.shift();
      if (next !== undefined) deliverNotification(next);
    }
    if (waitingNotifications.length === 0 && dueDigest() === undefined) stopDelivering();
    if (waitingNotifications.length !== waiting) uiSync.run?.();
  };

  const startDelivering = (): void => {
    deliveryTimer ??= setInterval(deliverWaiting, DELIVERY_POLL_MS);
    deliveryTimer.unref();
  };

  const deliverDigestWhenDue = (): void => {
    if (dueDigest() !== undefined) startDelivering();
  };

  const watchTheClock = (schedule: DigestSchedule): void => {
    digest = schedule;
    clearInterval(digestClock);
    digestClock = setInterval(deliverDigestWhenDue, DIGEST_CLOCK_MS);
    digestClock.unref();
    deliverDigestWhenDue();
  };

  const stopTheClock = (): void => {
    clearInterval(digestClock);
    digestClock = undefined;
    digest = undefined;
  };

  const enqueueNotification = (notification: TaskNotification): void => {
    if (notification.kind === "completion") {
      for (let i = waitingNotifications.length - 1; i >= 0; i -= 1) {
        const waiting = waitingNotifications[i];
        if (waiting?.kind === "reminder" && waiting.task.id === notification.task.id) {
          waitingNotifications.splice(i, 1);
        }
      }
    }
    waitingNotifications.push(notification);
    uiSync.run?.();
    if (activeCtx?.hasUI !== true) deliverWaiting();
    if (waitingNotifications.length > 0) startDelivering();
  };

  const outputDir = process.env["YPI_ASYNC_BASH_DIR"]?.trim();
  const defaultTimeout = resolveEnvNumber("YPI_ASYNC_BASH_TIMEOUT_S");
  const defaultRemind = resolveEnvNumber("YPI_ASYNC_BASH_REMIND_S");
  const manager = new AsyncBashManager({
    ...(outputDir !== undefined && outputDir.length > 0 ? { outputDir } : {}),
    ...(defaultTimeout !== undefined ? { defaultForegroundTimeoutSeconds: defaultTimeout } : {}),
    ...(defaultRemind !== undefined ? { defaultRemindAfterSeconds: defaultRemind } : {}),
    onNotification: enqueueNotification,
    onTasksChanged: () => {
      uiSync.run?.();
    },
    onFileWritten: (path) => {
      pi.events.emit(FILE_WRITTEN_EVENT, { path });
    },
    onTaskOutput: (taskId) => {
      for (const listener of outputListeners) {
        listener(taskId);
      }
      scheduleWidgetOutputRender();
    },
  });

  const recordReports = (ctx: ExtensionContext): void => {
    if (manager.hasUnreported()) manager.acknowledge(readChatReports(ctx).reported);
  };

  const schedules = watchSchedules(() => {
    uiSync.run?.();
  });
  const wakingSchedules = () => schedules.list().filter((entry) => entry.run !== true);

  const syncWidget = (): void => {
    if (activeCtx?.hasUI !== true) return;
    const tasks = manager.listTasks();
    const shouldMount =
      !panelOpen && (wakingSchedules().length > 0 || tasks.some((t) => belongsInTasksBar(t)));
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
                listScheduled: wakingSchedules,
                isSelected: () => barSelected,
                onOpenTasks: () => {
                  if (activeCtx !== undefined) {
                    void uiSync.openPanel?.(activeCtx);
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
    const scheduled = schedules.list().length;
    const shownInBar = tasks.filter((t) => belongsInTasksBar(t)).length + wakingSchedules().length;
    if (shownInBar === 0 && barSelected) {
      barSelected = false;
      pi.events.emit(TASKS_BAR_SELECT_EVENT, { selected: false });
    }
    pi.events.emit(TASKS_STATE_EVENT, {
      runningBackground:
        runningBackground + waitingNotifications.filter((n) => n.kind === "completion").length,
      shownInBar,
      runningForeground,
      total: tasks.length + scheduled,
    });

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
    if (tasks.length === 0 && schedules.list().length === 0) {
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
        listScheduled: schedules.list,
        removeScheduled: schedules.remove,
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

  pi.registerMessageRenderer(TASK_NOTIFICATION_CUSTOM_TYPE, renderNotification);
  pi.registerMessageRenderer(TASK_REMINDER_CUSTOM_TYPE, renderNotification);
  pi.registerMessageRenderer(WATCH_DIGEST_CUSTOM_TYPE, renderDigest);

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
      'For something due at a later date or on a repeat, use `ypi schedule add <name> --at <when> "what to do"` instead of a sleeping task: it survives reboots and wakes the main chat (`ypi schedule --help`).',
    ],
    parameters: bashParamsSchema,
    outputSchema: bashOutputSchema,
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
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.waits_for !== undefined ? { waitsFor: params.waits_for } : {}),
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
          structuredContent: {
            output: result.xml,
            truncated: false,
            background_task_id: result.task.id,
          },
        };
      }

      const completedDetails: BashToolDetails = {
        ...(result.truncation !== undefined ? { truncation: result.truncation } : {}),
        ...(result.fullOutputPath !== undefined ? { fullOutputPath: result.fullOutputPath } : {}),
      };
      return {
        content: [{ type: "text", text: result.text }],
        details: completedDetails,
        structuredContent: {
          ...result.scriptOutput,
          exit_code: result.exitCode,
          wall_time_seconds: result.wallTimeSeconds,
        },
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
      const updated = manager.updateReminder(id, params.remind_after, params.waits_for);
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
    description: "Inspect and stop background bash tasks and scheduled entries",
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
    clearWidgetOutputRenderTimer();
    syncTasksUi();
  });

  pi.events.on(NAMED_CHAT_OPENED_EVENT, (data: unknown) => {
    const opened = NamedChatOpenedSchema.safeParse(data).data;
    if (opened === undefined || activeCtx === undefined) return;
    const reports = opened.hasUI ? readChatReports(activeCtx) : undefined;
    manager.openChat(opened.dir, reports?.reported);
    if (reports === undefined) return;
    schedules.open(opened.dir);
    watchTheClock({
      time: opened.watchDigestTime,
      sentDay: reports.digestDay,
      listTasks: () => manager.listTasks(),
    });
  });

  pi.on("agent_settled", (_event, ctx) => {
    recordReports(ctx);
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
    deliverWaiting();
  });

  pi.on("session_compact_failed", () => {
    piCompacting = false;
    deliverWaiting();
  });

  pi.events.on(OPTCHAT_COMPACTING_EVENT, (data: unknown) => {
    const parsed = parseCompactingEvent(data);
    if (parsed === undefined) return;
    optchatCompacting = parsed.active;
    deliverWaiting();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    recordReports(ctx);
    stopTheClock();
    schedules.close();
    stopDelivering();
    waitingNotifications.length = 0;
    outputListeners.clear();
    clearWidgetOutputRenderTimer();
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
      shownInBar: 0,
      runningForeground: 0,
      total: 0,
    });
    activeCtx = undefined;
  });
}
