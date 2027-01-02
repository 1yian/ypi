import { closeSync, fstatSync, futimesSync, openSync, readSync, writeSync } from "node:fs";
import { type Pattern, PatternIndex } from "./pattern-index.ts";

export interface Secret {
  readonly label: string;
  readonly value: string;
}

const SHORTEST = 8;
const SHORTEST_OF_ONE_KIND = 16;
const FEWEST_DIFFERENT_CHARACTERS = 5;
const CHARACTER_KINDS = [/[a-z]/u, /[A-Z]/u, /\d/u, /[^A-Za-z0-9\s]/u];

const FILE_CHUNK_BYTES = 8 * 1024 * 1024;

const NEVER_TEXT = new Set([
  "signature",
  "thinkingSignature",
  "textSignature",
  "thoughtSignature",
  "encrypted_content",
]);

export function isDistinctive(value: string): boolean {
  if (value.length < SHORTEST || new Set(value).size < FEWEST_DIFFERENT_CHARACTERS) return false;
  if (/^\d+$/u.test(value)) return false;
  const kinds = CHARACTER_KINDS.filter((kind) => kind.test(value)).length;
  const lettersOnly = /^[a-z]+$/iu.test(value);
  return value.length >= SHORTEST_OF_ONE_KIND || (kinds >= 2 && !lettersOnly);
}

function insideJson(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

function insideBase64(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const from = Math.ceil((offset * 8) / 6);
    const to = Math.floor(((offset + bytes.length) * 8) / 6);
    return encoded.slice(from, to);
  });
}

function writtenForms(value: string): string[] {
  const json = insideJson(value);
  const url = encodeURIComponent(value);
  const base64 = insideBase64(value);
  return [
    value,
    json,
    insideJson(json),
    url,
    url.replaceAll("%20", "+"),
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    value.replaceAll("'", String.raw`'\''`),
    ...base64,
    ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
  ];
}

function plainLabel(label: string): string {
  return label.replaceAll(/[^\w .@()/:-]+/gu, " ").trim();
}

function collectPatterns(secrets: readonly Secret[]): Pattern[] {
  const labels = new Map<string, string>();
  for (const { label, value } of secrets) {
    if (!isDistinctive(value)) continue;
    for (const text of writtenForms(value)) {
      if (text.length >= SHORTEST && !labels.has(text)) labels.set(text, plainLabel(label));
    }
  }
  return [...labels].map(([text, label]) => ({ text, label }));
}

function isLeftAlone(block: object): boolean {
  if (!("type" in block)) return false;
  const isImage = block.type === "image" || block.type === "base64";
  return isImage || (block.type === "thinking" && "signature" in block);
}

function sameLength(label: string, length: number): string {
  const name = label.split(": ").at(-1) ?? label;
  return `[${name.slice(0, length - 2)}]`.padEnd(length, "*");
}

export class SecretMatcher {
  private readonly texts: PatternIndex;
  private readonly bytes: PatternIndex;

  public constructor(secrets: readonly Secret[]) {
    const patterns = collectPatterns(secrets);
    this.texts = new PatternIndex(patterns);
    this.bytes = new PatternIndex(
      patterns.map(({ text, label }) => ({ text: Buffer.from(text).toString("latin1"), label })),
    );
  }

  public hide(text: string): string {
    const hits = this.texts.find(text);
    if (hits.length === 0) return text;
    let shown = "";
    let from = 0;
    for (const { start, pattern } of hits) {
      shown += `${text.slice(from, start)}[${pattern.label}]`;
      from = start + pattern.text.length;
    }
    return shown + text.slice(from);
  }

  public hideAll<T>(value: T): T;
  public hideAll(value: unknown): unknown {
    return this.hideIn(value);
  }

  private hideIn(value: unknown): unknown {
    if (typeof value === "string") {
      return value.startsWith("data:image/") ? value : this.hide(value);
    }
    if (Array.isArray(value)) {
      const before: readonly unknown[] = value;
      const after = before.map((item) => this.hideIn(item));
      return after.some((item, i) => item !== before[i]) ? after : before;
    }
    if (typeof value !== "object" || value === null || isLeftAlone(value)) return value;
    const entries: readonly [string, unknown][] = Object.entries(value);
    const hidden = entries.map(([key, item]): [string, unknown] => [
      key,
      NEVER_TEXT.has(key) ? item : this.hideIn(item),
    ]);
    return hidden.some(([, item], i) => item !== entries[i]?.[1])
      ? Object.fromEntries(hidden)
      : value;
  }

  public scanFile(path: string, { mask }: { readonly mask: boolean }): Map<string, number> {
    const found = new Map<string, number>();
    const fd = openSync(path, mask ? "r+" : "r");
    try {
      const { size, atimeMs, mtimeMs } = fstatSync(fd);
      const overlap = Math.max(0, this.bytes.longest - 1);
      const buffer = Buffer.alloc(Math.min(size, FILE_CHUNK_BYTES + overlap));
      let at = 0;
      while (at < size) {
        const read = readSync(fd, buffer, 0, buffer.length, at);
        if (read === 0) break;
        const last = at + read >= size;
        const own = last ? read : FILE_CHUNK_BYTES;
        let next = at + own;
        for (const { start, pattern } of this.bytes.find(buffer.toString("latin1", 0, read))) {
          if (start >= own) break;
          const { length } = pattern.text;
          found.set(pattern.label, (found.get(pattern.label) ?? 0) + 1);
          if (mask) writeSync(fd, sameLength(pattern.label, length), at + start, "latin1");
          next = Math.max(next, at + start + length);
        }
        at = next;
      }
      if (mask && found.size > 0) futimesSync(fd, atimeMs / 1000, mtimeMs / 1000);
      return found;
    } finally {
      closeSync(fd);
    }
  }
}
