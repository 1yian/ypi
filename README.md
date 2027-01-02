# ypi

A user-agnostic, provider-agnostic [Pi](https://pi.dev) harness bundle packaging:

- **`pi-tiers`** (`github:1yian/pi-tiers`) - model tier routing, fallback chains, cooldown rotation, and provider policies.
- **`pi-web-access`** - web search and content fetching.
- **`@ff-labs/pi-fff`** - fast git-aware fuzzy file finder and grep.
- **OptChat (`src/optchat.ts`)** - long-term memory for each chat (`pi-optchat` 0.9.0 with router-aware prompt cache marks) with a configurable compactor model or tier.
- **`ypi` + `ypi-light` themes (`themes/`)** - obsidian-ink dark palette with electric mint, soft violet, sky blue, amber, and coral accents designed to look sharp both in `herdr` and default terminals, plus a matching light theme for automatic light/dark switching.
- **TUI (`src/tui.ts`)** - framed composer whose top edge says what the agent is doing (`thinking`, `writing`, `running`, `remembering`, `waiting on <provider>`); a short line separates back-to-back replies; finished tool calls collapse into one clickable line per batch while running and failed calls stay visible; a status line with the working directory (home as `~`, shortened from the left when room is short, always keeping the last folder), a labelled context bar (percent and tokens used of the model's window, or of `compactTokens` when that is lower), average generation speed (`tok/s`), cache hit rate (CHR), cost, tier, model, and effort as a word. The speed counts output tokens, thinking included, over the time the model spends generating, never the wait for the first token, tool runs, or idle time. It averages the replies of the current turn, changes when a reply finishes, and keeps the last turn's number when idle. Chat names, problems, and background jobs only appear when there is something to say.
- **Menus (`src/hub.ts`)** - `/dream`, `/memory`, and `/tiers` (or `/ypi`) open one overlay: what each night's dream changed and whether it worked, with every memory it touched one click from reading and editing, a searchable memory browser and editor, and a full tier editor for descriptions, chains, effort, order, `auto`, and per-folder rules, usable entirely by mouse or by keyboard.
- **Generation timeout (`src/generation-timeout.ts`)** - lets a model stay silent for up to 30 minutes mid-response (for example while Gemini writes one large tool call, which it does not stream) instead of Pi cutting the stream after its default 5 minute idle timeout and retrying the same request forever. An explicit `httpIdleTimeoutMs` in Pi settings always wins.
- **Async Bash (`src/async-bash.ts`)** - extends Pi's `bash` tool with automatic backgrounding on foreground timeout (default 30s, max 600s) or new user input, explicit `run_in_background`, `ctrl+b` foreground backgrounding, recurring `remind_after` reminders (default 30m, max 24h, or `null` to disable), completion/failure notifications, the `task` management tool, and a below-editor strip of jobs started in the background on purpose, not commands moved there by a timeout or your input (`↓` or click to open) with live `/tasks` output. Codemode scripts get the same result fields as from Pi's `bash` (`output`, `exit_code`), and `background_task_id` instead of an exit code when the command moved to the background. In a named chat, background tasks [outlive the window](#background-tasks-and-restarts).
- **Codemode** - Pi's built-in `codemode` tool is on in every `ypi` session, next to the usual tools, so the model can run several tool calls from one script. A collapsed row names the tools the script calls. Turn it off for one run with `--exclude-tools codemode`; `--tools`, `--no-tools`, and `--no-builtin-tools` replace the selection as they do in Pi.
- **Few tools** - files are found and changed with `bash`, so `edit`, `write`, `grep`, `find`, and `ls` are left out of every `ypi` session. `read` stays for images. Passing `--exclude-tools` yourself replaces that list.
- **Calm Mode (`src/calm.ts`)** - `/calm` hides tool calls and thinking, and sails a small sailboat above the composer while the agent works (sails, sun, and moon need a Nerd Font).

No hardcoded user paths, no hardcoded providers, no orchestrator coupling. Bring your own providers, tiers, and model credentials.

## Install

### Run as a command (`ypi`)

```bash
git clone https://github.com/1yian/ypi.git
cd ypi && bun install
ln -sf "$PWD/src/bin.ts" ~/.local/bin/ypi
```

Then just launch Pi with the full `ypi` bundle, theme, TUI, and `/calm` anywhere:

```bash
ypi
ypi --chat main
ypi -c
ypi --isolated
ypi --ypi-help
```

All standard `pi` flags and subcommands (`ypi -p ...`, `ypi --model ...`, `ypi auth ...`) pass straight through. `ypi` automatically skips re-loading `pi-tiers`, `pi-web-access`, or `@ff-labs/pi-fff` if you already have them in `~/.pi/agent/settings.json`, or run `ypi --isolated` to disable global Pi extensions and load only `ypi`.

### Or install as a Pi package

```bash
pi install git:github.com/1yian/ypi
```

Or add it directly to `~/.pi/agent/settings.json`:

```json
{
  "theme": "ypi",
  "packages": ["git:github.com/1yian/ypi"]
}
```

For automatic terminal light/dark switching, set `"theme": "ypi-light/ypi"` (or pick `ypi` in `/settings`).

## Configure tiers

Copy `templates/tiers.example.json` to `~/.pi/agent/tiers.json` and edit the provider/model chains for whatever providers you authenticate with Pi (`anthropic`, `openai`, `openai-codex`, `google`, `openrouter`, etc.), by hand or with `/tiers`.

## Chats

A chat is one thing: its messages, its model, and its memory.

- **`ypi`** starts a new chat.
- **`ypi --chat main`** opens the chat named `main` where you left it: earlier messages on screen, the last model and thinking level, and its memory. The first time, it creates the chat. It opens in the folder the chat was started in, from wherever you run it.
- **`ypi -c`** continues the latest chat in this folder, and **`ypi -r`** lets you pick one.
- `/new` and `/fork` inside a named chat start a separate chat without a name. A fork takes a copy of the memory with it. The named chat stays as it was.
- A chat opens in one window at a time. A second window says who has it and closes.
- `--chat` also works with `-p`. Workers, dreams, and `ypi -p` without `--chat` get a memory of their own and never touch a named chat.
- To give a chat its own model, pick it once inside the chat with `/model`. Your global default stays the same.

A chat you keep for months stays quick to open. When more than about 1000 messages have piled up, ypi draws the latest 300 and leaves the rest in the chat's file and memory. The model never gets the whole file: it gets the memory, your last exchange, and what you say next.

`--optchat-profile` is the old name of `--chat` and still works.

## Background tasks and restarts

In a named chat, a background task belongs to the chat, not to the window. It keeps running when you quit, restart, `/reload`, or `/new`, and when the chat is killed or crashes.

- When the chat reopens, its tasks are back in the strip and `/tasks` with the same id, name, command, start time, output file, and reminder, and you can stop them there.
- A task that ended while the chat was closed is reported once, with its real exit code and the end of its output. A task whose process is gone without an exit status, for example after a reboot, is reported as lost.
- Quitting no longer stops anything. To stop a task, use `/tasks` or ask the chat to.
- Commands still running in the foreground end with the chat.
- Each task's output and state live in the `tasks` folder inside the chat's own folder. Memory's git history ignores it, and only the latest 50 finished logs are kept. A running task's log grows with its output, with no size limit, also while the chat is closed.

Chats without a name, including `ypi -p` and workers, keep nothing: their tasks end with them, however they end. On Windows, named chats behave the same way.

Each command runs under a small shell of its own that writes the output and the exit status to files. The chat only reads those files, so a task it has just started and one it takes back after a restart work the same way. A recycled process id is never mistaken for a task, because the chat asks the task's own named pipe whether it is still there.

A finished task's report waits until the chat is idle, so interrupting a reply does not throw it away.

### Daily watch digest

A background task with reminders off (`remind_after: null`) is a watch: nothing brings it up until it ends. Once a day, at 09:00 local time, a named chat gets one message listing every watch still running, with its id, age, name, and one line of what it waits for (`waits_for` on `bash` or `task remind`, otherwise the start of the command). The message asks the chat to stop watches that are stale or no longer relevant, and to bring you only those that need your decision.

- If the chat is closed at that time, the digest arrives once when it opens later that day.
- With no watches there is no message.
- A watch that died without finishing is reported once. If the digest is due when the chat finds out, for example when it reopens after a reboot, it is listed there. Otherwise it is reported right away like any lost task.
- A watch muted after that day's time waits for the next day.

Set another time with `"watchDigestTime": "18:30"` in `optchat.json`.

## Memory and `/compact`

Memory is on by default. Every message goes into a zoomable memory, so the model can look up any detail later.

- **`/compact`** moves the current conversation into memory right away and gives the model a fresh start from it.
- **Automatic compact:** the same happens on its own at the model's context limit (measured with the provider's own token count, leaving room for one answer), or when the prompt cache expires.
- **Prompt changes in between** (`AGENTS.md`, the memory index, tools) follow the conversation as a system message holding only the changed section, so the cache survives. The next compact moves them into the prompt. Models that take no system messages mid-conversation get the whole prompt again.
- **Compactor:** `tier/compact` with `thinking: "low"`, or the chat's own model if there is no `compact` tier.
- **`/optchat`** shows memory settings, usage, instructions, a memory browser, and imports.

To change any of this, create `<cwd>/.pi/optchat.json` or `~/.pi/agent/optchat.json` (or set `YPI_OPTCHAT_CONFIG`):

```json
{
  "enabled": true,
  "memoryHome": "~/.local/share/ypi/optchat",
  "chat": "main",
  "compactorProvider": "tier",
  "compactorModel": "compact",
  "thinking": "low",
  "compactOnCacheExpiry": true,
  "watchDigestTime": "09:00"
}
```

- `"chat"` is the chat a plain interactive `ypi` opens. Leave it out to start a new one each time. `YPI_CHAT=<name>` does the same.
- `"compactTokens"` compacts earlier than the model's limit, at the start of a turn or in the middle of one.
- `"compactOnCacheExpiry"` (on by default) also compacts when the next request would miss the prompt cache: the pause since the last request is longer than the cache lifetime the provider granted (Anthropic reports 5 minutes or 1 hour), as the model's `promptCache` declares it. A model that declares none compacts only on size.
- `"enabled": false` or `YPI_OPTCHAT=0` turns memory off.

The old names `profile`, `foldTokens`, `foldOnCacheExpiry`, and `YPI_OPTCHAT_PROFILE` still work.

## Calm mode

Run `/calm` inside Pi to toggle zen focus mode (persisted to `~/.pi/agent/ypi-calm`, overridable via `YPI_CALM_FILE`):

- Hides all tool execution rows, including expanded ones, while keeping everything in LLM context and `/export`.
- A small sailboat with a tall mainsail and a rounded stern sails above the composer while the agent works and leaves when it is idle. The sky follows your local time.
- `/calm` again brings every tool row back, along with a `▸ thinking` line per thought that opens on click.

## Composer shortcuts & worker mode

- **Double-Enter while streaming:** first Enter queues a steering message; pressing Enter again on the empty editor interrupts the running turn and sends your queued message immediately.
- **`.` + Enter:** resends the interrupted request as-is without adding a user message (interrupts first if streaming).
- **`--auto-exit` / `YPI_AUTO_EXIT=1`:** for interactive worker panes (e.g. `fleet-runner` in Herdr) that should exit cleanly once an unattended turn settles. Shows a brief countdown (`YPI_AUTO_EXIT_MS`, default 2500ms); pressing any key, having draft text, or aborting cancels auto-exit so an operator can steer interactively without losing the pane.

## Workers and messages

- **`ypi spawn --name <name> "task"`** runs a `ypi` worker, waits for it, and prints its final answer. Run it as a background bash job and the chat stays free, then wakes with the answer. Pipe a longer task in on stdin, and use `--cwd`, `--model`, or `--thinking` to choose where and with what it runs. `--usage <file>` writes the worker's turns, tokens, and cost as JSON.
- **`--worktree <repo>`** gives the worker its own checkout. Names are always hyphenated, so `--name fix-late-taps --worktree ~/Projects/fieldlight` is a `fix-late-taps` row in the sidebar, a `fix-late-taps` branch, and `~/worktrees/fieldlight/fix-late-taps`. The branch starts from origin's default branch, or from `--base <ref>`. A worker that changes nothing leaves nothing behind.
- Inside [Herdr](https://herdr.dev), each worker gets its own workspace, named after it in the sidebar, so you can watch it or type to it. The workspace closes when the worker finishes. Stopping the `ypi spawn` job, or killing it any other way, ends the worker too. Elsewhere the worker runs without a screen.
- Workers run at low priority, and number-crunching libraries in them (OpenMP, BLAS, OpenCV) get one thread per 16 cores each, so several workers at once leave the computer usable. Set `OMP_NUM_THREADS` and the like yourself to change that.
- **`ypi notify --from <name> "message"`** leaves a message for the chat named `main` and wakes it. If that chat is closed, the message arrives when it next opens. Use it from cron, launchd, or any script. When the words are your own, arriving from somewhere else such as a chat app, use `--from-user <channel>` instead: the note then says it is from you and that the reply has to go back through that channel. Your own words reach a busy chat between steps, as if you had typed them, while automated notes wait until it is done.

## Schedule

`ypi schedule` wakes the `main` chat with a message later, once or on a repeat. It is for anything that should happen after the current task has ended, on another day, or after a restart.

```bash
ypi schedule add tax-day --at "2030-04-15 09:00" "Pay the estimated tax."
ypi schedule add water --at 07:00 "Water the plants."
ypi schedule add review --at "mon 09:00" "Review the week."
ypi schedule add disk --at "every 5m" --run "check-disk"
ypi schedule list
ypi schedule remove water
```

Each entry is its own job in the system's scheduler, a launchd agent on macOS (`com.ypi.schedule.<name>`) and a systemd user timer on Linux (`ypi-schedule-<name>.timer`). The job file is the only record of the entry, and ypi touches no other jobs. Nothing has to stay running: entries survive restarts and reboots, and a time missed while the computer was asleep or off fires when it is back. A one-time entry is removed once it has fired. On Linux, `loginctl enable-linger` keeps timers running while you are logged out.

A firing entry leaves a note with `ypi notify`, so it waits if the chat is closed. The `main` chat shows its entries in the strip below the composer with the time left, and `/tasks` lists them beside background tasks with what each one says and when it fires next. Press Enter for the whole message and `k` twice to remove one.

`--run` makes the entry a shell command instead of a message, at any kind of time. The chat is woken only when the command prints something or fails, with that output, and not again while the output stays the same. These entries are in `/tasks` but not in the strip.

## Forks

`ypi spawn --fork-from main "Implement this."` starts a worker that is a copy of the `main` chat instead of a blank one. It gets what the chat's model saw at its last reply - the memory view and the live messages - with the same system prompt, tools, model, and thinking level, so its first request reads the chat's prompt cache instead of paying for the context again. It runs in the chat's folder unless `--cwd` says otherwise. That folder's `AGENTS.md` files come after the conversation, only the ones the chat did not have, so the cached part stays the same.

A fork has a memory of its own, which starts as a snapshot of the chat's. It can `zoom` to anything said before the fork, and it compacts like any chat, keeping its task and rules in full. A fork of a chat whose cache has expired compacts first. The snapshot is deleted when the fork ends.

- The worker already has the whole conversation, so keep the task short.
- It works while the chat is open and mid-turn, such as when the chat forks itself from a bash command. Tool calls still running in the chat look finished without a result to the fork.
- It is told it is a fork, to do only its task and not act on anything else in the conversation. Only its final answer comes back.
- It cannot message the chat with `ypi notify` or fork again. `bash` is not sandboxed. `--allow-tools read,bash` refuses every other tool while keeping the tool list, and so the cache, unchanged.
- `--model` changes the model. A different model or provider account cannot reuse the cache. On Anthropic models that set effort per message, a different `--thinking` level keeps it.
- The chat saves its copy after every reply, in `runs/fork-point.json` in its folder, so a chat can be forked once it has answered a message with this version of ypi.

## Dreams

Every night, ypi dreams about the `main` chat: it reviews the messages since the last dream and updates the chat's memory files and `AGENTS.md`. The dream runs as a fork of the chat, with its instructions as a system message after the conversation (user text on models that take none mid-conversation). It has every tool the chat has, including bash, and is told to write only to its staging copy, which is merged into the live files afterwards. Deleting a memory file means writing it empty.

It uses the chat's model, so it can read the chat's cache, at `low` thinking. `dream.model` with `dream.provider`, and `dream.thinking`, in `optchat.json` override them, and `dream.enabled: false` or `YPI_DREAM=0` turns dreams off. `ypi dream --status` and `--log` show what the last one did and what it cost.

## Secret filter

ypi can hide your password manager's secrets before they reach the model or are saved. It is off until `optchat.json` in the agent directory says where to get them:

```json
{
  "secretFilter": {
    "command": ["my-vault-secrets"],
    "watch": ["~/.config/vault/data.json"]
  }
}
```

- `command` prints a JSON array of `{ "label", "value" }`. ypi keeps the result in memory only, and runs it again when a `watch` file changes.
- A match becomes `[label]` in messages, tool output, chat history, memory, and task logs. JSON, URL, HTML, and base64 forms are matched too.
- Commands still run with the real value, so `login "$(vault get password Bank)"` works while printing the value does not show it.
- Values that are short, only digits, or plain words are skipped, because hiding them would mangle normal text. `ypi secrets weak` lists those items by label.
- If the secrets cannot be read, the chat keeps working and says so.
- `ypi secrets scan <path>...` counts matches in existing files, and `ypi secrets mask <path>...` replaces them in place at the same length.

## Reading a chat from scripts

`ypi recall` reads a chat's memory from any script or worker, including while that chat is open. It never takes the chat's lock or writes to its memory.

- `ypi recall` prints the summarized view. Each line is `id+n|text`: the `n` messages from `id` on.
- `ypi recall zoom <id> <n>` opens a line into the two lines under it. With `n` of 1 it prints the message whole, and `--offset` and `--limit` page through a long one.
- `ypi recall date <id>` prints when message `id` was written.

It reads the `main` chat unless `--chat <name>` names another.

## Development

```bash
bun install
bun run check
```

`bun run check` enforces `oxfmt`, `oxlint --type-aware --max-warnings 0`, `tsc --noEmit`, `knip --treat-config-hints-as-errors`, `depcruise src e2e`, and `node --test e2e/*.test.ts`.

## License

MIT. Vendored OptChat under `vendor/optchat/` retains its original MIT license and notices (`vendor/optchat/LICENSE`, `vendor/optchat/THIRD_PARTY_NOTICES.md`).
