import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { homeDir } from './config.js';

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
}

function safeId(id) {
  return String(id || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}

export function sessionsDir() {
  return path.join(homeDir(), 'sessions');
}
export function blobsDir() {
  return path.join(homeDir(), 'blobs');
}

export function newState(sessionId, cwd) {
  const now = Date.now();
  return {
    version: 1,
    sessionId,
    cwd: cwd || null,
    createdAt: now,
    updatedAt: now,
    git: null,
    files: {},
    pending: {},
    staleLog: [],
    // When this session's stale log began. Sessions from before the log
    // existed get it on their first save with this version.
    staleLogSince: now,
    // Web pages read with WebFetch: { url (no query), at, count }.
    web: [],
    stats: {
      filesReported: 0,
      noteChars: 0,
      fullCharsAvoided: 0,
      whitespaceOnly: 0,
      outsideRange: 0,
      deleted: 0,
      moved: 0,
      branchSwitches: 0,
      editsBlocked: 0,
      readsBlocked: 0,
      readCharsAvoided: 0,
      resets: 0,
    },
  };
}

export function sessionPath(sessionId) {
  return path.join(sessionsDir(), safeId(sessionId) + '.json');
}

/**
 * Move aside a file that could not be parsed, so a bad write or a hand
 * edit never silently throws away what was in it. Returns the copy's path.
 */
export function keepBroken(file) {
  const dest = `${file}.broken-${Date.now()}`;
  try { fs.renameSync(file, dest); return dest; } catch { return null; }
}

export function loadState(sessionId, cwd) {
  const p = sessionPath(sessionId);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return newState(sessionId, cwd); }
  try {
    const st = JSON.parse(raw);
    if (st && st.version === 1 && st.files && typeof st.files === 'object') {
      st.pending = st.pending || {};
      if (!Array.isArray(st.staleLog)) st.staleLog = [];
      if (!Number(st.staleLogSince)) st.staleLogSince = null;
      if (!Array.isArray(st.web)) st.web = [];
      st.stats = { ...newState(sessionId, cwd).stats, ...(st.stats || {}) };
      if (cwd && !st.cwd) st.cwd = cwd;
      return st;
    }
  } catch {
    // fall through
  }
  // Unreadable: start over, but keep the old file and say so once.
  const st = newState(sessionId, cwd);
  st.recovered = keepBroken(p) || true;
  return st;
}

export function saveState(state) {
  ensureDir(sessionsDir());
  state.updatedAt = Date.now();
  if (!Number(state.staleLogSince)) state.staleLogSince = state.updatedAt;
  const p = sessionPath(state.sessionId);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, p);
}

/** Run fn while holding a per-session lock (hooks can fire in parallel). */
export function withLock(sessionId, fn) {
  ensureDir(sessionsDir());
  const lock = sessionPath(sessionId) + '.lock';
  const deadline = Date.now() + 10000;
  let held = false;
  while (!held) {
    try {
      fs.mkdirSync(lock);
      held = true;
    } catch {
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > 30000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        // lock vanished; retry
      }
      if (Date.now() > deadline) break; // give up waiting; run unlocked
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    if (held) fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Store text content addressed by hash. */
export function putBlob(hash, text) {
  ensureDir(blobsDir());
  const p = path.join(blobsDir(), hash + '.gz');
  if (!fs.existsSync(p)) {
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(text, 'utf8')));
    fs.renameSync(tmp, p);
  }
}

export function getBlob(hash) {
  if (!hash) return null;
  try {
    return zlib.gunzipSync(fs.readFileSync(path.join(blobsDir(), hash + '.gz'))).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Every saved session in this project (same cwd, or a folder inside it),
 * newest first. Never another project's sessions: their files are not yours.
 */
export function projectSessions(cwd) {
  const here = path.resolve(cwd || process.cwd());
  let entries = [];
  try {
    entries = fs.readdirSync(sessionsDir()).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of entries) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(sessionsDir(), f), 'utf8'));
      if (!st || !st.cwd) continue;
      const theirs = path.resolve(st.cwd);
      const rel = path.relative(theirs, here);
      if (theirs === here || (rel && !rel.startsWith('..') && !path.isAbsolute(rel))) out.push(st);
    } catch {
      // skip broken file
    }
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** The most recently used session in this project. */
export function latestSession(cwd) {
  return projectSessions(cwd)[0] || null;
}

/** Remove old sessions and blobs no session points to. */
export function gc(keepDays) {
  const cutoff = Date.now() - keepDays * 86400000;
  const live = new Set();
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(sessionsDir()).filter((f) => f.endsWith('.json'));
  } catch {
    return 0;
  }
  for (const f of entries) {
    const p = path.join(sessionsDir(), f);
    try {
      const st = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (st.updatedAt < cutoff) { fs.rmSync(p, { force: true }); removed++; continue; }
      for (const rec of Object.values(st.files || {})) {
        if (rec.blob) live.add(rec.blob);
        if (rec.lastReport) { live.add(rec.lastReport.from); live.add(rec.lastReport.to); }
      }
      for (const pend of Object.values(st.pending || {})) {
        if (pend.from) live.add(pend.from);
      }
    } catch {
      // leave unreadable files alone
    }
  }
  try {
    for (const f of fs.readdirSync(blobsDir())) {
      const h = f.replace(/\.gz$/, '');
      if (!live.has(h)) {
        const p = path.join(blobsDir(), f);
        if (Date.now() - fs.statSync(p).mtimeMs > 3600000) { fs.rmSync(p, { force: true }); removed++; }
      }
    }
  } catch {
    // no blobs yet
  }
  return removed;
}

/** Run gc at most every few hours, from any hook (long sessions never restart). */
export function maybeGc(keepDays, everyMs = 6 * 3600000) {
  const stamp = path.join(homeDir(), 'last-gc');
  try {
    if (Date.now() - fs.statSync(stamp).mtimeMs < everyMs) return 0;
  } catch { /* never ran */ }
  ensureDir(homeDir());
  fs.writeFileSync(stamp, String(Date.now()));
  return gc(keepDays);
}
