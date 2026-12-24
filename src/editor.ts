import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ActivitySnapshot } from "./activity.ts";
import { phaseRailToken, renderActivityBorder } from "./activity-renderer.ts";
import { SHIP_MIN_WIDTH, type Ship } from "./ship.ts";
import { fit, pad, thinkingToken, type ForegroundToken, type Theme } from "./visuals.ts";

const FRAME_MIN_WIDTH = 12;

export interface YpiEditorCallbacks {
  readonly getTheme: () => Theme;
  readonly getThinkingLevel: () => string;
  readonly getShip: () => Ship | undefined;
  readonly getActivitySnapshot: () => ActivitySnapshot;
  readonly getProvider: () => string | undefined;
  readonly getAnimationTick: () => number;
  readonly canDetachCommand: () => boolean;
  readonly canInterruptAndSend: () => boolean;
  readonly onInterruptAndSend: (readEditorText: () => string, clearEditor: () => void) => boolean;
  readonly onContinueShortcut: () => void;
  readonly onCompactCommand: () => boolean;
  readonly onExportCommand: () => void;
  readonly isTasksBarSelected: () => boolean;
  readonly onSelectTasksBar: (selected: boolean) => boolean;
  readonly onOpenTasks: () => boolean;
  readonly onBackgroundForegroundTask: () => boolean;
}

export class YpiEditor extends CustomEditor {
  private readonly callbacks: YpiEditorCallbacks;
  private readonly kb: KeybindingsManager;
  private bottomBorder = "";
  private shipRows = 0;
  private bleed = 0;

  public constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    keybindings: KeybindingsManager,
    callbacks: YpiEditorCallbacks,
  ) {
    super(tui, editorTheme, keybindings, { embedWorkingStatus: true });
    this.callbacks = callbacks;
    this.kb = keybindings;
  }

  private handleTasksBarInput(data: string): boolean {
    if (this.callbacks.isTasksBarSelected()) {
      if (
        this.kb.matches(data, "tui.editor.cursorUp") ||
        matchesKey(data, "up") ||
        matchesKey(data, "escape") ||
        matchesKey(data, "ctrl+c")
      ) {
        this.callbacks.onSelectTasksBar(false);
        return true;
      }
      if (
        matchesKey(data, "return") ||
        matchesKey(data, "space") ||
        this.kb.matches(data, "tui.editor.cursorDown") ||
        matchesKey(data, "down")
      ) {
        this.callbacks.onSelectTasksBar(false);
        this.callbacks.onOpenTasks();
        return true;
      }
      this.callbacks.onSelectTasksBar(false);
      return false;
    }
    if (this.getText().length > 0 || this.isShowingAutocomplete()) {
      return false;
    }
    if (this.kb.matches(data, "tui.editor.cursorDown") || matchesKey(data, "down")) {
      return this.callbacks.onSelectTasksBar(true);
    }
    if (matchesKey(data, "ctrl+b")) {
      return this.callbacks.onBackgroundForegroundTask();
    }
    return false;
  }

  public override handleInput(data: string): void {
    if (this.kb.matches(data, "app.tools.expand") || matchesKey(data, "ctrl+o")) {
      return;
    }
    if (this.handleTasksBarInput(data)) {
      return;
    }
    if (this.kb.matches(data, "tui.input.submit") && !this.disableSubmit) {
      const trimmed = this.getText().trim();
      if (trimmed === "" && this.callbacks.canInterruptAndSend()) {
        const handled = this.callbacks.onInterruptAndSend(
          () => this.getText(),
          () => {
            this.setText("");
          },
        );
        if (handled) return;
      }
      if (trimmed === ".") {
        this.setText("");
        this.callbacks.onContinueShortcut();
        return;
      }
      if (trimmed === "/tiers") this.setText("/ypi tiers");
      if (trimmed === "/share" || trimmed === "/export" || trimmed.startsWith("/export ")) {
        this.callbacks.onExportCommand();
      }
      if (
        (trimmed === "/compact" || trimmed.startsWith("/compact ")) &&
        this.callbacks.onCompactCommand()
      ) {
        this.addToHistory(trimmed);
        this.setText("");
        return;
      }
    }
    super.handleInput(data);
  }

  private isBashDraft(): boolean {
    return this.getText().trimStart().startsWith("!");
  }

  private frameToken(): ForegroundToken {
    if (this.isBashDraft()) return "bashMode";
    const active = phaseRailToken(this.callbacks.getActivitySnapshot().phase);
    return active ?? thinkingToken(this.callbacks.getThinkingLevel());
  }

  public override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (width <= 0) return "";
    return renderActivityBorder({
      width: width + this.bleed,
      theme: this.callbacks.getTheme(),
      snapshot: this.callbacks.getActivitySnapshot(),
      provider: this.callbacks.getProvider(),
      detachable: this.callbacks.canDetachCommand(),
      tick: this.callbacks.getAnimationTick(),
      hiddenLineCount,
    });
  }

  private bottomTag(hiddenLineCount: number): string {
    const theme = this.callbacks.getTheme();
    if (hiddenLineCount > 0) return theme.fg("muted", `↓${hiddenLineCount}`);
    if (this.isBashDraft()) return theme.fg("bashMode", "bash");
    if (this.getText().length === 0 && this.callbacks.canInterruptAndSend()) {
      return theme.fg("accent", "⏎ interrupt & send");
    }
    return "";
  }

  public override renderBottomBorder(width: number, hiddenLineCount: number): string {
    if (width <= 0) return "";
    const theme = this.callbacks.getTheme();
    const tag = this.bottomTag(hiddenLineCount);
    const tail = tag.length > 0 ? ` ${tag} ${theme.fg("border", "─")}` : "";
    const span = width + this.bleed;
    const room = Math.max(0, span - visibleWidth(tail));
    this.bottomBorder = truncateToWidth(theme.fg("border", "─".repeat(room)) + tail, span, "");
    return this.bottomBorder;
  }

  public override render(width: number): string[] {
    this.bleed = width < FRAME_MIN_WIDTH ? 0 : 2;
    this.shipRows = 0;
    if (this.bleed === 0) return super.render(width);
    const inner = width - 6;
    const lines = super.render(inner);
    const bodyEnd = lines.lastIndexOf(this.bottomBorder);
    if (bodyEnd < 1) return lines;

    const theme = this.callbacks.getTheme();
    const edge = (text: string): string => theme.fg(this.frameToken(), text);
    const ship = width >= SHIP_MIN_WIDTH ? this.callbacks.getShip() : undefined;
    const sea = ship?.render(theme, width - 2).map((row) => ` ${row} `) ?? [];
    this.shipRows = sea.length;
    const top = ` ${edge("╭")}${lines[0] ?? ""}${edge("╮")} `;
    const body = lines
      .slice(1, bodyEnd)
      .map((line) => ` ${edge("│")} ${pad(line, inner)} ${edge("│")} `);
    const menu = lines.slice(bodyEnd + 1).map((line) => `   ${fit(line, inner)}`);
    return [...sea, top, ...body, ` ${edge("╰")}${this.bottomBorder}${edge("╯")} `, ...menu];
  }

  public override handleMouse(
    event: Parameters<CustomEditor["handleMouse"]>[0],
  ): ReturnType<CustomEditor["handleMouse"]> {
    if (event.width < FRAME_MIN_WIDTH) return super.handleMouse(event);
    if (event.y < this.shipRows) return undefined;
    return super.handleMouse({
      ...event,
      x: Math.max(0, event.x - 3),
      y: event.y - this.shipRows,
      width: event.width - 6,
    });
  }
}
