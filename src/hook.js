// Claude Code hook handler. Reads the hook's JSON from stdin, prints the
// hook's JSON answer (or nothing) on stdout. Never fails the agent's turn.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, homeDir } from './config.js';
import { shellReads, cleanUrl } from './shellreads.js';
import { autoViewOn, ensureViewer, runningViewer } from './autoview.js';
import { loadState, saveState, withLock, maybeGc, newState } from './store.js';
import { loadPlans, withPlans, briefing, promptNote, noteFile, recoveredNote } from './plans.js';
import { catchUp, hasHistory, historyBriefing } from './history.js';
import { refreshHandover } from './handover.js';
import {
  recordRead, recordWrite, checkAndReport, checkFile, applyChange, buildNote,
  readRange, resolvePath, relPath, readFileInfo,
} from './tracker.js';

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const WEB_MAX = 100;

/** Is abs inside the project folder? Shell reads outside it are not watched. */
function insideProject(state, abs) {
  const root = path.resolve(projectDir(state.cwd));
  const rel = path.relative(root, abs);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Keep a short list of web pages the agent read, newest first. */
export function noteWebRead(state, url) {
  const u = cleanUrl(url);
  if (!u) return;
  if (!Array.isArray(state.web)) state.web = [];
  const old = state.web.find((w) => w.url === u);
  if (old) { old.count = (old.count || 1) + 1; old.at = Date.now(); } else state.web.push({ url: u, at: Date.now(), count: 1 });
  state.web.sort((a, b) => b.at - a.at);
  if (state.web.length > WEB_MAX) state.web.length = WEB_MAX;
}

function filePathOf(input) {
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const p = ti.file_path || ti.notebook_path || ti.path;
  return typeof p === 'string' && p ? p : null;
}

/** The project folder: Claude Code sets CLAUDE_PROJECT_DIR for hooks. */
export function projectDir(cwd) {
  return process.env.CLAUDE_PROJECT_DIR || cwd || process.cwd();
}

function context(event, text) {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

/** Handle one hook event. Returns the JSON object to print, or null. */
export function handleHook(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const event = input.hook_event_name;
  const sessionId = typeof input.session_id === 'string' && input.session_id ? input.session_id : 'default';
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const cfg = loadConfig(cwd);

  return withLock(sessionId, () => {
    let state = loadState(sessionId, cwd);
    let out = null;

    if (event === 'SessionStart') {
      const source = input.source || 'startup';
      if (source === 'clear' || source === 'compact') {
        // The agent's context was wiped or summarized: it no longer holds
        // the files it read, so start tracking from scratch.
        const stats = state.stats;
        const { staleLog, staleLogSince, web } = state;
        state = newState(sessionId, cwd);
        state.stats = { ...stats, resets: (stats.resets || 0) + 1 };
        // The record of when files went stale is history, not context: keep
        // it, with when it began, and the list of web pages read.
        if (Array.isArray(staleLog)) state.staleLog = staleLog;
        if (Number(staleLogSince)) state.staleLogSince = staleLogSince;
        if (Array.isArray(web)) state.web = web;
      }
      // Put the plan tree back in front of the agent (new session, resume,
      // or after its context was cleared or summarized).
      if (cfg.planTree) {
        const dir = projectDir(cwd);
        let data = loadPlans(dir);
        if (cfg.catchUp && !hasHistory(data) && !data.recovered) {
          // First session in a project that may already be half done: note
          // where tracking starts and read what came before.
          try {
            data = withPlans(dir, (d) => { catchUp(d, dir, { commits: cfg.historyCommits }); return d; });
          } catch { /* never block the session on this */ }
        }
        const parts = [recoveredNote(data), historyBriefing(data), briefing(data)].filter(Boolean);
        if (parts.length) out = context('SessionStart', parts.join('\n\n'));
      }
      // The plan viewer starts by itself, once per project.
      if (cfg.planTree && autoViewOn(cfg)) {
        let v = null;
        try { v = ensureViewer(projectDir(cwd), cfg); } catch { v = null; }
        if (v && (v.started || source === 'startup' || source === 'resume')) {
          const say = `stale-context viewer: ${v.url} (this computer only)`;
          const tell = `[stale-context] The plan viewer for this project is open at ${v.url} (this computer only). Give the user this link if they ask where to see the plan tree or which files went stale.`;
          out = out || context('SessionStart', '');
          out.hookSpecificOutput.additionalContext = [out.hookSpecificOutput.additionalContext, tell].filter(Boolean).join('\n\n');
          out.systemMessage = say;
        }
      }
    } else if (event === 'SessionEnd') {
      // Keep HANDOVER.md current for whoever (or whichever agent) comes next.
      if (cfg.planTree && cfg.handover !== 'off') {
        const dir = projectDir(cwd);
        try {
          withPlans(dir, (d) => refreshHandover(d, dir, { create: cfg.handover === 'create' }));
        } catch { /* ignore */ }
      }
    } else if (event === 'PreToolUse') {
      out = preToolUse(state, input, cfg);
    } else if (event === 'PostToolUse') {
      out = postToolUse(state, input, cfg);
    } else if (event === 'UserPromptSubmit') {
      const notes = [];
      const note = checkAndReport(state, cfg);
      if (note) notes.push(note);
      if (cfg.planTree) {
        const pn = withPlans(projectDir(cwd), (data) => promptNote(data, input.prompt, cfg.planReminderEvery));
        if (pn) notes.push(pn);
      }
      if (notes.length) out = context('UserPromptSubmit', notes.join('\n\n'));
      // Bring the viewer back if it stopped (idle, or the computer slept).
      if (cfg.planTree && autoViewOn(cfg) && !runningViewer(projectDir(cwd))) {
        try { ensureViewer(projectDir(cwd), cfg, { waitMs: 0 }); } catch { /* ignore */ }
      }
    }

    if (state.recovered) {
      // The session record could not be read and was started over.
      const warn = '[stale-context] My record of the files you read in this session was damaged, so I started a new one ' +
        '(the old file was kept). Files you read before now are no longer watched: re-read any file before you edit it.';
      delete state.recovered;
      out = mergeContext(out, event, warn);
    }
    try { maybeGc(cfg.keepDays); } catch { /* ignore */ }
    saveState(state);
    return out;
  });
}

function mergeContext(out, event, text) {
  if (!['SessionStart', 'UserPromptSubmit', 'PostToolUse'].includes(event)) return out;
  if (!out) return context(event, text);
  const h = out.hookSpecificOutput;
  if (h.additionalContext != null) h.additionalContext = `${text}\n\n${h.additionalContext}`;
  return out;
}

function preToolUse(state, input, cfg) {
  const tool = input.tool_name;
  const abs = resolvePath(state, filePathOf(input));
  if (!abs || !state.files[abs]) return null;

  if (EDIT_TOOLS.has(tool) && cfg.guardEdits !== 'off') {
    const change = checkFile(state, abs, cfg);
    if (!change) return null;
    const note = buildNote(state, [{ abs, change }], null, cfg);
    applyChange(state, abs, change, cfg.guardEdits === 'block' ? 'edit-stopped' : 'warned');
    state.stats.noteChars += note.length;
    if (cfg.guardEdits === 'block') {
      state.stats.editsBlocked++;
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `${note}\nYour ${tool} was not applied because ${relPath(state, abs)} changed after you read it. ` +
            'Adjust the edit to the current text above and try again. If the editor still asks you to re-read the file, ' +
            're-read only the lines around your edit.',
        },
      };
    }
    // warn: let it run; the note goes out right after the tool finishes.
    state.pending[abs] = note;
    return null;
  }

  if (tool === 'Read' && cfg.blockRedundantReads) {
    const rec = state.files[abs];
    const change = checkFile(state, abs, cfg);
    if (change) return null;
    const ti = input.tool_input || {};
    const want = readRange(ti.offset, ti.limit, rec.lines, cfg);
    const covered = rec.ranges === 'all' ||
      (want !== 'all' && rec.ranges.some(([s, e]) => want[0][0] >= s && want[0][1] <= e));
    const key = JSON.stringify(want);
    if (!covered) return null;
    if (rec.lastDenied === key) {
      // Second identical attempt: the agent really wants it, let it through.
      delete rec.lastDenied;
      return null;
    }
    rec.lastDenied = key;
    state.stats.readsBlocked++;
    state.stats.readCharsAvoided += rec.size;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `[stale-context] You already read ${relPath(state, abs)} (${want === 'all' ? 'the whole file' : `lines ${want[0][0]}-${want[0][1]}`}) ` +
          'and it has not changed since, so it is still in your context above. ' +
          'If you truly need it again, repeat the same Read and it will go through.',
      },
    };
  }
  return null;
}

function postToolUse(state, input, cfg) {
  const tool = input.tool_name;
  const abs = resolvePath(state, filePathOf(input));
  const notes = [];

  if (tool === 'Read' && abs) {
    const ti = input.tool_input || {};
    const change = recordRead(state, abs, { offset: ti.offset, limit: ti.limit }, cfg);
    if (change) {
      const n = buildNote(state, [{ abs, change }], null, cfg);
      state.stats.noteChars += n.length;
      notes.push(n);
    }
  } else if (SHELL_TOOLS.has(tool) && cfg.watchShellReads) {
    // `cat`, `head`, `grep`, `Get-Content` and the like show the agent files too.
    const ti = input.tool_input || {};
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : state.cwd;
    for (const r of shellReads(ti.command, { cwd, ps: tool === 'PowerShell' })) {
      if (!insideProject(state, r.path)) continue;
      const whole = r.limit == null && r.tail == null && r.offset == null;
      const change = recordRead(state, r.path, { offset: r.offset, limit: whole ? Infinity : r.limit, tail: r.tail, via: r.how }, cfg);
      if (change) {
        const n = buildNote(state, [{ abs: r.path, change }], null, cfg);
        state.stats.noteChars += n.length;
        notes.push(n);
      }
    }
  } else if (tool === 'Grep' && abs && cfg.watchShellReads) {
    // The Grep tool on one file shows the agent its matching lines.
    const ti = input.tool_input || {};
    if (ti.output_mode === 'content') recordRead(state, abs, { limit: Infinity, via: 'search' }, cfg);
  } else if (tool === 'WebFetch' && cfg.watchShellReads) {
    noteWebRead(state, (input.tool_input || {}).url);
  } else if (EDIT_TOOLS.has(tool) && abs) {
    if (state.pending[abs]) {
      notes.push(state.pending[abs] + `\n(Your ${tool} ran on the current file; check it still does what you meant.)`);
      delete state.pending[abs];
    }
    recordWrite(state, abs, { whole: tool === 'Write' }, cfg);
    if (cfg.planTree) {
      const dir = projectDir(state.cwd);
      withPlans(dir, (data) => noteFile(data, path.relative(dir, abs) || abs));
    }
  }

  // Any tool (Bash above all) can change other files the agent has read.
  const note = checkAndReport(state, cfg, { exclude: abs || undefined });
  if (note) notes.push(note);
  if (!notes.length) return null;
  return context('PostToolUse', notes.join('\n\n'));
}

function logError(err) {
  try {
    fs.mkdirSync(homeDir(), { recursive: true });
    fs.appendFileSync(path.join(homeDir(), 'errors.log'), `${new Date().toISOString()} ${err && err.stack || err}\n`);
  } catch {
    // nothing else to do
  }
}

/** CLI entry: read stdin, handle, print. Always exits 0. */
export async function runHookCli() {
  let raw = '';
  try {
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || '{}');
    const out = handleHook(input);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    logError(err);
  }
}

export { readFileInfo };
