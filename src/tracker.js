// Core: remember what the agent has seen of each file, notice when a file
// changes under it, and describe the change briefly.
import fs from 'node:fs';
import path from 'node:path';
import {
  splitLines, diffLines, hasChanges, buildHunks, formatHunks,
  changedOldLines, mapRange, addedNewLines, stats as diffStats,
} from './diff.js';
import { sha256, putBlob, getBlob } from './store.js';
import { currentHead } from './git.js';

export const NOTE_HEADER =
  '[stale-context] Files you read have changed since you read them, so your copies are out of date. ' +
  'What changed is below; treat it as the current state.';

/** Bytes hashed from each end of a file too large to read whole. */
const SAMPLE = 64 * 1024;

/**
 * Stat and read a file. Returns null if it is missing or not a regular file,
 * { unreadable: true } if it exists but cannot be read right now (so it is
 * not mistaken for a deleted file), else its info. Files over maxFileBytes
 * are never read whole: they get a fingerprint from their size, times and
 * both ends, so a 3 GB log does not crash the hook.
 */
export function readFileInfo(absPath, cfg) {
  let st;
  try { st = fs.statSync(absPath); } catch { return null; }
  if (!st.isFile()) return null;
  const meta = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  if (st.size > cfg.maxFileBytes) {
    let fd;
    try {
      fd = fs.openSync(absPath, 'r');
      const head = Buffer.alloc(Math.min(SAMPLE, st.size));
      fs.readSync(fd, head, 0, head.length, 0);
      const tail = Buffer.alloc(Math.min(SAMPLE, st.size));
      fs.readSync(fd, tail, 0, tail.length, Math.max(0, st.size - tail.length));
      const hash = sha256(Buffer.concat([Buffer.from(`large:${st.size}:${st.mtimeMs}:${st.ctimeMs}:`), head, tail]));
      return { ...meta, hash, kind: 'large', text: null };
    } catch {
      return { ...meta, unreadable: true };
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  let buf;
  try { buf = fs.readFileSync(absPath); } catch { return { ...meta, unreadable: true }; }
  const kind = buf.subarray(0, 8000).includes(0) ? 'binary' : 'text';
  return {
    ...meta,
    hash: sha256(buf),
    size: buf.length,
    kind,
    text: kind === 'text' ? buf.toString('utf8') : null,
  };
}

function lineCount(text) {
  return text == null ? 0 : splitLines(text).length;
}

/** Sort, merge and simplify ranges; returns 'all' if they cover the file. */
export function normalizeRanges(ranges, lines) {
  if (ranges === 'all') return 'all';
  const rs = ranges
    .map(([s, e]) => [Math.max(1, s), Math.min(Math.max(lines, 1), e)])
    .filter(([s, e]) => s <= e)
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  if (lines === 0 || (out.length === 1 && out[0][0] === 1 && out[0][1] >= lines)) return 'all';
  return out;
}

function inRanges(ranges, line) {
  if (ranges === 'all') return true;
  return ranges.some(([s, e]) => line >= s && line <= e);
}

function mapRanges(ranges, ops) {
  if (ranges === 'all') return 'all';
  const out = [];
  for (const [s, e] of ranges) {
    const m = mapRange(ops, s, e);
    if (m) out.push(m);
  }
  return out;
}

function rangesText(ranges) {
  if (ranges === 'all') return 'the whole file';
  return 'lines ' + ranges.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(', ');
}

/** A path for messages: relative to the project when inside it, always with "/" (agents accept it on every OS). */
export function relPath(state, abs) {
  const slash = (p) => (path.sep === '\\' ? p.split('\\').join('/') : p);
  if (state.cwd) {
    const r = path.relative(state.cwd, abs);
    if (r && !r.startsWith('..') && !path.isAbsolute(r)) return slash(r);
  }
  return slash(abs);
}

export function resolvePath(state, p) {
  if (!p) return null;
  return path.resolve(state.cwd || process.cwd(), p);
}

function baselineFrom(info, ranges, now) {
  const rec = {
    hash: info.hash,
    blob: null,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    ino: info.ino,
    kind: info.kind,
    lines: lineCount(info.text),
    ranges,
    seenAt: now,
  };
  if (info.kind === 'text') {
    putBlob(info.hash, info.text);
    rec.blob = info.hash;
  }
  return rec;
}

/** Range a Read call covers, from its offset / limit. */
export function readRange(offset, limit, lines, cfg) {
  const start = Number(offset) > 0 ? Number(offset) : 1;
  const count = Number(limit) > 0 ? Number(limit) : cfg.readDefaultLimit;
  const end = start + count - 1;
  if (start <= 1 && end >= lines) return 'all';
  return [[start, Math.min(end, Math.max(lines, start))]];
}

/**
 * The agent read a file. Returns a change object if parts it had read
 * earlier (and did not just re-read) changed, else null.
 */
export function recordRead(state, abs, { offset, limit, tail, via } = {}, cfg) {
  const info = readFileInfo(abs, cfg);
  if (!info || info.unreadable) return null;
  const lines = lineCount(info.text);
  // `tail`: the last N lines (a shell `tail`); `via`: how it was read when
  // not with the Read tool ('shell' or 'search').
  if (Number(tail) > 0) { offset = Math.max(1, lines - Number(tail) + 1); limit = Number(tail); }
  const newRange = info.kind === 'text' ? readRange(offset, limit, lines, cfg) : 'all';
  const old = state.files[abs];
  let change = null;
  let ranges = newRange;

  let diff = null;
  if (old && old.hash === info.hash) {
    ranges = newRange === 'all' || old.ranges === 'all'
      ? 'all'
      : normalizeRanges([...old.ranges, ...newRange], lines);
  } else if (old && newRange !== 'all') {
    // Partial re-read of a file that changed: parts read earlier may be stale.
    const c = diffAgainst(old, info, cfg);
    diff = c;
    if (c && c.ops) {
      const mapped = mapRanges(old.ranges, c.ops);
      ranges = normalizeRanges(mapped === 'all' ? 'all' : [...mapped, ...newRange], lines);
      const touched = changedOldLines(c.ops).some((l) => inRanges(old.ranges, l));
      const allNewInRange = addedNewLines(c.ops).every((l) => inRanges(newRange, l));
      if (touched && !allNewInRange && c.type === 'modified') change = c;
    }
  }
  if (old && old.hash !== info.hash) {
    // The file changed since the agent's last look. Keep a record of it even
    // when this read already brings the agent up to date.
    logStale(state, abs, change || diff || diffAgainst(old, info, cfg), change ? 'warned' : 'reread');
  }
  state.files[abs] = baselineFrom(info, ranges === 'all' ? 'all' : normalizeRanges(ranges, lines), Date.now());
  if (via === 'shell' || via === 'search') state.files[abs].via = via;
  if (change) {
    state.files[abs].lastReport = { from: old.blob, to: info.hash, at: Date.now() };
    countChange(state, change);
  }
  return change;
}

/**
 * The agent changed a file itself (Edit / Write). Its copy is now current.
 * `whole` means it wrote the full content (Write).
 */
export function recordWrite(state, abs, { whole = false } = {}, cfg) {
  const info = readFileInfo(abs, cfg);
  if (info && info.unreadable) return;
  if (!info) {
    delete state.files[abs];
    return;
  }
  const lines = lineCount(info.text);
  const old = state.files[abs];
  let ranges = 'all';
  if (!whole && old && old.ranges !== 'all' && old.kind === 'text' && info.kind === 'text') {
    const oldText = getBlob(old.blob);
    if (oldText != null) {
      const ops = diffLines(splitLines(oldText), splitLines(info.text));
      const added = addedNewLines(ops).map((l) => [l, l]);
      ranges = normalizeRanges([...mapRanges(old.ranges, ops), ...added], lines);
    }
  }
  state.files[abs] = baselineFrom(info, ranges, Date.now());
}

function normalizeWs(text) {
  return text.replace(/\s+/g, '');
}

/** Compare a stored baseline with current file info. */
function diffAgainst(rec, info, cfg) {
  if (rec.kind !== 'text' || info.kind !== 'text') {
    return { type: info.kind === 'large' || rec.kind === 'large' ? 'large' : 'binary', oldSize: rec.size, info };
  }
  const oldText = getBlob(rec.blob);
  if (oldText == null) return { type: 'large', oldSize: rec.size, info };
  if (normalizeWs(oldText) === normalizeWs(info.text)) {
    const ops = diffLines(splitLines(oldText), splitLines(info.text));
    return { type: 'whitespace', ops, info, oldSize: rec.size };
  }
  const oldLines = splitLines(oldText);
  const newLines = splitLines(info.text);
  const ops = diffLines(oldLines, newLines);
  if (!hasChanges(ops)) return { type: 'whitespace', ops, info, oldSize: rec.size };
  if (rec.ranges !== 'all') {
    const changed = changedOldLines(ops);
    if (changed.every((l) => !inRanges(rec.ranges, l))) {
      return { type: 'outside-range', ops, oldLines, newLines, info, oldSize: rec.size, oldRanges: rec.ranges, changed };
    }
  }
  return { type: 'modified', ops, oldLines, newLines, info, oldSize: rec.size };
}

/**
 * One walk of the project per scan, shared by every missing file, so that
 * deleting a folder of 3,000 tracked files costs one walk, not 3,000.
 */
export function makeMoveIndex(state, cfg) {
  return { state, cfg, bySize: null, hashes: new Map() };
}

function buildIndex(idx, dir) {
  const { state, cfg } = idx;
  idx.bySize = new Map();
  const tracked = new Set(Object.keys(state.files));
  const ignore = new Set(cfg.ignoreDirs);
  let budget = cfg.moveSearchLimit;
  const head = currentHead(state.cwd || dir);
  const root = head ? head.root : state.cwd || dir;
  // Search the project folder first, then the rest of the repo: when the repo
  // is much bigger than the project (say a home folder kept in git), the
  // budget would otherwise run out before reaching the project's own files.
  const start = state.cwd && state.cwd !== root && !path.relative(root, state.cwd).startsWith('..') ? state.cwd : null;
  const queue = start ? [start, root] : [root];
  const seen = new Set();
  while (queue.length && budget > 0) {
    const d = queue.shift();
    if (seen.has(d)) continue;
    seen.add(d);
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (budget-- <= 0) break;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!ignore.has(e.name)) queue.push(p);
      } else if (e.isFile() && !tracked.has(p)) {
        try {
          const size = fs.statSync(p).size;
          if (!idx.bySize.has(size)) idx.bySize.set(size, []);
          idx.bySize.get(size).push(p);
        } catch { /* gone */ }
      }
    }
  }
}

function hashOf(idx, p) {
  if (!idx.hashes.has(p)) {
    let h = null;
    try { h = sha256(fs.readFileSync(p)); } catch { /* unreadable */ }
    idx.hashes.set(p, h);
  }
  return idx.hashes.get(p);
}

/** Look for a file with the same content elsewhere (a move or rename). */
export function findMoved(state, abs, rec, cfg, idx = makeMoveIndex(state, cfg)) {
  // An empty file "matches" every other empty file, so it proves nothing.
  if (!rec.hash || rec.kind === 'large' || !rec.size) return null;
  const found = (p) => { idx.claimed = idx.claimed || new Set(); if (idx.claimed.has(p)) return false; idx.claimed.add(p); return true; };
  const tracked = new Set(Object.keys(state.files));
  const dir = path.dirname(abs);
  // 1) Same folder (a rename).
  try {
    let budget = cfg.moveSearchLimit;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (budget-- <= 0) break;
      const p = path.join(dir, e.name);
      if (p === abs || tracked.has(p) || !e.isFile()) continue;
      try { if (fs.statSync(p).size !== rec.size) continue; } catch { continue; }
      if (hashOf(idx, p) === rec.hash && found(p)) return p;
    }
  } catch {
    // folder gone too
  }
  // 2) The whole project (a move), from the shared index.
  if (!idx.bySize) buildIndex(idx, dir);
  for (const p of idx.bySize.get(rec.size) || []) {
    if (p === abs || tracked.has(p)) continue;
    if (hashOf(idx, p) === rec.hash && found(p)) return p;
  }
  return null;
}

/** Content checked within this long of its last write may hide a same-size edit. */
const RACY_MS = 2000;

/** Check one tracked file. Returns a change object or null. Does not update state. */
export function checkFile(state, abs, cfg, idx) {
  const rec = state.files[abs];
  if (!rec) return null;
  let st;
  try { st = fs.statSync(abs); } catch { st = null; }
  if (!st || !st.isFile()) {
    const movedTo = findMoved(state, abs, rec, cfg, idx);
    return movedTo ? { type: 'moved', to: movedTo } : { type: 'deleted' };
  }
  // Size and mtime alone miss an edit that keeps the size and puts the old
  // mtime back (cp -p, touch -d, some sync tools). ctime and the inode
  // cannot be set back, so compare those too. And if the content was last
  // checked within RACY_MS of the file's mtime, a later edit in the same
  // clock tick would not move mtime, so hash it again.
  const verified = rec.verifiedAt || rec.seenAt || 0;
  const racy = verified - rec.mtimeMs < RACY_MS;
  const same = st.mtimeMs === rec.mtimeMs && st.size === rec.size &&
    (rec.ctimeMs == null || st.ctimeMs === rec.ctimeMs) &&
    (rec.ino == null || st.ino === rec.ino);
  if (same && !racy) return null;
  const info = readFileInfo(abs, cfg);
  if (!info) return { type: 'deleted' };
  if (info.unreadable) return null; // try again next time
  if (info.hash === rec.hash) {
    // touched but same content
    rec.mtimeMs = info.mtimeMs;
    rec.ctimeMs = info.ctimeMs;
    rec.ino = info.ino;
    rec.verifiedAt = Date.now();
    return null;
  }
  return diffAgainst(rec, info, cfg);
}

/** Most stale-log entries kept per session; the oldest go first. */
export const STALE_LOG_MAX = 500;

/**
 * Remember that the agent's copy of a file went out of date. The entry stays
 * after the file is re-read, so you can look back and see when and how often
 * each file changed under the agent. `how`: "warned" (a note told the agent),
 * "edit-stopped" (an edit on the old copy was refused), or "reread" (the
 * agent read the new version before any note went out).
 */
export function logStale(state, abs, change, how = 'warned') {
  if (!change) return;
  if (!Array.isArray(state.staleLog)) state.staleLog = [];
  const e = { path: abs, at: Date.now(), type: change.type, how };
  if (change.type === 'moved' && change.to) e.to = change.to;
  if (Array.isArray(change.ops)) {
    const n = diffStats(change.ops);
    e.added = n.add;
    e.removed = n.del;
  }
  state.staleLog.push(e);
  if (state.staleLog.length > STALE_LOG_MAX) state.staleLog.splice(0, state.staleLog.length - STALE_LOG_MAX);
}

/** Per file (relative path): how many times it went stale and when, newest first. */
export function staleSummary(state, { keep = 10 } = {}) {
  const out = {};
  for (const e of Array.isArray(state.staleLog) ? state.staleLog : []) {
    if (!e || typeof e.path !== 'string') continue;
    const rel = relPath(state, e.path);
    const s = out[rel] || (out[rel] = { count: 0, last: 0, events: [] });
    s.count++;
    const at = Number(e.at) || 0;
    if (at > s.last) s.last = at;
    const ev = { at, type: String(e.type || 'modified'), how: String(e.how || 'warned') };
    if (Number.isInteger(e.added)) ev.added = e.added;
    if (Number.isInteger(e.removed)) ev.removed = e.removed;
    if (typeof e.to === 'string') ev.to = relPath(state, e.to);
    s.events.push(ev);
  }
  for (const k of Object.keys(out)) {
    out[k].events.sort((a, b) => b.at - a.at);
    out[k].events = out[k].events.slice(0, keep);
  }
  return out;
}

function countChange(state, change) {
  const s = state.stats;
  s.filesReported++;
  if (change.type === 'whitespace') s.whitespaceOnly++;
  if (change.type === 'outside-range') s.outsideRange++;
  if (change.type === 'deleted') s.deleted++;
  if (change.type === 'moved') s.moved++;
  if (change.info) s.fullCharsAvoided += change.info.size;
}

/** After the agent has been told, its copy matches the current file. */
export function applyChange(state, abs, change, how = 'warned') {
  const rec = state.files[abs];
  if (!rec) return;
  countChange(state, change);
  logStale(state, abs, change, how);
  if (change.type === 'deleted') {
    delete state.files[abs];
    return;
  }
  if (change.type === 'moved') {
    delete state.files[abs];
    state.files[change.to] = { ...rec, seenAt: Date.now() };
    return;
  }
  const info = change.info;
  const lines = lineCount(info.text);
  let ranges = 'all';
  if (rec.ranges !== 'all' && change.ops) {
    // Lines shown in a full diff note are now known too.
    const shown = change.type === 'modified' ? addedNewLines(change.ops).map((l) => [l, l]) : [];
    ranges = normalizeRanges([...mapRanges(rec.ranges, change.ops), ...shown], lines);
  }
  const next = baselineFrom(info, ranges, Date.now());
  if (rec.via) next.via = rec.via;
  if (rec.blob && next.blob) next.lastReport = { from: rec.blob, to: next.blob, at: Date.now() };
  state.files[abs] = next;
}

/** Check every tracked file (except `exclude`) and the git branch. */
export function scanAll(state, cfg, { exclude } = {}) {
  const changes = [];
  const idx = makeMoveIndex(state, cfg);
  for (const abs of Object.keys(state.files)) {
    if (abs === exclude) continue;
    const c = checkFile(state, abs, cfg, idx);
    if (c) changes.push({ abs, change: c });
  }
  let branch = null;
  const head = currentHead(state.cwd || process.cwd());
  if (head) {
    if (state.git && state.git.head !== head.head && state.git.root === head.root) {
      branch = { from: state.git.head, to: head.head };
      state.stats.branchSwitches++;
    }
    state.git = head;
  }
  return { changes, branch };
}

function fmtSize(n) {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Longest line shown in a note; minified files can have 200 KB lines. */
const MAX_LINE = 300;
export function clip(line) {
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} ... (+${line.length - MAX_LINE} more chars on this line)` : line;
}

function spanText(nums) {
  if (!nums.length) return '';
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  return lo === hi ? `line ${lo}` : `lines ${lo}-${hi}`;
}

/** One file's note. Returns { text, cut } where cut counts dropped diff lines. */
export function describeChange(state, abs, change, cfg, maxLines = cfg.maxLinesPerFile) {
  const rel = relPath(state, abs);
  switch (change.type) {
    case 'deleted':
      return { text: `- ${rel} was deleted.` };
    case 'moved':
      return { text: `- ${rel} was moved to ${relPath(state, change.to)} (same content). Use the new path.` };
    case 'binary':
      return { text: `- ${rel} (binary) changed: ${fmtSize(change.oldSize)} -> ${fmtSize(change.info.size)}.` };
    case 'large':
      return { text: `- ${rel} changed (${fmtSize(change.info.size)}, too large to diff). Re-read only the parts you need.` };
    case 'whitespace': {
      const { add, del } = diffStats(change.ops);
      if (!add && !del) {
        return { text: `- ${rel} only had its line endings changed (for example Windows CRLF to LF). The text is the same.` };
      }
      return {
        text: `- ${rel} was reformatted: only spacing or line breaks changed (${add + del} lines), the code itself is the same. ` +
          'Exact text and line numbers may differ, so re-read a few lines before quoting them in an edit.',
      };
    }
    case 'outside-range': {
      const { add, del } = diffStats(change.ops);
      return {
        text: `- ${rel} changed only outside what you read (you read ${rangesText(change.oldRanges)}; ` +
          `changes at old ${spanText(change.changed)}, +${add} -${del}). What you saw is still correct, though line numbers after the change may have shifted.`,
      };
    }
    default: {
      const { add, del } = diffStats(change.ops);
      const hunks = buildHunks(change.ops, change.oldLines, change.newLines, cfg.contextLines);
      const body = formatHunks(hunks).map(clip);
      if (!change.info.text.length) return { text: `- ${rel} is now empty (it had ${change.oldLines.length} lines).` };
      const head = `- ${rel} changed (+${add} -${del} lines). Current content of the changed parts:`;
      const diffText = [head, ...body].join('\n');
      // For a small file the whole current text can be shorter than a diff.
      const whole = change.newLines.map((l, i) => `${String(i + 1).padStart(4)}  ${clip(l)}`);
      if (whole.length <= maxLines && whole.join('\n').length < body.join('\n').length) {
        return { text: [`- ${rel} changed (+${add} -${del} lines). It is short, so here it is in full, with line numbers:`, ...whole].join('\n') };
      }
      if (body.length <= maxLines) return { text: diffText };
      const shown = body.slice(0, maxLines);
      const cut = body.length - maxLines;
      const lastHunk = hunks[hunks.length - 1];
      const tail = `  ... ${cut} more diff lines not shown. Call the stale_diff tool with path "${rel}" for the full diff, ` +
        `or re-read lines ${hunks[0].bStart}-${lastHunk.bStart + lastHunk.bLen - 1}.`;
      return { text: [head, ...shown, tail].join('\n'), cut };
    }
  }
}

/** Build the combined note for a set of changes, within the size budget. */
export function buildNote(state, changes, branch, cfg) {
  if (!changes.length && !branch) return null;
  const parts = [NOTE_HEADER];
  if (branch) {
    parts.push(`Git branch changed: ${branch.from} -> ${branch.to}.` +
      (changes.length ? ` ${changes.length} file(s) you read differ on this branch.` : ' None of the files you read changed.'));
  }
  // Many deletions at once (a folder removed, a clean checkout) read
  // better as one line than as one line per file.
  let rest = changes;
  const gone = changes.filter((c) => c.change.type === 'deleted');
  if (gone.length > 5) {
    rest = changes.filter((c) => c.change.type !== 'deleted');
    parts.push(`- ${gone.length} files you read were deleted: ${nameList(state, gone.map((c) => c.abs), 10)}.`);
  }
  let used = parts.join('\n').length;
  const skipped = [];
  for (const { abs, change } of rest) {
    let d = describeChange(state, abs, change, cfg);
    if (used + d.text.length > cfg.maxNoteChars) {
      d = describeChange(state, abs, change, cfg, 6);
      if (used + d.text.length > cfg.maxNoteChars) { skipped.push(abs); continue; }
    }
    parts.push(d.text);
    used += d.text.length + 1;
  }
  if (skipped.length) {
    parts.push(`- Also changed (left out to keep this short): ${nameList(state, skipped, 15)}. Call stale_diff for any of them, or stale_status for the full list.`);
  }
  return parts.join('\n');
}

function nameList(state, abss, max) {
  const names = abss.slice(0, max).map((a) => relPath(state, a));
  return names.join(', ') + (abss.length > max ? `, and ${abss.length - max} more` : '');
}

/** Scan, apply, and return a note (or null). The main entry for hooks. */
export function checkAndReport(state, cfg, opts = {}) {
  const { changes, branch } = scanAll(state, cfg, opts);
  const note = buildNote(state, changes, branch, cfg);
  for (const { abs, change } of changes) applyChange(state, abs, change);
  if (note) state.stats.noteChars += note.length;
  return note;
}

/** Full diff between the agent's copy and now, or of the last reported change. */
export function fullDiff(state, abs, cfg) {
  const rec = state.files[abs];
  if (!rec) return { text: `${relPath(state, abs)} is not being tracked (it was not read in this session).` };
  const c = checkFile(state, abs, cfg);
  if (c) {
    const d = describeChange(state, abs, c, cfg, Infinity);
    applyChange(state, abs, c);
    return { text: d.text, live: true };
  }
  const lr = rec.lastReport;
  if (!lr) return { text: `${relPath(state, abs)} has not changed since you read it.` };
  const a = getBlob(lr.from);
  const b = getBlob(lr.to);
  if (a == null || b == null) return { text: 'The earlier version is no longer stored.' };
  const oldLines = splitLines(a);
  const newLines = splitLines(b);
  const ops = diffLines(oldLines, newLines);
  const body = formatHunks(buildHunks(ops, oldLines, newLines, cfg.contextLines)).map(clip);
  return { text: [`Last change to ${relPath(state, abs)} (already reported, shown in full):`, ...body].join('\n') };
}

/** Table of tracked files and whether each is current. */
export function statusReport(state, cfg) {
  const rows = [];
  for (const abs of Object.keys(state.files).sort()) {
    const rec = state.files[abs];
    const c = checkFile(state, abs, cfg);
    const status = c ? (c.type === 'modified' ? 'stale' : c.type) : 'current';
    const how = rec.via === 'shell' ? ', by a shell command' : rec.via === 'search' ? ', by a search' : '';
    rows.push({ path: relPath(state, abs), status, seen: rangesText(rec.ranges) + how, size: rec.size });
  }
  return rows;
}

export function tokens(chars) {
  return Math.ceil(chars / 4);
}

export function statsReport(state) {
  const s = state.stats;
  const saved = Math.max(0, s.fullCharsAvoided - s.noteChars) + s.readCharsAvoided;
  return {
    filesTracked: Object.keys(state.files).length,
    ...s,
    noteTokens: tokens(s.noteChars),
    fullRereadTokensAvoided: tokens(s.fullCharsAvoided),
    estimatedTokensSaved: tokens(saved),
  };
}
