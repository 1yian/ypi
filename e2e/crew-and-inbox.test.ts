import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, getPriority, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createInbox } from "../src/inbox.ts";

const BIN = resolve(import.meta.dirname, "..", "src", "bin.ts");

const FAKE_PI = `#!/usr/bin/env node
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const id = args[args.indexOf("--session-id") + 1];
const task = args.at(-1);
if (task === "crash") process.exit(3);
if (task === "linger") {
writeFileSync(join(process.env.FAKE_HERDR_DIR, "worker"), String(process.pid));
setInterval(() => {}, 1000);
return;
}
if (task === "share") writeFileSync(join(process.env.FAKE_HERDR_DIR, "share"), require("node:os").getPriority() + " " + process.env.OMP_NUM_THREADS + " " + process.env.MKL_NUM_THREADS);
if (task.startsWith("change code")) writeFileSync("changed", "");
const dir = process.env.PI_CODING_AGENT_SESSION_DIR;
if (args.includes("--chat")) process.exit(4);
mkdirSync(dir, { recursive: true });
const say = (role, text) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
writeFileSync(join(dir, "2026_" + id + ".jsonl"), [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() }), say("user", task), say("assistant", "early note"), say("assistant", "answer to: " + task + (existsSync(process.env.YPI_FORK ?? "") ? " [forked]" : ""))].join("\\n") + "\\n");
`;

const FAKE_HERDR = `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_HERDR_DIR + "/calls", args.slice(0, 2).join(" ") + "\\n");
const reply = (result) => process.stdout.write(JSON.stringify({ result }));
const verb = args.slice(0, 2).join(" ");
if (verb === "workspace create") reply({ root_pane: { pane_id: "pane-of-" + args[args.indexOf("--label") + 1] } });
if (verb === "pane get") process.exit(process.env.FAKE_PANE_GONE ? 1 : 0);
if (verb === "pane run" && !process.env.FAKE_PANE_GONE) spawn("sh", ["-c", args[3]], { stdio: "ignore", detached: true }).unref();
`;

function setUp() {
  const dir = mkdtempSync(join(tmpdir(), "ypi-crew-e2e-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pi"), FAKE_PI, { mode: 0o755 });
  writeFileSync(join(bin, "herdr"), FAKE_HERDR, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    YPI_PI_BIN: join(bin, "pi"),
    PI_CODING_AGENT_DIR: join(dir, "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(dir, "kept sessions"),
    OPTCHAT_HOME: join(dir, "optchat"),
    YPI_IN_FORK: undefined,
    YPI_CHAT: "main",
    FAKE_HERDR_DIR: dir,
    HERDR_ENV: "",
  };
  const run = (args: readonly string[], extra: NodeJS.ProcessEnv = {}, input = "") =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, ...extra },
      input,
      timeout: 20_000,
    });
  const pipeLate = async (args: readonly string[], input: string) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: dir, env });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    const closed = once(child, "close");
    await delay(1500);
    child.stdin.end(input);
    await closed;
    return { status: child.exitCode, stdout };
  };
  const start = (args: readonly string[], extra: NodeJS.ProcessEnv = {}) =>
    spawn(process.execPath, [BIN, ...args], {
      cwd: dir,
      env: { ...env, ...extra },
      stdio: "ignore",
      detached: true,
    });
  return {
    dir,
    run,
    start,
    pipeLate,
    cleanUp: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

void test("ypi spawn returns the worker's final answer and reports a crash", () => {
  const { run, cleanUp } = setUp();
  try {
    const done = run(["spawn", "--name", "scout"], {}, 'it\'s a "quoted" $HOME task\n');
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout.trim(), 'answer to: it\'s a "quoted" $HOME task');

    const list = run(["spawn", "--name", "scout"], {}, "- first item\n- second item\n");
    assert.equal(list.stdout.trim(), "answer to: - first item\n- second item", list.stderr);

    const crashed = run(["spawn", "--name", "scout", "crash"]);
    assert.equal(crashed.status, 3);
    assert.match(crashed.stderr, /scout stopped early/u);

    assert.equal(run(["spawn", "no name given"]).status, 2);
  } finally {
    cleanUp();
  }
});

void test("a task or note piped in after the command starts is still read", async () => {
  const { pipeLate, cleanUp } = setUp();
  try {
    const late = await pipeLate(["spawn", "--name", "slow"], "written late");
    assert.equal(late.status, 0);
    assert.equal(late.stdout.trim(), "answer to: written late");
    const noted = await pipeLate(["notify"], "a late note");
    assert.equal(noted.status, 0);
  } finally {
    cleanUp();
  }
});

void test("inside Herdr, each worker gets a workspace named after it and still hands back its answer", () => {
  const { dir, run, cleanUp } = setUp();
  try {
    const first = run(["spawn", "--name", "subagent: Late taps", "it's first"], { HERDR_ENV: "1" });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /late-taps is working in Herdr pane pane-of-late-taps/u);
    assert.match(first.stdout, /answer to: it's first/u);

    const second = run(["spawn", "--name", "two", "second"], { HERDR_ENV: "1" });
    assert.match(second.stdout, /two is working in Herdr pane pane-of-two/u);
    assert.match(second.stdout, /answer to: second/u);

    const crashed = run(["spawn", "--name", "three", "crash"], { HERDR_ENV: "1" });
    assert.equal(crashed.status, 3);

    const closed = run(["spawn", "--name", "four", "x"], { HERDR_ENV: "1", FAKE_PANE_GONE: "1" });
    assert.equal(closed.status, 1, "a pane that vanishes ends the wait");
    assert.match(closed.stderr, /four stopped early/u);

    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    assert.equal(calls.filter((call) => call === "workspace create").length, 4);
  } finally {
    cleanUp();
  }
});

const git = (cwd: string, ...args: readonly string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
  });

void test("--worktree gives a worker its own branch and checkout, kept only when it holds work", () => {
  const { dir, run, cleanUp } = setUp();
  const repo = join(dir, "app");
  try {
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "start");
    const path = join(realpathSync(dir), "worktrees", "app", "fix-late-taps");
    const args = ["spawn", "--name", "Fix late taps", "--worktree", repo];

    const idle = run([...args, "look around"], { HOME: realpathSync(dir) });
    assert.equal(idle.status, 0, idle.stderr);
    assert.ok(idle.stdout.includes(path), "the worker is told where its checkout is");
    assert.ok(!existsSync(path), "an unused checkout is removed");
    assert.equal(git(repo, "branch", "--list", "fix-late-taps").stdout, "");

    const busy = run([...args, "change code"], { HOME: realpathSync(dir) });
    assert.equal(busy.status, 0, busy.stderr);
    assert.match(busy.stdout, /Its work is on branch fix-late-taps/u);
    assert.ok(existsSync(join(path, "changed")));

    git(repo, "tag", "old");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "later");
    const based = ["spawn", "--name", "from-old", "--worktree", repo, "--base", "old"];
    assert.equal(run([...based, "change code"], { HOME: realpathSync(dir) }).status, 0);
    const start = git(repo, "log", "-1", "--format=%s", "from-old").stdout.trim();
    assert.equal(start, "start", "--base picks where the branch starts");

    assert.equal(run([...args, "again"], { HOME: realpathSync(dir) }).status, 1);
    assert.ok(existsSync(join(path, "changed")), "a taken name leaves the first work alone");
  } finally {
    cleanUp();
  }
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(done: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !done(); attempt += 1) await delay(100);
  assert.ok(done(), what);
}

void test("killing ypi spawn, as stopping its task does, ends the worker in its Herdr pane", async () => {
  const { dir, start, cleanUp } = setUp();
  const record = join(dir, "worker");
  const spawned = start(["spawn", "--name", "stopped", "linger"], { HERDR_ENV: "1" });
  let worker = 0;
  try {
    await until(() => existsSync(record) && readFileSync(record, "utf8") !== "", "worker starts");
    worker = Number(readFileSync(record, "utf8"));
    await delay(2000);
    assert.ok(alive(worker), "the worker runs while ypi spawn does");

    assert.ok(spawned.pid !== undefined);
    process.kill(-spawned.pid, "SIGKILL");
    await until(() => !alive(worker), "the worker is gone once ypi spawn is killed");
  } finally {
    if (worker !== 0 && alive(worker)) process.kill(worker, "SIGKILL");
    cleanUp();
  }
});

void test("workers run at low priority with a small share of threads, so they cannot starve the computer", () => {
  const { dir, run, cleanUp } = setUp();
  try {
    for (const herdr of ["", "1"]) {
      rmSync(join(dir, "share"), { force: true });
      const env = { HERDR_ENV: herdr, OMP_NUM_THREADS: undefined, MKL_NUM_THREADS: "3" };
      const ended = run(["spawn", "--name", "a", "share"], env);
      assert.equal(ended.status, 0, ended.stderr);
      const [priority, threads, chosen] = readFileSync(join(dir, "share"), "utf8").split(" ");
      assert.ok(Number(priority) >= Math.min(19, getPriority() + 10), `priority ${priority}`);
      assert.ok(Number(threads) <= Math.max(1, availableParallelism() / 16), `threads ${threads}`);
      assert.equal(chosen, "3", "a limit already set is kept");
    }
  } finally {
    cleanUp();
  }
});

void test("a fork gets the chat's copy both headless and in a Herdr pane, and only a fork takes --allow-tools", () => {
  const { dir, run, cleanUp } = setUp();
  const home = join(dir, "home");
  const env = { OPTCHAT_HOME: home };
  try {
    const runs = join(home, "profiles", "main", "runs");
    mkdirSync(runs, { recursive: true });
    const point = { session: "s", cwd: dir, provider: "p", model: "m", thinking: "low" };
    writeFileSync(join(runs, "fork-point.json"), JSON.stringify({ ...point, messages: [] }));

    const args = ["spawn", "--fork-from", "main", "Implement this."];
    for (const herdr of ["", "1"]) {
      const forked = run(args, { ...env, HERDR_ENV: herdr });
      assert.equal(forked.status, 0, forked.stderr);
      assert.match(forked.stdout, /You are a fork[^]*Implement this\. \[forked\]/u);
    }

    assert.equal(run(["spawn", "--name", "a", "--allow-tools", "read", "x"], env).status, 2);
    const nested = run(args, { ...env, YPI_IN_FORK: "1" });
    assert.equal(nested.status, 1);
    assert.match(nested.stderr, /A fork cannot fork again/u);
  } finally {
    cleanUp();
  }
});

void test("ypi notify reaches an open chat at once, and waits for a closed one", async () => {
  const { dir, run, cleanUp } = setUp();
  const home = join(dir, "home");
  const env = { OPTCHAT_HOME: home };
  try {
    assert.equal(run(["notify", "--from", "morning check", "Rent is due."], env).status, 0);

    const received: string[] = [];
    const arrivals = new EventTarget();
    const handlers = new Map<string, (...args: never[]) => unknown>();
    const emit = (name: string, event: unknown): void => {
      const handler = handlers.get(name);
      if (handler !== undefined) {
        Reflect.apply(handler, undefined, [event, { hasPendingMessages: () => false }]);
      }
    };
    let isStreaming = false;
    const deliveries: (string | undefined)[] = [];
    const events = createEventBus();
    let movedAside = 0;
    events.on("ypi:tasks-background-foreground", () => {
      movedAside += 1;
    });
    const inbox = createInbox(
      {
        events,
        on: (name: string, handler: (...args: never[]) => unknown) => {
          handlers.set(name, handler);
          return () => {
            handlers.delete(name);
          };
        },
        sendMessage: (message, options) => {
          assert.equal(options?.triggerTurn, true, "a note wakes the chat");
          received.push(JSON.stringify(message.content));
          deliveries.push(options.deliverAs);
          if (!isStreaming) emit("message_end", { message });
          arrivals.dispatchEvent(new Event("arrived"));
        },
      },
      home,
    );
    assert.equal(received.length, 0, "nothing arrives while the chat is closed");

    const waiting = join(home, "profiles", "main", "inbox");
    mkdirSync(join(waiting, "stray.md"));
    inbox.start();
    assert.equal(received.length, 1);
    assert.match(
      received[0] ?? "",
      /Automated message from morning check, not from the user.*Rent is due\./u,
    );

    isStreaming = true;
    const next = once(arrivals, "arrived");
    assert.equal(run(["notify", "--from-user", "Discord"], env, "Second note.\n").status, 0);
    await next;
    assert.equal(received.length, 2);
    assert.deepEqual(
      deliveries,
      ["followUp", "steer"],
      "only the user's own words interrupt a working chat",
    );
    assert.equal(movedAside, 1, "a running command moves aside for the user, not for a job");
    assert.equal(readdirSync(waiting).length, 2, "a queued note is kept until the chat has it");

    isStreaming = false;
    emit("agent_settled", {});
    assert.equal(received.length, 3, "a note dropped from the queue is sent again");
    assert.match(
      received[2] ?? "",
      /Message from the user, sent through Discord\. They only see a reply sent back through Discord:.*Second note\./u,
    );
    assert.doesNotMatch(received[2] ?? "", /not from the user/u);
    inbox.stop();

    assert.deepEqual(readdirSync(waiting), ["stray.md"], "delivered notes are gone");
    assert.equal(run(["notify"], env, "  \n").status, 2, "an empty note is refused");
  } finally {
    cleanUp();
  }
});
