import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SecretFilterConfig } from "./config.ts";
import { type Secret, SecretMatcher } from "./secret-matcher.ts";

const LARGEST_LIST_BYTES = 64 * 1024 * 1024;
const LONGEST_READ_MS = 20_000;
const RETRY_AFTER_MS = 500;

const SecretsSchema = z.array(z.object({ label: z.string(), value: z.string() }));

function outputOf(command: string): Promise<string> {
  const limits = { maxBuffer: LARGEST_LIST_BYTES, timeout: LONGEST_READ_MS };
  return new Promise((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], limits, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(stderr.trim() || `${command} failed`));
    });
  });
}

export async function readSecrets(command: string): Promise<readonly Secret[]> {
  const output = await outputOf(command);
  try {
    return SecretsSchema.parse(JSON.parse(output));
  } catch {
    throw new Error(`${command} did not print a list of secrets`);
  }
}

async function readSecretsPatiently(command: string): Promise<readonly Secret[]> {
  try {
    return await readSecrets(command);
  } catch {
    await delay(RETRY_AFTER_MS);
    return readSecrets(command);
  }
}

function changedAt(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

export class SecretSource {
  public matcher = new SecretMatcher([]);
  public problem: string | undefined;
  private seen: string | undefined;
  private reading: Promise<void> | undefined;
  private readonly config: SecretFilterConfig;

  public constructor(config: SecretFilterConfig) {
    this.config = config;
  }

  public async refresh(): Promise<void> {
    await this.reading;
    const now = this.config.watch.map((path) => changedAt(path)).join(" ");
    if (now === this.seen) return;
    this.seen = now;
    this.reading = this.read();
    await this.reading;
  }

  private async read(): Promise<void> {
    try {
      const secrets = await readSecretsPatiently(this.config.command);
      this.matcher = new SecretMatcher(secrets);
      this.problem = undefined;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      this.seen = undefined;
    } finally {
      this.reading = undefined;
    }
  }
}
