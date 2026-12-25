import {
  AssistantMessageComponent,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown } from "@earendil-works/pi-tui";

const ORIGINAL_UPDATE = Symbol.for("ypi:undivided-update-content");
const ORIGINAL_RENDER = Symbol.for("ypi:undivided-user-render");
const LINE = "───";

type UpdateContent = AssistantMessageComponent["updateContent"];
type RenderUser = UserMessageComponent["render"];

interface DividablePrototype {
  [ORIGINAL_UPDATE]?: UpdateContent;
  updateContent: UpdateContent;
}

interface UserPrototype {
  [ORIGINAL_RENDER]?: RenderUser;
  render: RenderUser;
}

export function divideAssistantMessages(getTheme: () => Theme | undefined): void {
  let followsUser = false;

  const user: UserPrototype = UserMessageComponent.prototype;
  const renderUser = user[ORIGINAL_RENDER] ?? user.render;
  user[ORIGINAL_RENDER] = renderUser;
  user.render = function render(this: UserMessageComponent, ...args: Parameters<RenderUser>) {
    followsUser = true;
    return renderUser.apply(this, args);
  };

  const createDivider = (): Component => {
    let opensAnswer: boolean | undefined;
    return {
      invalidate: () => undefined,
      render: (width) => {
        opensAnswer ??= followsUser;
        followsUser = false;
        if (opensAnswer || width <= LINE.length) return [];
        return [` ${getTheme()?.fg("dim", LINE) ?? LINE}`, ""];
      },
    };
  };
  const dividers = new WeakMap<AssistantMessageComponent, Component>();
  const dividerFor = (message: AssistantMessageComponent): Component => {
    const divider = dividers.get(message) ?? createDivider();
    dividers.set(message, divider);
    return divider;
  };

  const assistant: DividablePrototype = AssistantMessageComponent.prototype;
  const update = assistant[ORIGINAL_UPDATE] ?? assistant.updateContent;
  assistant[ORIGINAL_UPDATE] = update;
  assistant.updateContent = function updateContent(
    this: AssistantMessageComponent,
    ...args: Parameters<UpdateContent>
  ): void {
    update.apply(this, args);
    const [body] = this.children;
    if (!(body instanceof Container)) return;
    const blocks = [...body.children];
    const reply = blocks.findIndex((block) => block instanceof Markdown);
    if (reply === -1) return;
    body.clear();
    for (const block of blocks.toSpliced(reply, 0, dividerFor(this))) body.addChild(block);
  };
}
