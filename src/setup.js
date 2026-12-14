// Turning stale-context on in a project, and installing the /stale-context
// skill for Claude Code. Every change is a careful merge: other hooks, other
// MCP servers and other settings are kept as they are, and running it twice
// changes nothing the second time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EVENTS = {
  SessionStart: null,
  UserPromptSubmit: null,
  PreToolUse: 'Read|Edit|MultiEdit|Write|NotebookEdit',
  PostToolUse: '*',
  // Refreshes HANDOVER.md when a session ends.
  SessionEnd: null,
};

export function hookCommand(bin) { return `node "${bin}" hook`; }

/** The hooks block for Claude Code settings. */
export function hooksBlock(bin) {
  const hooks = {};
  for (const [event, matcher] of Object.entries(EVENTS)) {
    const entry = { hooks: [{ type: 'command', command: hookCommand(bin), timeout: 10 }] };
    hooks[event] = [matcher ? { matcher, ...entry } : entry];
  }
  return { hooks };
}

// A hook entry that runs some copy of stale-context's hook handler.
function isOurs(h) {
  return h && typeof h.command === 'string' && /stale-context(\.js)?"?\s+hook\b/.test(h.command);
}

function readJson(file) {
  if (!fs.existsSync(file)) return { data: {}, existed: false };
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return { data: {}, existed: true };
  let data;
  try { data = JSON.parse(text); } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message}). Fix it or move it away, then run this again. Nothing was changed.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} does not hold a JSON object. Nothing was changed.`);
  return { data, existed: true };
}

function writeJson(file, data, existed) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (existed) {
    const bak = file + '.bak';
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Remove our hook entries from a settings object. Returns how many went. */
function dropOurHooks(settings) {
  let removed = 0;
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return 0;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    hooks[event] = hooks[event].map((group) => {
      if (!group || !Array.isArray(group.hooks)) return group;
      const kept = group.hooks.filter((h) => !isOurs(h));
      removed += group.hooks.length - kept.length;
      return { ...group, hooks: kept };
    }).filter((group) => !group || !Array.isArray(group.hooks) || group.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (!Object.keys(hooks).length) delete settings.hooks;
  return removed;
}

/**
 * Turn stale-context on: hooks in <dir>/.claude/settings.json and the MCP
 * server in <dir>/.mcp.json. With global: true, hooks go in
 * ~/.claude/settings.json and the MCP server is left to `claude mcp add`.
 */
export function setupProject(dir, { bin, global = false, home = os.homedir() } = {}) {
  const settingsFile = global ? path.join(home, '.claude', 'settings.json') : path.join(dir, '.claude', 'settings.json');
  const s = readJson(settingsFile);
  const mcpFile = path.join(dir, '.mcp.json');
  const m = global ? null : readJson(mcpFile);

  const before = JSON.stringify(s.data);
  dropOurHooks(s.data);
  if (!s.data.hooks || typeof s.data.hooks !== 'object') s.data.hooks = {};
  for (const [event, groups] of Object.entries(hooksBlock(bin).hooks)) {
    if (!Array.isArray(s.data.hooks[event])) s.data.hooks[event] = [];
    s.data.hooks[event].push(...groups);
  }
  const changed = [];
  if (JSON.stringify(s.data) !== before) { writeJson(settingsFile, s.data, s.existed); changed.push(settingsFile); }

  if (m) {
    const beforeM = JSON.stringify(m.data);
    if (!m.data.mcpServers || typeof m.data.mcpServers !== 'object') m.data.mcpServers = {};
    m.data.mcpServers['stale-context'] = { command: 'node', args: [bin, 'mcp'] };
    if (JSON.stringify(m.data) !== beforeM) { writeJson(mcpFile, m.data, m.existed); changed.push(mcpFile); }
  }
  return { settingsFile, mcpFile: m ? mcpFile : null, changed };
}

/** Turn stale-context off again. Plan trees and notes are kept. */
export function removeFromProject(dir, { global = false, home = os.homedir() } = {}) {
  const settingsFile = global ? path.join(home, '.claude', 'settings.json') : path.join(dir, '.claude', 'settings.json');
  const changed = [];
  if (fs.existsSync(settingsFile)) {
    const s = readJson(settingsFile);
    if (dropOurHooks(s.data)) { writeJson(settingsFile, s.data, true); changed.push(settingsFile); }
  }
  const mcpFile = path.join(dir, '.mcp.json');
  if (!global && fs.existsSync(mcpFile)) {
    const m = readJson(mcpFile);
    if (m.data.mcpServers && m.data.mcpServers['stale-context']) {
      delete m.data.mcpServers['stale-context'];
      writeJson(mcpFile, m.data, true);
      changed.push(mcpFile);
    }
  }
  return { changed };
}

/** The /stale-context skill, pointing at this copy of stale-context. */
export function skillText(bin) {
  const run = `node "${bin}"`;
  return `---
name: stale-context
description: Use stale-context in this project. Sets it up, catches up on a project that was already under way (git history, HANDOVER.md, README, TODO), writes HANDOVER.md for any agent, shows the plan tree (every approach the agent considered and where things stand), opens the plan viewer in the browser, adds the user's notes, and shows which files changed since they were read. Use when the user types /stale-context or asks about the project history, a handover, the plan tree, the plan viewer, their notes or stale files.
argument-hint: "[setup | catchup | history | handover | view | plans | plan <name> | rename <plan> <name> | note <text> | status | stats | export | off]"
---

# stale-context

stale-context keeps two things outside the conversation so they survive a
summary or /clear: which files the agent read (and whether they changed since),
and a tree of every approach the agent considered for this project.

Run every command below from the project folder, with this exact program:

    ${run} <command>

Do what the user asked for in $ARGUMENTS. With no arguments, run \`status\` and
\`plans\` and give a short summary, then mention the other things listed here.

- **setup**: run \`${run} setup\`. It adds the hooks to .claude/settings.json and the
  MCP server to .mcp.json in this project, keeping everything else in those files.
  Tell the user to restart Claude Code (or start a new session) so the hooks load.
  Before running it, say in one line which two files it changes. Setup also
  catches up (see below), so a project that is already halfway starts with its
  history. If its output says there is no HANDOVER.md, offer to write one.
- **catchup**: run \`${run} catchup\`. It records where tracking started (a
  snapshot of every file, and a saved copy of the code in a git repo) and reads
  the git history plus HANDOVER.md, README and TODO into the project history
  that the viewer shows above the plan tree. Safe to run again: it rereads the
  history and keeps the starting point.
- **history**: run \`${run} history\` and summarise what was done before
  tracking started, what is in progress and what is next.
- **handover**: run \`${run} handover\`. If it says it wrote a new HANDOVER.md,
  read that file and improve the Goal, Done so far, Decisions, In progress and
  Next steps sections from what you know of the project (its code, README,
  history and this conversation), in plain markdown any person or other agent
  (Cursor, Codex and so on) can follow. Do not edit the marked block at the
  bottom; stale-context rewrites it at the end of each session. Then run
  \`${run} catchup\` so the history uses it. If the file already existed, it
  only refreshes the marked block; offer to update the sections above it too.
- **view**: the viewer never starts by itself; it runs only when the user
  asks. Run \`${run} view --background\` and give the user the link it prints:
  it starts the viewer with no window if it is not running, or prints the link
  of the one that is. The page only answers this computer and updates only
  when the user presses Refresh or reloads it. It stops by itself after two
  hours with no use; \`${run} view --stop\` stops it sooner.
- **plans**: run \`${run} plans\` and show the tree.
- **plan <name or number>**: run \`${run} plan <name or number>\` and summarise it.
- **rename <plan> <new name>**: run \`${run} rename <plan> "<new name>"\`. To
  correct other text, run \`${run} plan-edit <plan> --summary "<text>"\` (also
  \`--details\`, \`--reason\` and \`--name\`). It replaces the text, it does not
  add to it. The user can also press "Correct the text" in the viewer.
- **note <text>**: run \`${run} note "<text>"\`. For a note on one approach, add
  \`--plan "<name or number>"\` before the text. Use the user's own words.
- **status**: run \`${run} status\` (files read in this session, including
  files read by shell commands such as cat or grep, whether each is still
  current, how many times each went stale and when, and web pages read).
- **stats**: run \`${run} stats\`.
- **export**: run \`${run} export\` to save the whole story as one HTML file and
  tell the user where it is.
- **off**: run \`${run} setup --remove\`. Plan trees and notes are kept.

While working, keep the plan tree current with the plan_* tools if they are
available: log each approach you consider with plan_add, switch with
plan_choose, record why an approach was left, and fix wrong text with
plan_edit. Never repeat an approach the tree marks failed or dropped unless the
user asks.
`;
}

/** Install the skill (or, with asCommand, a slash command file) for this user. */
export function installSkill({ bin, home = os.homedir(), asCommand = false } = {}) {
  const file = asCommand
    ? path.join(home, '.claude', 'commands', 'stale-context.md')
    : path.join(home, '.claude', 'skills', 'stale-context', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, skillText(bin));
  return file;
}
