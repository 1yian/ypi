import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { z } from "zod";
import { renderActivityBorder } from "../src/activity-renderer.ts";
import ypiHub from "../src/hub.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ENTER = "\r";
const ESCAPE = "\u001B";
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const RIGHT = "\u001B[C";
const NOTE_COUNT = 12;

const ColorSchema = z.union([z.string(), z.number()]);
const ColorsSchema = z.record(z.string(), ColorSchema);
const ThemeFileSchema = z.object({ vars: ColorsSchema, colors: ColorsSchema });
const TierSchema = z.object({ chain: z.array(z.string()) });
const TiersFileSchema = z.object({ tiers: z.record(z.string(), TierSchema) });

const ComponentSchema = z.custom<{
  readonly render: (width: number) => string[];
  readonly handleInput: (data: string) => void;
  readonly handleMouse: (event: TuiMouseEvent) => unknown;
  readonly dispose: () => void;
}>();

function loadTheme(): Theme {
  const source: unknown = JSON.parse(readFileSync(join(ROOT, "themes", "ypi.json"), "utf8"));
  const file = ThemeFileSchema.parse(source);
  const colors = Object.fromEntries(
    Object.entries(file.colors).map(([token, value]) => [token, file.vars[value] ?? value]),
  );
  const theme: unknown = Reflect.construct(Theme, [colors, colors, "truecolor"]);
  assert.ok(theme instanceof Theme);
  return theme;
}

class Menu {
  public width = 100;
  private readonly component: z.infer<typeof ComponentSchema>;

  public constructor(component: z.infer<typeof ComponentSchema>) {
    this.component = component;
  }

  public lines(): readonly string[] {
    return this.component.render(this.width).map((line) => stripTerminalSequences(line));
  }

  public text(): string {
    return this.lines().join("\n");
  }

  public press(...keys: readonly string[]): void {
    for (const key of keys) {
      this.component.render(this.width);
      this.component.handleInput(key);
    }
  }

  public mouse(label: string, type: "click" | "wheel"): void {
    const lines = this.lines();
    const y = lines.findIndex((line) => line.includes(label));
    assert.notEqual(y, -1, `${label} is not on screen:\n${lines.join("\n")}`);
    const x = visibleWidth((lines[y] ?? "").split(label)[0] ?? "");
    const at = { x, y, screenX: x, screenY: y, width: this.width, height: lines.length };
    const keys = { shift: false, alt: false, ctrl: false };
    this.component.handleMouse({ type, button: "left", wheelDelta: 1, ...at, ...keys });
  }
}

const assertFills = (menu: Menu): void => {
  for (let width = 24; width <= 150; width += 1) {
    menu.width = width;
    for (const line of menu.lines()) assert.equal(visibleWidth(line), width, line);
  }
};

interface Harness {
  readonly tiersPath: string;
  readonly memoryDir: string;
  readonly titles: string[];
  readonly drafts: string[];
  readonly writeTiers: (tiers: object, rest?: object) => void;
  readonly chains: () => Record<string, readonly string[]>;
  readonly open: (
    tab: string,
    visits: readonly ((menu: Menu) => void)[],
    edits?: readonly ((draft: string) => string | undefined)[],
  ) => Promise<void>;
  readonly activeModel: () => string | undefined;
  readonly useTier: (name: string) => Promise<void>;
}

async function createHarness(t: TestContext, tiers: object, rest: object = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "ypi-menus-"));
  const agentDir = join(dir, "agent");
  const memoryDir = join(dir, "memory-home", "profiles", "main", "memory");
  mkdirSync(agentDir);
  mkdirSync(memoryDir, { recursive: true });
  const tiersPath = join(agentDir, "tiers.json");
  const writeTiers = (value: object, more: object = {}): void => {
    writeFileSync(tiersPath, JSON.stringify({ tiers: value, ...more }));
  };
  writeTiers(tiers, rest);

  const env = {
    PI_CODING_AGENT_DIR: agentDir,
    OPTCHAT_HOME: join(dir, "memory-home"),
    PI_TIERS_CONFIG: tiersPath,
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);

  initTheme("dark");
  const theme = loadTheme();
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [join(ROOT, "node_modules", "pi-tiers", "src", "index.ts")],
    extensionFactories: [ypiHub],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
  });
  await session.bindExtensions({});
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const titles: string[] = [];
  const drafts: string[] = [];
  const registry = (): ModelRegistry => new ModelRegistry(session.modelRuntime);

  const open: Harness["open"] = async (tab, visits, edits = []) => {
    const queue = [...visits];
    const answers = [...edits];
    const command = session.extensionRunner.getCommand("ypi");
    assert.ok(command !== undefined);
    const context: unknown = {
      mode: "tui",
      modelRegistry: registry(),
      get model() {
        return session.model;
      },
      isIdle: () => true,
      reload: () => session.reload(),
      ui: {
        notify: (message: string) => {
          assert.fail(message);
        },
        editor: (title: string, draft: string) => {
          titles.push(title);
          drafts.push(draft);
          return Promise.resolve(answers.shift()?.(draft));
        },
        custom: (create: (...args: unknown[]) => unknown) => {
          let exit: unknown;
          const tui = { terminal: { rows: 24 }, requestRender: () => undefined };
          const component = ComponentSchema.parse(
            create(tui, theme, {}, (value: unknown) => {
              exit = value;
            }),
          );
          const menu = new Menu(component);
          queue.shift()?.(menu);
          if (exit === undefined) component.handleInput("\u0003");
          component.dispose();
          return Promise.resolve(exit);
        },
      },
    };
    await Reflect.apply(command.handler, command, [tab, context]);
    assert.equal(queue.length, 0, "every planned visit to the menu must happen");
  };

  return {
    tiersPath,
    memoryDir,
    titles,
    drafts,
    writeTiers,
    chains: () => {
      const file = TiersFileSchema.parse(JSON.parse(readFileSync(tiersPath, "utf8")));
      return Object.fromEntries(
        Object.entries(file.tiers).map(([name, { chain }]) => [name, chain]),
      );
    },
    open,
    activeModel: () => session.model?.id,
    useTier: async (name) => {
      const model = registry().find("tier", name);
      assert.ok(model !== undefined);
      await session.setModel(model);
    },
  };
}

const TWO_TIERS = {
  day: { chain: ["one/alpha:high", "one/beta:low"] },
  night: { chain: ["one/beta:low"] },
};

void test("an edit made elsewhere survives edits and undo in an open tier menu", async (t) => {
  const { open, writeTiers, chains } = await createHarness(t, TWO_TIERS);
  await open("tiers", [
    (menu) => {
      menu.press(DOWN, ENTER, RIGHT);
      assert.deepEqual(chains()["night"], ["one/beta:medium"]);
      const elsewhere = { ...TWO_TIERS, day: { chain: ["one/alpha:xhigh"] } };
      menu.lines();
      writeTiers(elsewhere);
      menu.press("z", RIGHT);
      assert.deepEqual(chains(), { day: ["one/alpha:xhigh"], night: ["one/beta:medium"] });
    },
  ]);
});

void test("deleting asks about the tier on screen and undo can be retried after a failed write", async (t) => {
  const { open, tiersPath, chains } = await createHarness(t, TWO_TIERS);
  await open("tiers", [
    (menu) => {
      menu.press("d");
      assert.match(menu.text(), /delete day\?/u);
      menu.mouse("day", "wheel");
      menu.press("d");
      assert.match(menu.text(), /delete night\?/u);
      assert.deepEqual(Object.keys(chains()), ["day", "night"]);
      menu.press("d");
      assert.deepEqual(Object.keys(chains()), ["day"]);
      if (process.getuid?.() !== 0) {
        chmodSync(resolve(tiersPath, ".."), 0o500);
        menu.press("z");
        chmodSync(resolve(tiersPath, ".."), 0o700);
        assert.match(menu.text(), /EACCES/u);
      }
      menu.press("z");
      assert.deepEqual(chains(), {
        day: ["one/alpha:high", "one/beta:low"],
        night: ["one/beta:low"],
      });
    },
  ]);
});

void test("the tier menu never saves an auto setup that pi-tiers would refuse", async (t) => {
  const described = { day: { description: "Daily work.", chain: ["one/alpha:high"] } };
  const auto = { auto: { classifier: "one/alpha" } };
  const { open, chains, tiersPath } = await createHarness(t, described, auto);
  const before = readFileSync(tiersPath, "utf8");
  await open("tiers", [
    (menu) => {
      menu.press("n", "night", ENTER, ENTER);
      assert.match(menu.text(), /night needs a description for auto/u);
      menu.press(ESCAPE, "t");
      assert.match(menu.text(), /auto needs at least one tier/u);
      assert.equal(readFileSync(tiersPath, "utf8"), before);
      menu.press("n", "night", ENTER, "Overnight jobs.", ENTER);
      assert.deepEqual(chains(), { day: ["one/alpha:high"], night: ["one/alpha:high"] });
    },
  ]);
});

void test("a new tier can be used at once, and the tier in use cannot be removed", async (t) => {
  const { open, chains, activeModel, useTier } = await createHarness(t, TWO_TIERS);
  await useTier("day");
  await open("tiers", [
    (menu) => {
      menu.press("d");
      assert.match(menu.text(), /day is in use here, switch to another tier/u);
      menu.press("n", "dawn", ENTER, ENTER, ESCAPE, "u");
      assert.match(menu.text(), /● dawn/u);
    },
  ]);
  assert.equal(activeModel(), "dawn");
  await open("tiers", [
    (menu) => {
      menu.mouse("day", "click");
      menu.press("d", "d");
    },
  ]);
  assert.deepEqual(Object.keys(chains()), ["night", "dawn"]);
  await assert.rejects(useTier("day"));
});

void test("broken tiers.json opens for repair and keeps the draft until it is valid", async (t) => {
  const { open, tiersPath, drafts, titles, chains } = await createHarness(t, TWO_TIERS);
  const fixed = JSON.stringify({ tiers: { day: { chain: ["one/alpha:low"] } } });
  await open(
    "tiers",
    [
      (menu) => {
        writeFileSync(tiersPath, "{");
        menu.press("j");
      },
      (menu) => {
        assert.match(menu.text(), /day/u);
      },
    ],
    [() => "{ still broken", () => fixed],
  );
  assert.deepEqual(drafts, ["{", "{ still broken"]);
  assert.match(titles[1] ?? "", /^tiers\.json is not saved: /u);
  assert.deepEqual(chains(), { day: ["one/alpha:low"] });
});

void test("a note changed during editing is offered next to the edit instead of overwritten", async (t) => {
  const { open, memoryDir, drafts } = await createHarness(t, TWO_TIERS);
  const note = join(memoryDir, "style.md");
  writeFileSync(note, "original");
  await open(
    "memory",
    [
      (menu) => {
        menu.press("e");
      },
      (menu) => {
        assert.match(menu.text(), /mine and theirs/u);
      },
    ],
    [
      () => {
        writeFileSync(note, "theirs");
        return "mine";
      },
      () => {
        assert.equal(readFileSync(note, "utf8"), "theirs");
        return "mine and theirs";
      },
    ],
  );
  assert.match(drafts[1] ?? "", /mine\n=======\ntheirs/u);
  assert.equal(readFileSync(note, "utf8"), "mine and theirs");
});

void test("the memory menu survives odd files, finds any script, and protects the index", async (t) => {
  const { open, memoryDir } = await createHarness(t, TWO_TIERS);
  mkdirSync(join(memoryDir, "folder.md"));
  writeFileSync(join(memoryDir, "memory.md"), "- [東京](東京.md)\n- [Paris](paris.md)");
  writeFileSync(join(memoryDir, "東京.md"), "office");
  writeFileSync(join(memoryDir, "paris.md"), "cafe");
  const ignoresCase = existsSync(join(memoryDir, "MEMORY.md"));
  await open("memory", [
    (menu) => {
      assert.doesNotMatch(menu.text(), /folder/u);
      if (ignoresCase) assert.doesNotMatch(menu.text(), /● memory/u);
      menu.press("/", "東");
      assert.match(menu.text(), /東京/u);
      assert.doesNotMatch(menu.text(), /paris/iu);
      menu.press(ENTER, "d");
      unlinkSync(join(memoryDir, "東京.md"));
      menu.press("d", ESCAPE);
      assert.match(menu.text(), /paris/u);
      assert.doesNotMatch(menu.text(), /● 東京/u);
    },
  ]);
  assert.match(readFileSync(join(memoryDir, "memory.md"), "utf8"), /Paris/u);
});

void test("menus fill every width exactly, work by mouse when narrow, and stop when too small", async (t) => {
  const chain = Array.from({ length: NOTE_COUNT }, (_, index) => `openai-codex/model${index}:high`);
  const { open, tiersPath, memoryDir, chains } = await createHarness(t, { day: { chain } });
  const quotaDir = join(resolve(tiersPath, ".."), "tiers", "quota");
  mkdirSync(quotaDir, { recursive: true });
  writeFileSync(
    join(quotaDir, "openai-codex.json"),
    JSON.stringify({ reading: { windows: [{ label: "5h", remainingPercent: 80 }] } }),
  );
  writeFileSync(join(memoryDir, "keep.md"), "keep");

  await open("tiers", [
    (menu) => {
      assertFills(menu);
      menu.width = 30;
      menu.mouse("day", "click");
      menu.press(...chain.map(() => DOWN));
      assert.match(menu.text(), /model11/u);
      menu.press("d");
      assert.equal(chains()["day"]?.includes("openai-codex/model11:high"), false);
      menu.press(UP);
      assertFills(menu);
      menu.width = 30;
      menu.mouse("‹ back", "click");
      assert.match(menu.text(), /\+ new tier/u);
    },
  ]);
  await open("memory", [
    (menu) => {
      menu.width = 21;
      assert.match(menu.text().replaceAll("\n", " "), /too small, esc closes/u);
      menu.press("d", "d");
      assert.equal(existsSync(join(memoryDir, "keep.md")), true);
      menu.width = 80;
      menu.press("d", "d");
      assert.equal(existsSync(join(memoryDir, "keep.md")), false);
    },
  ]);
});

void test("the activity label keeps emoji whole", () => {
  const border = renderActivityBorder({
    width: 80,
    theme: loadTheme(),
    snapshot: {
      phase: "thinking",
      startedAt: 1,
      waitingSince: 1,
      detail: undefined,
      activeToolCount: 0,
    },
    provider: "🚀 lab",
    detachable: false,
    tick: 1,
    hiddenLineCount: 0,
  });
  const onTerminal = stripTerminalSequences(Buffer.from(border).toString());
  assert.match(onTerminal, /waiting on 🚀 lab/u);
});
