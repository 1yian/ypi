import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const BIN = resolve(import.meta.dirname, "..", "src", "bin.ts");

function setUp() {
  const dir = mkdtempSync(join(tmpdir(), "ypi-schedule-e2e-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const calls = join(dir, "calls");
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "launchctl"),
    `#!/bin/sh
echo "$*" >> "${calls}"
if [ "$1" = bootout ]; then touch "${dir}/unloading"; fi
if [ "$1" = bootstrap ] && [ -e "${dir}/unloading" ]; then
  rm "${dir}/unloading"
  echo "Bootstrap failed: 5: Input/output error" >&2
  exit 5
fi
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "loginctl"), "#!/bin/sh\necho yes\n", { mode: 0o755 });
  const memory = join(dir, "optchat");
  const env = {
    ...process.env,
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: undefined,
    PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    OPTCHAT_HOME: memory,
    YPI_IN_FORK: undefined,
  };
  const run = (args: readonly string[], extra: NodeJS.ProcessEnv = {}, input = "") =>
    spawnSync(process.execPath, [BIN, "schedule", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, ...extra },
      input,
      timeout: 20_000,
    });
  const notes = (): string[] => {
    const inbox = join(memory, "profiles", "main", "inbox");
    if (!existsSync(inbox)) return [];
    return readdirSync(inbox).map((note) => readFileSync(join(inbox, note), "utf8"));
  };
  return {
    dir,
    run,
    notes,
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8") : ""),
    cleanUp: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

void test("scheduled entries are listed with their next time, replaced by name, and removed", () => {
  const { run, calls, cleanUp } = setUp();
  try {
    assert.equal(run(["list"]).stdout.trim(), "Nothing is scheduled.");
    const added = run(["add", "taxes", "--at", "2099-04-15 09:00", "pay the tax"]);
    assert.equal(added.status, 0, added.stderr);
    assert.match(added.stdout, /Scheduled taxes: once, next \w{3} Apr 15 2099 09:00\./u);
    run(["add", "standup", "--at", "mon 9:30"], {}, 'piped <text> & "quotes" $HOME 100%\nmore\n');
    run(["add", "water", "--at", "07:00", "water the plants"]);

    const listed = run(["list"]).stdout;
    assert.match(
      listed,
      /standup\s+Mon \w{3} \d+.* 09:30 {2}\(every Mon at 09:30\) piped <text> & "quotes" \$HOME 100% more/u,
    );
    assert.match(listed, /water\s+.* 07:00 {2}\(every day at 07:00\) water the plants/u);
    assert.ok(listed.indexOf("taxes") > listed.indexOf("water"), "soonest first");

    run(["add", "taxes", "--at", "2099-04-16 09:00", "pay it a day later"]);
    const replaced = run(["list"]).stdout;
    assert.equal(replaced.match(/taxes/gu)?.length, 1);
    assert.match(replaced, /Apr 16 2099 09:00 {2}pay it a day later/u);
    assert.match(
      calls(),
      process.platform === "darwin"
        ? /bootstrap gui\/\d+ .*taxes\.plist/u
        : /--user enable --now ypi-schedule-taxes\.timer/u,
    );

    assert.equal(run(["remove", "taxes"]).status, 0);
    assert.equal(run(["list"]).stdout.includes("taxes"), false);
    assert.equal(run(["remove", "taxes"]).status, 2);
  } finally {
    cleanUp();
  }
});

void test("a fired entry wakes the main chat once, and only when its time has come", () => {
  const { run, notes, cleanUp } = setUp();
  try {
    run(["add", "later", "--at", "2099-01-01 09:00", "not yet"]);
    run(["add", "daily", "--at", "00:00", "not until tonight"]);
    assert.equal(run(["fire", "later"]).status, 0);
    assert.equal(run(["fire", "daily"]).status, 0);
    assert.deepEqual(notes(), [], "a reboot or a new job does not fire early");

    run(["add", "overdue", "--at", "2020-01-01 09:00", "the laptop was off"]);
    const fired = run(["fire", "overdue"]);
    assert.equal(fired.status, 0, fired.stderr);
    assert.equal(notes().length, 1);
    assert.match(
      notes()[0] ?? "",
      /from your schedule, not from the user[\s\S]*entry overdue, set for Wed Jan 1 2020 09:00[\s\S]*the laptop was off/u,
    );
    assert.equal(run(["list"]).stdout.includes("overdue"), false, "a one-time entry is gone");
    run(["fire", "overdue"]);
    assert.equal(notes().length, 1);
  } finally {
    cleanUp();
  }
});

void test("a command entry wakes the chat only when it has something new to say", () => {
  const { dir, run, notes, cleanUp } = setUp();
  try {
    const said = join(dir, "said");
    writeFileSync(said, "");
    const added = run(["add", "disk", "--at", "every 5m", "--run", `cat "${said}"`]);
    assert.match(added.stdout, /Scheduled disk: every 5 min, next /u, added.stderr);
    assert.match(run(["list"]).stdout, /disk .*\(every 5 min\) cat /u);

    const fired = join(dir, "optchat", "schedule", "disk.fired");
    const fireDue = (): void => {
      writeFileSync(fired, "0");
      assert.equal(run(["fire", "disk"]).status, 0);
    };
    run(["fire", "disk"]);
    assert.equal(existsSync(fired), false, "not due yet");
    fireDue();
    assert.deepEqual(notes(), [], "silence wakes nobody");
    writeFileSync(said, "disk is full\n");
    fireDue();
    fireDue();
    assert.equal(notes().length, 1, "the same words are said once");
    assert.match(notes()[0] ?? "", /disk, every 5 min[\s\S]*disk is full/u);
    writeFileSync(said, "");
    fireDue();
    writeFileSync(said, "disk is full\n");
    fireDue();
    assert.equal(notes().length, 2, "said again after it had cleared");
    rmSync(said);
    fireDue();
    assert.equal(notes().length, 3, "a failing command is news");
  } finally {
    cleanUp();
  }
});

void test("bad input is refused and one chat memory cannot touch another's entries", () => {
  const { dir, run, cleanUp } = setUp();
  try {
    for (const args of [
      ["add", "Bad Name", "--at", "09:00", "x"],
      ["add", "ok", "--at", "25:00", "x"],
      ["add", "ok", "--at", "2030-02-30 09:00", "x"],
      ["add", "ok", "--at", "someday", "x"],
      ["add", "ok", "--at", "09:00"],
    ]) {
      assert.equal(run(args).status, 2, args.join(" "));
    }
    run(["add", "mine", "--at", "09:00", "x"]);
    const other = { OPTCHAT_HOME: join(dir, "other") };
    assert.equal(run(["list"], other).stdout.trim(), "Nothing is scheduled.");
    assert.equal(run(["remove", "mine"], other).status, 2);
    assert.equal(run(["add", "mine", "--at", "10:00", "y"], other).status, 2);
    assert.match(run(["list"]).stdout, /mine/u);
  } finally {
    cleanUp();
  }
});
