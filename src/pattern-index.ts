export interface Pattern {
  readonly text: string;
  readonly label: string;
}

interface Hit {
  readonly start: number;
  readonly pattern: Pattern;
}

const INDEXED_CHARACTERS = 4;
const SHIFT = 32;
const INDEX_SIZE = SHIFT ** INDEXED_CHARACTERS;

function step(hash: number, code: number): number {
  return (hash * SHIFT + code) % INDEX_SIZE;
}

export class PatternIndex {
  private readonly present = new Uint8Array(INDEX_SIZE);
  private readonly byStart = new Map<number, Pattern[]>();
  public readonly longest: number;

  public constructor(patterns: readonly Pattern[]) {
    const longestFirst = patterns.toSorted((a, b) => b.text.length - a.text.length);
    this.longest = longestFirst[0]?.text.length ?? 0;
    for (const pattern of longestFirst) {
      let hash = 0;
      for (let i = 0; i < INDEXED_CHARACTERS; i += 1)
        hash = step(hash, pattern.text.codePointAt(i) ?? 0);
      this.present[hash] = 1;
      const same = this.byStart.get(hash);
      if (same === undefined) this.byStart.set(hash, [pattern]);
      else same.push(pattern);
    }
  }

  public find(text: string): Hit[] {
    const hits: Hit[] = [];
    let hash = 0;
    let free = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = step(hash, text.codePointAt(i) ?? 0);
      if (this.present[hash] === 0) continue;
      const start = i - INDEXED_CHARACTERS + 1;
      if (start < free) continue;
      const pattern = this.byStart.get(hash)?.find((one) => text.startsWith(one.text, start));
      if (pattern === undefined) continue;
      hits.push({ start, pattern });
      free = start + pattern.text.length;
    }
    return hits;
  }
}
