import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  // Lines of diff shown per file before cutting it short.
  maxLinesPerFile: 40,
  // Characters across one whole note (all files together).
  maxNoteChars: 6000,
  // Unchanged lines shown around each change.
  contextLines: 2,
  // "block": stop an edit of a stale file and show the diff first.
  // "warn": let the edit run, and attach the diff right after it.
  // "off": no edit guard.
  guardEdits: 'block',
  // Stop a re-read of a file that has not changed since it was read
  // (only for ranges already read). Off by default.
  blockRedundantReads: false,
  // Files bigger than this are tracked by hash only (no diff).
  maxFileBytes: 1024 * 1024,
  // How many lines Read returns when no limit is given (Claude Code: 2000).
  readDefaultLimit: 2000,
  // Max files looked at when searching for a moved file.
  moveSearchLimit: 5000,
  // Directories skipped when searching for a moved file.
  ignoreDirs: ['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv'],
  // Plan tree: hooks put it back after a reset and remind the agent to use it.
  planTree: true,
  // Fewest prompts between two reminders to log approaches.
  planReminderEvery: 5,
  // Sessions not touched for this many days are removed.
  keepDays: 7,
  // Projects already under way: at the first session start, snapshot every
  // file and read the git history and HANDOVER/README/TODO into a history.
  catchUp: true,
  // HANDOVER.md at the end of each session: "update" (refresh the block
  // stale-context keeps in an existing one), "create" (also write one when the
  // project has none), "off".
  handover: 'update',
  // Git commits read into the history.
  historyCommits: 60,
  // Watch files the agent reads with shell commands (cat, head, tail, grep,
  // Get-Content...) and list web pages it reads with WebFetch.
  watchShellReads: true,
  // The plan viewer: "auto" starts it in the background with each session
  // (one per project, on this computer only); "off" leaves it to
  // `stale-context view`.
  viewer: 'auto',
  // Port for the auto-started viewer; 0 picks one per project that stays the same.
  viewerPort: 0,
  // The auto-started viewer stops after this many minutes with nobody looking.
  viewerIdleMinutes: 120,
};

export function homeDir() {
  return process.env.STALE_CONTEXT_HOME || path.join(os.homedir(), '.claude', 'stale-context');
}

/**
 * Settings come from (later wins): defaults, ~/.claude/stale-context/config.json,
 * <project>/.stale-context.json.
 */
export function loadConfig(cwd) {
  const cfg = { ...DEFAULTS };
  const files = [path.join(homeDir(), 'config.json')];
  if (cwd) files.push(path.join(cwd, '.stale-context.json'));
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const k of Object.keys(DEFAULTS)) if (k in raw) cfg[k] = raw[k];
    } catch {
      // missing or invalid file: keep defaults
    }
  }
  return cfg;
}
