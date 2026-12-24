import { blend, pad, type Theme } from "./visuals.ts";

const SAIL = "◿│◣";
const HULL_LEFT = "╲";
const HULL_RIGHT = "╱";
const HULL_WIDTH = 5;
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

interface ShipScene {
  readonly sky: string;
  readonly water: string;
}

export interface Ship {
  readonly tick: (sailing: boolean) => void;
  readonly moving: () => boolean;
  readonly render: (theme: Theme, width: number, skyRight: string, now?: Date) => ShipScene;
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

export function createShip(): Ship {
  let position = 2;
  let direction = 1;
  let ticks = 0;
  let swell = 0;
  let span = 0;

  const waterRow = (theme: Theme, width: number): string => {
    const center = position + Math.floor(HULL_WIDTH / 2);
    const drift = (direction * (ticks % TICKS_PER_MOVE)) / TICKS_PER_MOVE;
    const deep = blend(theme.colors.mdLink, theme.colors.border, 0.55);
    const boat = theme.colors.warning;
    let output = "";
    for (let column = 0; column < width; column += 1) {
      const offset = column - position;
      if (offset === 0 || offset === HULL_WIDTH - 1) {
        output += theme.style(offset === 0 ? HULL_LEFT : HULL_RIGHT, { fg: boat });
        continue;
      }
      if (offset > 0 && offset < HULL_WIDTH - 1) {
        output += theme.style(SWELL[0], { fg: boat });
        continue;
      }
      const height = waveHeight(column - center - drift) * swell;
      const glyph = SWELL[Math.round(height * CREST)] ?? SWELL[0];
      output += theme.style(glyph, { fg: blend(deep, theme.colors.mdLink, height) });
    }
    return output;
  };

  const skyRow = (theme: Theme, width: number, right: string, now: Date): string => {
    const cells: string[] = Array.from({ length: width }, () => " ");
    if (isNight(now)) {
      for (let slot = 0; slot * STAR_SPACING < width; slot += 1) {
        const column = slot * STAR_SPACING + (scatter(slot + 7) % STAR_SPACING);
        if (column >= width) continue;
        const phase = (Math.floor(ticks / 3) + (scatter(slot + 31) % 9)) % 9;
        const bright = phase === 0;
        cells[column] = theme.style(bright ? "✦" : "·", {
          fg: blend(
            theme.colors.border,
            theme.colors.text,
            bright ? 0.75 : phase < 3 ? 0.35 : 0.12,
          ),
        });
      }
    }
    const boat = theme.style(SAIL, { fg: theme.colors.warning });
    const sailAt = position + 1;
    const left = cells.slice(0, sailAt).join("");
    const rest = cells.slice(sailAt + SAIL.length).join("");
    const orb = isNight(now) ? theme.fg("muted", "☾") : theme.fg("warning", "☼");
    const tail = right.length > 0 ? `${orb} ${right}` : orb;
    const row = left + boat + rest;
    const room = width - (right.length > 0 ? 9 : 2);
    return `${pad(row, room).replace("…", " ")}${tail}`;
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
      return { sky: skyRow(theme, width, skyRight, now), water: waterRow(theme, width) };
    },
  };
}
