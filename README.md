# stale-context

**Keeps a coding agent working from the files as they are now, and remembers every approach it tried.**

stale-context is a small add-on for [Claude Code](https://claude.com/claude-code). It fixes two everyday problems with coding agents:

1. **Stale files.** The agent reads a file, then the file changes: its own edit, a formatter, `git checkout`, a script, or you typing in your editor. The agent keeps reasoning from the old copy in its context, makes edits that no longer fit, or re-reads whole files to be safe. stale-context remembers what the agent read, notices when any of it changes, and hands the agent a short note of just what changed.
2. **Lost plans.** You try one approach, drop it, try another, then go back to the first. The agent mixes up details from the two, forgets why the first was set aside, or suggests the failed idea again after a summary. stale-context keeps a **plan tree** outside the conversation: every approach, which one is in use, why the others were left, and a saved copy of the code at each switch.

It also works on a project that is **already halfway**: setup records where tracking started and reads the git history plus any HANDOVER.md, README or TODO into a history of what came before, and it can write a HANDOVER.md that any other agent (Cursor, Codex and so on) can pick up.

You can watch all of it in the **plan viewer**, a single page on your own computer, and add your own notes that the agent will read too.

Plain Node.js, no dependencies, nothing sent over the internet. MIT licensed.

A visual walkthrough is in [docs/explainer.html](docs/explainer.html) (open it in a browser), and a finished example of the viewer is in [docs/sample-story.html](docs/sample-story.html).

---

## Contents

- [Why it is useful](#why-it-is-useful)
- [Requirements](#requirements)
- [Setup (5 minutes)](#setup-5-minutes)
- [The /stale-context slash command](#the-stale-context-slash-command)
- [Tracking your next project](#tracking-your-next-project)
- [Adding it to a project that is already halfway](#adding-it-to-a-project-that-is-already-halfway)
- [What it does: stale files](#what-it-does-stale-files)
- [What it does: the plan tree](#what-it-does-the-plan-tree)
- [The plan viewer](#the-plan-viewer)
- [Your notes](#your-notes)
- [Command reference](#command-reference)
- [Settings](#settings)
- [Safety and privacy](#safety-and-privacy)
- [Testing](#testing)
- [Turning it off or uninstalling](#turning-it-off-or-uninstalling)
- [Project layout](#project-layout)
- [Credits and license](#credits-and-license)

---

## Why it is useful

| Without it | With it |
|---|---|
| The agent edits a file using an old copy and overwrites your change | The edit is stopped and the agent is shown what changed first |
| After `npm run format` or `git checkout`, the agent re-reads every file "to be safe" | The agent gets a one-line note per file, or a short diff with line numbers |
| After a summary or `/clear`, the agent suggests the approach that already failed | The current plan and the failed ones are put back in front of it |
| "Go back to the first idea" brings back half of the second one too | The agent is shown exactly the first plan, why it was left, and which files changed since |
| You lose track of what was tried in a long session | The plan viewer draws the whole tree and can replay it step by step |
| You add it to a project that is already half done and it starts empty | It reads the git history, README, TODO and HANDOVER.md, so the agent and the viewer know what came before |
| You switch to another agent and have to explain everything again | HANDOVER.md says where things stand, in plain markdown any agent can read, and is refreshed after every session |
| Once the agent re-reads a file, there is no sign it was ever out of date | A stale log keeps every time a file changed under the agent, so you can look back and see which files keep changing and when |

It also counts what it saved you: notes sent, full re-reads avoided, edits stopped and an estimate of tokens saved.

## Requirements

- **Node.js 18 or newer.** Check with `node --version`. Get it from [nodejs.org](https://nodejs.org) if needed.
- **Claude Code**, for the hooks and the slash command. (The viewer and terminal commands work on their own.)
- **git**, only for the code checkpoints of the plan tree. Everything else works without it.
- Windows, macOS or Linux.

No `npm install` is needed: there are no dependencies.

## Setup (5 minutes)

### 1. Put it in a permanent folder

Clone it somewhere it will stay, because Claude Code will point at this folder.

**Windows (PowerShell):**

```powershell
mkdir D:\tools -Force
cd D:\tools
git clone https://github.com/HIRA04IRSHAD/stale-context.git
```

**macOS or Linux:**

```bash
mkdir -p ~/tools && cd ~/tools
git clone https://github.com/HIRA04IRSHAD/stale-context.git
```

(Or download the ZIP from GitHub and unzip it into that folder.)

### 2. Install the /stale-context slash command

**Windows:**

```powershell
node "D:\tools\stale-context\bin\stale-context.js" install-skill
```

**macOS or Linux:**

```bash
node ~/tools/stale-context/bin/stale-context.js install-skill
```

This writes one file, `~/.claude/skills/stale-context/SKILL.md` (on Windows, `C:\Users\<you>\.claude\skills\stale-context\SKILL.md`), with this folder's path built in. You only do this once per computer. If you move the folder later, run it again.

### 3. Turn it on in a project

Open Claude Code in your project and type:

```
/stale-context setup
```

Or from a terminal, inside the project folder:

```powershell
node "D:\tools\stale-context\bin\stale-context.js" setup
```

This changes two files in the project and keeps everything else in them:

- `.claude/settings.json`: adds the five hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SessionEnd`). Hooks you already have stay as they are.
- `.mcp.json`: adds the `stale-context` MCP server, which gives the agent the `stale_*` and `plan_*` tools.

A backup of each file's old version is kept next to it as `.bak` the first time. Running `setup` again changes nothing. If a file is not valid JSON, setup stops and changes nothing.

Setup then **catches up** on the project: it notes where tracking starts and reads what came before (see [Adding it to a project that is already halfway](#adding-it-to-a-project-that-is-already-halfway)). This writes nothing in your project.

### 4. Restart Claude Code

Start a new session in the project. Claude Code asks once whether to trust the new MCP server from `.mcp.json`; say yes. Type `/hooks` to see the hooks listed.

That's it. To turn it on for **every** project instead, use `setup --global` (it writes `~/.claude/settings.json`) and add the MCP server for your user with the command it prints.

## The /stale-context slash command

After `install-skill`, type `/stale-context` in Claude Code, with or without a word after it:

| Type | What happens |
|---|---|
| `/stale-context` | A short summary: files read and whether they changed, and the plan tree |
| `/stale-context setup` | Turns it on in this project (step 3 above) and catches up on its history |
| `/stale-context catchup` | Reads the git history, HANDOVER.md, README and TODO into the project history again |
| `/stale-context history` | What was done before tracking started, what is in progress and what is next |
| `/stale-context handover` | Writes HANDOVER.md if there is none (the agent then fills it in), or refreshes it |
| `/stale-context view` | Starts the plan viewer and gives you its link (it never starts by itself) |
| `/stale-context rename 3 Queue with retries` | Corrects an approach's name (or ask in words to fix its summary or why it was left) |
| `/stale-context plans` | Shows the plan tree |
| `/stale-context plan Redis cache` | Shows one approach in full (name or number) |
| `/stale-context note Demo is on Friday` | Saves your note on the project |
| `/stale-context status` | Files the agent read, whether each is still current, and how often each went stale |
| `/stale-context stats` | Tokens saved and other counts |
| `/stale-context export` | Saves the whole story as one HTML file |
| `/stale-context off` | Turns it off in this project (plans and notes are kept) |

You can also just ask in plain words, like "show me the plan tree" or "add a note that IT won't open the Redis port".

If your Claude Code version does not show skills, run `install-skill --as-command` instead; it writes `~/.claude/commands/stale-context.md`, which works as the same slash command.

## Tracking your next project

1. Open Claude Code in the new project folder and run `/stale-context setup`. Restart the session.
2. Write a first note with the goal: `/stale-context note Goal: login page working by Monday`.
3. Work as usual. When you and the agent discuss options ("we could use Redis, or Postgres full-text"), the agent logs each as an approach. It is reminded to do this when your messages talk about options.
4. When something fails, say so ("that didn't work, go back to the Postgres idea"). The agent marks the old plan failed with the reason and gets a briefing on the one it is going back to.
5. Run `/stale-context view` when you want to look. It starts the viewer and gives you its link. Use it any time to see where things stand, replay how you got there, and add notes.
6. At the end, `/stale-context export` gives you one HTML file of the whole story, good for a report or to show someone.

Each project folder gets its own plan tree, so several projects never mix.

## Adding it to a project that is already halfway

A plan tree starts empty, but your project may not be. So stale-context catches up on what came before, in two steps:

1. **A starting point.** At setup (or the first session start), it takes a snapshot of every project file: name, size, time and a hash. In a git repo it also saves the code as it is as a commit under `refs/stale-context/tracking-start`. Your branch, HEAD, staged changes and files are not touched. From then on it can tell you which files changed since tracking started, and the agent can bring the code back to that point.
2. **A history.** It reads the last 60 git commits and the project's own notes: `HANDOVER.md` (or `docs/HANDOVER.md`), `README.md` and `TODO.md`. From them it takes the goal, what is done, decisions, what is in progress and what is next. Ticked `- [x]` items count as done, open `- [ ]` items as next.

The agent gets a short summary of this history at the start of every session ("this project was already under way ... build on this rather than redoing it"), and the `plan_history` tool for more. The plan viewer shows it in a **history bar** above the plan tree: the goal, done, in progress and next, then the commits as dots on a line with a **Tracking started here** marker. Click a commit to see it; to bring the code back to it, ask the agent "go back to commit abc1234" (it shows a preview first and can be undone, like any restore).

Run `/stale-context catchup` again any time, for example after you write a HANDOVER.md. It rereads everything and keeps the starting point.

### HANDOVER.md

If the project has no handover notes, run `/stale-context handover`. It writes `HANDOVER.md` from what it can find (README, TODO, commits, the plan tree), and the agent then rewrites its sections in plain words:

```markdown
# Handover: Card shop

## Goal
## Done so far
## Decisions
## In progress
## Next steps

<!-- stale-context:auto:start -->
## Kept up to date by stale-context
### Current approach / Approaches already tried / Notes / Recent commits / Files changed since tracking started
<!-- stale-context:auto:end -->
```

It is ordinary markdown with no tool-specific parts, so Cursor, Codex, another Claude or a person can read it and carry on. Edit the sections above the marked block freely. **At the end of every Claude Code session**, the `SessionEnd` hook rewrites only the marked block, so it always shows the current approach, what was tried and why it was left, your notes, recent commits and changed files. The file is only rewritten when something in it actually changed. To also have a missing HANDOVER.md written by itself at the end of a session, set `"handover": "create"`; `"off"` stops the refresh.

## What it does: stale files

- **Change notes.** After every tool call (Bash above all) and before each of your prompts, it checks the files the agent read. A changed file gets a compact diff with line numbers. A small file is sent whole when that is shorter.
- **Edit guard.** If the agent tries to Edit or Write a file that changed since it read it, the edit is stopped and the agent is shown what changed, so it redoes the edit against the current text instead of overwriting someone's work. Set `guardEdits` to `"warn"` to let the edit run and attach the diff after, or `"off"`.
- **Formatting-only changes.** If only spacing or line breaks changed, the agent gets one line instead of a big diff.
- **Partial reads.** If the agent read only some lines and the change is elsewhere, it gets one line saying what it saw is still right.
- **Deletes, renames, moves, branch switches.** A deleted file is reported as deleted. A file that turns up elsewhere with the same content is reported as moved, and tracking follows it. A git branch switch is named in the note.
- **Size cap.** Each file's diff is cut at 40 lines and the whole note at 6000 characters, with a pointer to `stale_diff` for the rest.
- **Shell reads count too.** A file the agent sees through a shell command is watched like one it opened with Read: `cat`, `head`, `tail`, `nl`, `less`, `grep`, `rg` in Bash, and `Get-Content` (`gc`, `type`) and `Select-String` in PowerShell, plus the Grep tool on a single file. `head -n 20` counts as lines 1 to 20, `tail -n 5` as the last five. Only output that reached the agent counts: a command whose output goes to a file or into another command is skipped, and so is anything with `$VARIABLES`, wildcards or command substitution, because the file it names is not certain. Only files inside the project are watched. Turn it off with `"watchShellReads": false`.
- **Web pages are listed.** Pages the agent reads with WebFetch are listed in `stale_status` and the viewer under "Read from the web", without the part after `?` (it can hold keys). They are a record only: a web page can change without stale-context knowing.
- **Context resets.** When Claude Code clears or summarizes the conversation, tracking starts over, since the agent no longer holds those files.
- **Stale log.** Every time a file the agent read changes under it, the time, the kind of change (edited, only spacing, deleted, moved, and lines added and removed) and what happened (the agent was warned, an edit on the old copy was stopped, or the agent re-read the file before a warning went out) are recorded. The record stays after the agent re-reads the file and after a context reset, so you can look back later. `stale_status` and the viewer show, per file, how many times it went stale and when. Each session keeps its latest 500 entries; old sessions go after `keepDays`. The log knows when it began: a file with no entries shows "Not tracked before" that time, not "never", because anything earlier was not recorded.
- **Repeat-read blocking (off by default).** With `blockRedundantReads: true`, a re-read of lines that have not changed is stopped once with a note that they are still in context. Asking a second time goes through.
- **Fast.** Each hook run takes well under 0.1 s with dozens of files tracked, because unchanged files are skipped by size and modified time before any hashing.

Claude Code already refuses an Edit on a file that changed since it was read, and sometimes adds a short note about outside changes. stale-context goes further: it catches changes right after a Bash command, sorts out formatting-only, partial-read, moved, deleted and branch-switch cases, caps note size, and gives the agent tools and stats.

## What it does: the plan tree

- **A tree, not a list.** Each approach is a node. A variation of an approach is its child. An approach can also name others it borrows ideas from.
- **Statuses:** suggested, in use now, tried, failed, dropped. Every change keeps its reason and time.
- **Going back** is `plan_choose`. The plan being left is marked failed, dropped or tried, with the reason. The agent is shown the path to the new plan, its details, what happened last time it was used, the files changed under the plan it just left, and everything already set aside.
- **Code checkpoints.** When a plan starts, and again when it is left, the code is saved as a copy: a git commit kept apart under `refs/stale-context/` (untracked files included, ignored files skipped). It is never a commit on your branch, and making it never touches your branch, HEAD, staged changes or working files. The viewer and the tools call it a saved copy for that reason.
- **Correcting a plan's text.** If a plan's name, summary, details or the reason it was left are wrong, fix them: "Correct the text" in the viewer, `stale-context plan-edit` or `rename` from a terminal, or ask the agent (it uses `plan_edit`). The new text replaces the old, and the plan's history notes the correction.
- **Restoring code is explicit.** `plan_restore` first shows which files would change and changes nothing. With `confirm: true` it saves your current files as a safety checkpoint, then rewrites the working files. Files git ignores are never overwritten: one in the way is moved to `.git/stale-context-backup/`. `undo: true` reverses the last restore.
- **Hooks keep it in view.** At session start, and after a summary or `/clear`, the current plan, the failed ones and your notes are put back in front of the agent. When your message sounds like going back, the tree is shown. When you talk about options, the agent is reminded to log them. Each of these shows once, and again only after the plan tree has changed, so the agent is not told the same thing on every message. Every file the agent edits is logged against the current plan.
- **Agent tools:** `plan_add`, `plan_choose`, `plan_update`, `plan_edit`, `plan_tree`, `plan_show`, `plan_restore` (also takes `history`: a commit or `start`), `plan_history`, `plan_handover`.

The tree is stored per project in `~/.claude/stale-context/plans/`, so it outlives sessions.

## The plan viewer

**It runs only when you ask.** Nothing starts the viewer by itself, and the page never checks for changes on a timer. Run `/stale-context view` (or the command below) and it starts in the background with no window (one per project, on this computer only) and gives you its link, for example `http://127.0.0.1:41637/`. The port stays the same for a project, so you can bookmark it. It stops by itself after two hours with nobody using the page (`viewerIdleMinutes`), or straight away with `view --stop`.

From a terminal:

```
node bin/stale-context.js view --background   # starts it with no window, or shows where it already runs
node bin/stale-context.js view --stop         # stops the background viewer for this project
node bin/stale-context.js view                # runs it in this terminal until Ctrl+C
node bin/stale-context.js view --port 4321
```

Open the link in your browser. It is one page, no sidebar. It shows the plan tree as it was when the page loaded (the time is at the top). Press **Refresh** at the top, or reload the page, to see the latest.

- **Light and Dark.** A switch at the top: a warm cream look, or a dark one in true black with charcoal cards, warm white text, bright gold and bronze accents, gold borders and a soft glow on the approach in use. Your choice is remembered; until you pick, it follows your computer's setting. The details panel on the right stays as tall as the window and scrolls on its own; long text shows a few lines with "Show more".
- **Help card.** The first time, a short card explains what you are looking at. Hide it with "Got it"; the Help button brings it back. Short hints under each panel, and hovering a colour or label, explain the rest.
- **History bar.** How the project got here before tracking started: goal, done, in progress and next, and the git commits on a line up to a **Tracking started here** marker. Click a commit for its details. Only commits made after tracking started count as new: an older commit that a merge brings in later sits with the earlier ones, marked "merged in later". With no history yet, it says how to get one.
- **Overview.** A large card shows the approach in use now, with a bar of how the others went, next to four tiles: approaches considered, approaches moved on from, files out of date, and your notes.
- **Tree.** Each approach is a card coloured by status (green in use now, amber suggested, purple tried, red failed, grey dropped). Lines go down to variations; dashed arrows show borrowed ideas.
- **Click an approach** for its summary, what it was built on, why it was left, the files changed under it, its saved copies of the code, its history and your notes. "Correct the text" lets you fix its name, summary, details or the reason it was left.
- **Replay.** Drag the slider or press play to watch the tree grow from the first idea to now. A banner tells you when you are looking at an earlier step, with a button back to now. The "How it was built" list tells the same story in sentences.
- **Files the agent read**, each marked up to date or changed, with a **Went stale** column: how many times the file changed under the agent and when it last did, counted across this project's sessions. Click the count to see each time, what changed and whether the agent was warned. A file that went stale earlier but is not being watched now (deleted, moved, or only read in an earlier session) still shows, marked "not watched now". The "What it read" column says when a file was read by a shell command or a search, and pages read from the web are listed under the table.
- **Export story** saves one HTML file with everything built in, notes and the stale log included. It opens anywhere without the tool. Notes cannot be changed in it.

Try it without a project: `node scripts/demo.js` (or `npm run demo`) shows a made-up project. After 20 seconds it adds a new plan: press Refresh to see it. Its data stays in `demo-data/`; press Ctrl+C to stop.

## Your notes

Add your own notes to the whole project or to one approach: in the viewer, with the slash command, or from a terminal.

```
node bin/stale-context.js note "Demo is on Friday"
node bin/stale-context.js note --plan "Redis cache" "IT will not open the port"
```

You can edit and delete them in the viewer. They are saved with the plan tree, show in the replay, go into the exported story, and **the agent reads them** at the start of its next session, after a summary, and when it looks at a plan. So a note is the easiest way to tell every future session something once.

## Command reference

Run as `node <folder>/bin/stale-context.js <command>` from your project folder.

| Command | What it does |
|---|---|
| `setup [--global]` | Turn it on for this project, or for all projects |
| `setup --remove` | Turn it off again (plans and notes are kept) |
| `catchup` | Note where tracking starts (first time) and read git history, HANDOVER.md, README and TODO |
| `history` | Show the project history |
| `handover [--print]` | Write HANDOVER.md if there is none, else refresh its marked block; `--print` only shows a fresh one |
| `install-skill [--as-command]` | Install the `/stale-context` slash command |
| `init` | Print the hooks block and MCP command, to set things up by hand |
| `status` | Files read in the latest session and whether each is current |
| `check` | Check now and print the note the agent would get |
| `diff <path>` | Full diff for one file |
| `stats` | Tokens saved and other counts |
| `forget <path>` | Stop tracking a file |
| `plans` | Show the plan tree |
| `plan <name or number>` | Show one approach in full |
| `view [--port N]` | Start the plan viewer |
| `export [file]` | Save the project story as one HTML file |
| `note [--plan P] <text>` | Add a note to the project, or to approach P |
| `plan-edit <plan> [--name N] [--summary S] [--details D] [--reason R]` | Correct an approach's text; each part given replaces the old one |
| `rename <plan> <new name>` | Rename an approach |
| `view --background` | Start the viewer in the background, or show where it runs |
| `hook`, `mcp` | Used by Claude Code itself |

The agent's MCP tools are `stale_status`, `stale_check`, `stale_diff`, `stale_stats`, `stale_forget` and the `plan_*` tools above.

## Settings

Put any of these in `.stale-context.json` in the project, or in `~/.claude/stale-context/config.json` for all projects:

| Setting | Default | Meaning |
|---|---|---|
| `guardEdits` | `"block"` | `"block"`, `"warn"` or `"off"` |
| `blockRedundantReads` | `false` | Stop one re-read of unchanged lines |
| `maxLinesPerFile` | `40` | Diff lines per file before cutting |
| `maxNoteChars` | `6000` | Size of the whole note |
| `contextLines` | `2` | Unchanged lines around each change |
| `maxFileBytes` | `1048576` | Bigger files are tracked by size, times and a hash of both ends, and any change is reported without a diff |
| `readDefaultLimit` | `2000` | Lines Read returns with no limit |
| `planTree` | `true` | Plan tree hooks (briefing, reminders, file log) |
| `planReminderEvery` | `5` | Fewest prompts between two reminders to log approaches |
| `keepDays` | `7` | Old sessions and stored copies are removed after this |
| `catchUp` | `true` | At the first session start, note where tracking starts and read the project history |
| `handover` | `"update"` | At session end: `"update"` refreshes the block in an existing HANDOVER.md, `"create"` also writes one if missing, `"off"` does nothing |
| `historyCommits` | `60` | Git commits read into the history |
| `watchShellReads` | `true` | Watch files read by shell commands and the Grep tool, and list web pages read |
| `viewerPort` | `0` | Port for `view --background`; `0` picks one per project that stays the same |
| `viewerIdleMinutes` | `120` | A background viewer stops after this long with nobody using the page |

Example `.stale-context.json`:

```json
{ "guardEdits": "warn", "maxLinesPerFile": 60 }
```

State lives in `~/.claude/stale-context/` (set the `STALE_CONTEXT_HOME` environment variable to move it): one JSON file per session, gzipped copies of what the agent saw so diffs can be made later, and the plan trees. Hook errors go to `errors.log` there and never stop the agent's turn.

## Safety and privacy

- **Nothing leaves your computer.** stale-context makes no network requests. Web page addresses the agent read are stored without the part after `?`. The viewer loads no web fonts, scripts or images.
- **The viewer only answers your own computer.** It listens on `127.0.0.1` and refuses requests that name any other host. Apart from saving notes and plan text corrections it only answers reads, and saving needs a secret key made fresh each time the viewer starts, so another website open in your browser cannot add or change anything. A background viewer is a small process you start with `view`; it stops by itself, or with `view --stop`, and its address is kept in `~/.claude/stale-context/viewers/`.
- **Nothing runs behind your back.** The viewer starts only when you ask, the page fetches new data only when you press Refresh, and nothing polls in a loop. The hooks run git only for something that is happening: catching up on a project's history the first time, a checkpoint when a plan changes, and refreshing HANDOVER.md at session end. Every program stale-context starts (git, the background viewer) starts hidden, so no console or PowerShell window pops up on Windows.
- **Text is shown as text.** Plan names and notes are never treated as HTML, so something typed in chat cannot run code in the page.
- **Your files are only written when you ask.** The one file stale-context writes in your project is HANDOVER.md: when you run `handover`, and at session end only if the file already exists (or you set `"handover": "create"`). It changes only the marked block and keeps your line endings.
- **Your code is safe.** Checkpoints use their own git refs and a temporary index; your branch, HEAD and staged changes are never touched. Restoring code always shows a preview first, needs `confirm: true`, makes a safety checkpoint, never overwrites git-ignored files, and can be undone.
- **Your settings are safe.** `setup` keeps everything already in your settings files, backs them up once, and refuses to touch a file that is not valid JSON.
- **Damaged files are kept.** A broken session record or plan file is moved aside as `<name>.broken-<time>`, never written over.
- **What is stored:** file paths, hashes and compressed copies of what the agent read (to make diffs), plan text, and your notes, all in `~/.claude/stale-context/`. Old sessions are cleaned up after `keepDays`. Delete that folder to remove everything.

## Testing

```
npm test
```

132 tests with Node's built-in test runner, no installs. `test/breaks.test.js` holds one test for each problem found by deliberately trying to break the tool.

By hand: in Claude Code, ask the agent to read a file, change that file in your editor, then send any message. The agent gets a note with the change. `node bin/stale-context.js check` shows the same note from a terminal.

## Turning it off or uninstalling

- **One project:** `/stale-context off`, or `node <folder>/bin/stale-context.js setup --remove` in the project. This removes only stale-context's hooks and MCP entry.
- **All projects (if you used `--global`):** `setup --remove --global`, and `claude mcp remove --scope user stale-context`.
- **The slash command:** delete `~/.claude/skills/stale-context/`.
- **All saved data:** delete `~/.claude/stale-context/`.

## Project layout

```
bin/stale-context.js     command line (all commands above)
src/setup.js             setup, remove and install-skill
src/hook.js              Claude Code hook handler
src/mcp.js               MCP server (stdio JSON-RPC, no SDK)
src/tracker.js           what was read, change checks, notes to the agent
src/shellreads.js        files a shell command showed the agent (cat, head, grep, Get-Content...)
src/diff.js              line diff (Myers) and hunk formatting
src/store.js             session state, stored copies, locking, cleanup
src/plans.js             plan tree and your notes
src/history.js           catch-up: starting snapshot, git history, README/TODO/HANDOVER
src/handover.js          writing and refreshing HANDOVER.md
src/checkpoint.js        git checkpoints for plans (own refs, temporary index)
src/git.js               current branch from .git/HEAD
src/view.js              plan viewer: local server, data on Refresh, story export
src/autoview.js          running the viewer in the background when you ask
src/viewer/              the viewer page's script and styles
src/config.js            settings
scripts/demo.js          live viewer demo with made-up data
scripts/sample-story.js  rebuilds docs/sample-story.html
scripts/sample-history.js  made-up project history for the demo and sample
scripts/sample-files.js  made-up files table, with a stale log, for the sample
scripts/test.js          test runner (works the same on Windows)
docs/explainer.html      visual walkthrough of the whole project
docs/sample-story.html   an exported story from demo data
test/                    node:test suites
```

## Credits and license

The idea of managing what sits in an agent's context was inspired by [context-mode](https://github.com/mksglu/context-mode) by mksglu (Elastic License 2.0). stale-context is a separate, original implementation and contains none of its code.

stale-context is released under the [MIT License](LICENSE).
