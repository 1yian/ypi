import { AssistantMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown } from "@earendil-works/pi-tui";

const ORIGINAL = Symbol.for("ypi:unmarked-update-content");
const MARK_WIDTH = 2;
const MIN_WIDTH = 24;

type UpdateContent = AssistantMessageComponent["updateContent"];
type PaintMark = () => string;

interface MarkablePrototype {
  [ORIGINAL]?: UpdateContent;
  updateContent: UpdateContent;
}

class MarkedText implements Component {
  private readonly text: Markdown;
  private readonly paintMark: PaintMark;
  private painted:
    | { readonly source: readonly string[]; readonly mark: string; readonly lines: string[] }
    | undefined;

  public constructor(text: Markdown, paintMark: PaintMark) {
    this.text = text;
    this.paintMark = paintMark;
  }

  public invalidate(): void {
    this.painted = undefined;
    this.text.invalidate();
  }

  public render(width: number): readonly string[] {
    if (width < MIN_WIDTH) return this.text.render(width);
    const source = this.text.render(width - MARK_WIDTH);
    const mark = this.paintMark();
    if (this.painted?.source !== source || this.painted.mark !== mark) {
      const lines = source.map((line, row) => `${row === 0 ? ` ${mark}` : "  "}${line}`);
      this.painted = { source, mark, lines };
    }
    return this.painted.lines;
  }
}

export function markAssistantMessages(getTheme: () => Theme | undefined): void {
  const prototype: MarkablePrototype = AssistantMessageComponent.prototype;
  const original = prototype[ORIGINAL] ?? prototype.updateContent;
  prototype[ORIGINAL] = original;
  const paintMark = (): string => getTheme()?.fg("accent", "•") ?? "•";
  prototype.updateContent = function updateContent(
    this: AssistantMessageComponent,
    ...args: Parameters<UpdateContent>
  ): void {
    original.apply(this, args);
    const [body] = this.children;
    if (!(body instanceof Container)) return;
    const blocks = [...body.children];
    body.clear();
    for (const block of blocks) {
      body.addChild(block instanceof Markdown ? new MarkedText(block, paintMark) : block);
    }
  };
}
