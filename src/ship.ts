import { visibleWidth } from "@earendil-works/pi-tui";
import { blend, type PaintColor, type Theme } from "./visuals.ts";

const RISE = "\u{E0BA}";
const FALL = "\u{E0B8}";
const STERN = "\u{E0BE}";
const BOW = "\u{E0BC}";
const MIRRORED = new Map([
  [RISE, FALL],
  [FALL, RISE],
  [STERN, BOW],
  [BOW, STERN],
]);
const HULL_WIDTH = 7;
const RIGGING = [
  [{ column: 3, glyph: RISE, part: "main" }],
  [
    { column: 2, glyph: RISE, part: "main" },
    { column: 3, glyph: "█", part: "main" },
    { column: 4, glyph: FALL, part: "jib" },
  ],
] as const;
const BOW_WAVE = [0.7, 0.35] as const;
const WAKE = [0.35] as const;
const SUN = "\u{F0599} ";
const MOON = "\u{F0594} ";
const SWELL = ["▁", "▂", "▃", "▄"] as const;
const CREST = SWELL.length - 1;
const HALF_WAVE_MIN = 9;
const HALF_WAVE_SPAN = 5;
const TROUGH_RADIUS = 5;
const TICKS_PER_MOVE = 4;
const SWELL_STEP = 0.12;
const STAR_SPACING = 11;
const NIGHT_START = 18;
const NIGHT_END = 6;

export const SHIP_TICK_MS = 220;
export const SHIP_MIN_WIDTH = 24;
export const SHIP_SKY_ROWS = RIGGING.length;

export interface Ship {
  readonly tick: (sailing: boolean) => void;
  readonly moving: () => boolean;
  readonly render: (theme: Theme, width: number, skyRight: string, now?: Date) => string[];
}

function scatter(seed: number): number {
  let value = Math.imul(seed + 1, 2_654_435_761);
  value = Math.imul(value - Math.floor(value / 65_536), 2_146_121_005);
  return Math.abs(value);
}

function halfWave(index: number, leftward: boolean): number {
  return HALF_WAVE_MIN + (scatter(index + (leftward ? 101 : 0)) % HALF_WAVE_SPAN);
}

function smooth(value: number): number {
  const bounded = Math.max(0, Math.min(1, value));
  return bounded * bounded * (3 - 2 * bounded);
}

function waveHeight(distance: number): number {
  if (Math.abs(distance) <= TROUGH_RADIUS) return 0;
  let rest = Math.abs(distance) - TROUGH_RADIUS;
  let rising = true;
  for (let index = 0; ; index += 1) {
    const length = halfWave(index, distance < 0);
    if (rest <= length) {
      const eased = smooth(rest / length);
      return rising ? eased : 1 - eased;
    }
    rest -= length;
    rising = !rising;
  }
}

function isNight(now: Date): boolean {
  return now.getHours() >= NIGHT_START || now.getHours() < NIGHT_END;
}

function paintBoat(theme: Theme): Readonly<Record<"main" | "jib" | "hull", PaintColor>> {
  const { warning, error, text, border } = theme.colors;
  return {
    main: blend(warning, text, 0.75),
    jib: warning,
    hull: blend(blend(warning, error, 0.4), border, 0.22),
  };
}

export function createShip(): Ship {
  let position = 2;
  let direction = 1;
  let ticks = 0;
  let swell = 0;
  let span = 0;

  const facing = (glyph: string): string =>
    direction > 0 ? glyph : (MIRRORED.get(glyph) ?? glyph);

  const boatColumn = (column: number): number =>
    position + (direction > 0 ? column : HULL_WIDTH - 1 - column);

  const displacedWater = (offset: number): number => {
    const ahead = direction > 0 ? offset - HULL_WIDTH : -offset - 1;
    const behind = direction > 0 ? -offset - 1 : offset - HULL_WIDTH;
    return BOW_WAVE[ahead] ?? WAKE[behind] ?? 0;
  };

  const waterRow = (theme: Theme, width: number): string => {
    const center = position + Math.floor(HULL_WIDTH / 2);
    const drift = (direction * (ticks % TICKS_PER_MOVE)) / TICKS_PER_MOVE;
    const deep = blend(theme.colors.mdLink, theme.colors.border, 0.55);
    const { hull } = paintBoat(theme);
    const spray = swell > 0 ? { bg: blend(theme.colors.border, deep, swell) } : {};
    let output = "";
    for (let column = 0; column < width; column += 1) {
      const offset = column - position;
      if (offset === 0 || offset === HULL_WIDTH - 1) {
        output += theme.style(offset === 0 ? STERN : BOW, { fg: hull, ...spray });
        continue;
      }
      if (offset > 0 && offset < HULL_WIDTH - 1) {
        output += theme.style("█", { fg: hull });
        continue;
      }
      const height = Math.max(waveHeight(column - center - drift), displacedWater(offset)) * swell;
      const glyph = SWELL[Math.round(height * CREST)] ?? SWELL[0];
      output += theme.style(glyph, { fg: blend(deep, theme.colors.mdLink, height) });
    }
    return output;
  };

  const star = (theme: Theme, slot: number): string => {
    const phase = (Math.floor(ticks / 3) + (scatter(slot + 31) % 9)) % 9;
    const bright = phase === 0;
    return theme.style(bright ? "✦" : "·", {
      fg: blend(theme.colors.border, theme.colors.text, bright ? 0.75 : phase < 3 ? 0.35 : 0.12),
    });
  };

  const skyRow = (theme: Theme, width: number, row: number, night: boolean): string[] => {
    const cells: string[] = Array.from({ length: width }, () => " ");
    if (night) {
      for (let slot = row; slot * STAR_SPACING < width * SHIP_SKY_ROWS; slot += SHIP_SKY_ROWS) {
        const column =
          Math.floor((slot * STAR_SPACING) / SHIP_SKY_ROWS) + (scatter(slot + 7) % STAR_SPACING);
        if (column < width) cells[column] = star(theme, slot);
      }
    }
    const colors = paintBoat(theme);
    for (const { column, glyph, part } of RIGGING[row] ?? []) {
      cells[boatColumn(column)] = theme.style(facing(glyph), { fg: colors[part] });
    }
    return cells;
  };

  return {
    tick(sailing) {
      ticks += 1;
      swell = Math.max(0, Math.min(1, swell + (sailing ? SWELL_STEP : -SWELL_STEP)));
      if (!sailing || ticks % TICKS_PER_MOVE !== 0) return;
      position += direction;
      if (position >= span) direction = -1;
      else if (position <= 0) direction = 1;
      position = Math.max(0, Math.min(span, position));
    },
    moving: () => swell > 0,
    render(theme, width, skyRight, now = new Date()) {
      span = Math.max(0, width - HULL_WIDTH - 12);
      position = Math.max(0, Math.min(span, position));
      const night = isNight(now);
      const { text, warning, border } = theme.colors;
      const orb = night
        ? theme.style(MOON, { fg: blend(text, border, 0.25) })
        : theme.style(SUN, { fg: warning });
      const tail = visibleWidth(skyRight) > 0 ? `${skyRight}  ${orb} ` : `${orb} `;
      const sky = RIGGING.map((_, row) => skyRow(theme, width, row, night));
      const [top = [], ...lower] = sky;
      return [
        top.slice(0, width - visibleWidth(tail)).join("") + tail,
        ...lower.map((cells) => cells.join("")),
        waterRow(theme, width),
      ];
    },
  };
}
