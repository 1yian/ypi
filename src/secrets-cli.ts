import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSecretFilterConfig } from "./config.ts";
import { isDistinctive, SecretMatcher } from "./secret-matcher.ts";
import { readSecrets } from "./secret-source.ts";

const SECRETS_HELP = [
  "ypi secrets - Find or hide known secrets in files, showing their names and never their values",
  "",
  "Usage:",
  "  ypi secrets scan <path>...   Count secrets per file, changing nothing",
  "  ypi secrets mask <path>...   Overwrite each one with its name, at the same length",
  "  ypi secrets weak             Name the secrets too short or plain to look for",
  "",
  "Folders are searched whole, links are not followed. Masking keeps a file's size and date,",
  "so it is safe for logs and JSON that another program is still adding to.",
  'The secrets come from "secretFilter" in optchat.json.',
].join("\n");

function* filesUnder(path: string): Generator<string> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() === true) yield path;
  if (stat?.isDirectory() !== true) return;
  for (const name of readdirSync(path)) yield* filesUnder(join(path, name));
}

function* filesUnderAll(paths: readonly string[]): Generator<string> {
  for (const path of paths) yield* filesUnder(resolve(path));
}

function countLine(path: string, found: ReadonlyMap<string, number>): string {
  const counts = [...found].map(([label, count]) => `${label} x${count}`);
  return `${path}\t${counts.join(", ")}\n`;
}

export async function runSecretsCli(argv: readonly string[]): Promise<number> {
  const [verb, ...paths] = argv;
  const usable = verb === "weak" ? paths.length === 0 : paths.length > 0;
  if (!usable || (verb !== "scan" && verb !== "mask" && verb !== "weak")) {
    process.stdout.write(`${SECRETS_HELP}\n`);
    return verb === undefined || verb === "--help" || verb === "-h" ? 0 : 2;
  }
  const config = loadSecretFilterConfig();
  if (config === undefined) {
    process.stderr.write('ypi secrets needs "secretFilter" in optchat.json.\n');
    return 1;
  }
  const secrets = await readSecrets(config.command);
  if (verb === "weak") {
    const weak = secrets.filter(({ value }) => !isDistinctive(value));
    process.stdout.write(weak.map(({ label }) => `${label}\n`).join(""));
    return 0;
  }
  const matcher = new SecretMatcher(secrets);
  let unread = 0;
  for (const path of filesUnderAll(paths)) {
    try {
      const found = matcher.scanFile(path, { mask: verb === "mask" });
      if (found.size > 0) process.stdout.write(countLine(path, found));
    } catch (error) {
      unread += 1;
      process.stderr.write(`${path}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  return unread === 0 ? 0 : 1;
}
