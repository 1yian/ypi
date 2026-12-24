import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export function spawnDreamWorker(
  memoryHome: string,
  args: readonly string[],
  onFinished?: (code: number, stdout: string, stderr: string) => void,
): void {
  const binPath = resolve(import.meta.dirname, "bin.ts");
  if (!existsSync(binPath)) return;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPTCHAT_HOME: memoryHome,
  };
  if (onFinished === undefined) {
    const child = spawn(process.execPath, [binPath, "dream", ...args], {
      stdio: "ignore",
      detached: true,
      env,
    });
    child.on("error", () => undefined);
    child.unref();
    return;
  }

  const child = spawn(process.execPath, [binPath, "dream", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", (error) => {
    onFinished(1, stdout, error.message);
  });
  child.on("close", (code) => {
    onFinished(code ?? 1, stdout.trim(), stderr.trim());
  });
}
