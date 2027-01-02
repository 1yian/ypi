#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chatOwner, drawOnlyRecentMessages } from "./chats.ts";
import { runSpawnCli } from "./crew.ts";
import { runDreamCli } from "./dream.ts";
import { runNotifyCli } from "./inbox.ts";
import { buildPiLaunchPlan, formatYpiHelp, type LaunchPlan } from "./launch.ts";
import { runRecallCli } from "./recall.ts";
import { runScheduleCli } from "./schedule-cli.ts";
import { runSecretsCli } from "./secrets-cli.ts";

const argv = process.argv.slice(2);

if (argv[0] === "dream") {
  const code = await runDreamCli(argv.slice(1));
  process.exit(code);
}

if (argv[0] === "notify") {
  process.exit(await runNotifyCli(argv.slice(1)));
}

if (argv[0] === "recall") {
  process.exit(await runRecallCli(argv.slice(1)));
}

if (argv[0] === "schedule") {
  process.exit(await runScheduleCli(argv.slice(1)));
}

if (argv[0] === "secrets") {
  process.exit(await runSecretsCli(argv.slice(1)));
}

if (argv[0] === "spawn") {
  process.exit(await runSpawnCli(argv.slice(1)));
}

function fail(message: string): never {
  process.stderr.write(`ypi: ${message}\n`);
  process.exit(1);
}

function planLaunch(): LaunchPlan {
  try {
    return buildPiLaunchPlan(argv);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const plan = planLaunch();

if (plan.kind === "help") {
  process.stdout.write(`${formatYpiHelp()}\n`);
  process.exit(0);
}

if (plan.chat !== undefined) {
  const owner = await chatOwner(plan.chat.dir);
  if (owner !== undefined) fail(`chat ${plan.chat.name} is already open: ${owner}`);
  if (plan.chat.file !== undefined) drawOnlyRecentMessages(plan.chat.file);
}

const child = spawn(plan.piBin, [...plan.args], {
  stdio: "inherit",
  env: plan.env !== undefined ? { ...process.env, ...plan.env } : process.env,
});

process.on("SIGINT", () => undefined);
process.on("SIGTERM", () => {
  child.kill("SIGTERM");
});

child.on("error", (error) => {
  process.stderr.write(`ypi: failed to launch ${plan.piBin}: ${error.message}\n`);
  process.exit(127);
});

child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
