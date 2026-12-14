// Catch-up for projects that were already under way when stale-context was
// added. It records where tracking started (a snapshot of every file, and a
// git checkpoint when the project is a repo), and fills a history of what
// came before from the git log and the project's own notes: HANDOVER.md,
// README and TODO files.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256 } from './store.js';
import { loadConfig } from './config.js';
import { takeCheckpoint, repoRoot } from './checkpoint.js';
import { planRoot, plansFile, fmtDate, restoreTo, withPlans } from './plans.js';

export const AUTO_START = '<!-- stale-context:auto:start -->';
export const AUTO_END = '<!-- stale-context:auto:end -->';

const MAX_FILES = 5000; // files listed in the starting snapshot
const HASH_BUDGET = 32 * 1024 * 1024; // bytes hashed for the snapshot; past this, size and time only
const ITEM_MAX = 300;
const ITEMS_PER_SECTION = 20;

/** Forward slashes on every OS, so notes and the viewer read the same everywhere. */
function slash(p) {
  return p.split(path.sep).join('/');
}

function git(root, args) {
  // windowsHide: the viewer runs with no console of its own, so without it Windows opens
  // a new console window for every git call.
  return execFileSync('git', args, { cwd: root, timeout: 15000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString('utf8');
}

// ---------------------------------------------------------------------------
// Starting snapshot

/** Every project file git would see, or a walk of the folder when it is not a repo. */
export function listProjectFiles(dir, cfg = loadConfig(dir)) {
  const root = planRoot(dir);
  const repo = repoRoot(root);
  if (repo) {
    try {
      const raw = git(root, ['-c', 'core.quotepath=off', 'ls-files', '-co', '--exclude-standard', '-z', '--', '.']);
      const all = raw.split('\0').filter(Boolean);
      // ls-files prints paths relative to the folder it runs in.
      return { root, files: all.slice(0, MAX_FILES), truncated: all.length > MAX_FILES, git: true };
    } catch {
      // fall through to a plain walk
    }
  }
  const skip = new Set([...(cfg.ignoreDirs || []), '.git']);
  const files = [];
  let truncated = false;
  const walk = (abs, rel) => {
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (files.length >= MAX_FILES) { truncated = true; return; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(path.join(abs, e.name), r);
      } else if (e.isFile()) {
        files.push(r);
      }
    }
  };
  walk(root, '');
  return { root, files, truncated, git: false };
}

function baselineFile(dir) {
  return plansFile(dir).replace(/\.json$/, '.baseline.json');
}

/** Size, modified time and (within a budget) content hash of each file. */
function manifest(root, files, maxFileBytes) {
  let budget = HASH_BUDGET;
  const out = {};
  for (const rel of files) {
    let st;
    try { st = fs.statSync(path.join(root, rel)); } catch { continue; }
    if (!st.isFile()) continue;
    let hash = null;
    if (st.size <= maxFileBytes && st.size <= budget) {
      try {
        hash = sha256(fs.readFileSync(path.join(root, rel)));
        budget -= st.size;
      } catch { hash = null; }
    }
    out[slash(rel)] = { size: st.size, mtime: Math.floor(st.mtimeMs), hash };
  }
  return out;
}

/**
 * Record where tracking starts: a snapshot of every file and, in a git
 * repo, a checkpoint commit (never touching HEAD, the branch or the index).
 */
export function takeBaseline(dir, { now = Date.now() } = {}) {
  const cfg = loadConfig(dir);
  const { root, files, truncated, git: isGit } = listProjectFiles(dir, cfg);
  const files2 = manifest(root, files, cfg.maxFileBytes);
  let checkpoint = null;
  if (isGit) {
    try {
      const cp = takeCheckpoint(root, 'tracking-start', 'stale-context: tracking started');
      if (cp) checkpoint = { commit: cp.commit, ref: cp.ref, branch: cp.branch, head: cp.head, at: cp.at };
    } catch (err) {
      checkpoint = { error: String(err.message || err).split('\n')[0] };
    }
  }
  const file = baselineFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: now, root, files: files2 }));
  fs.renameSync(tmp, file);
  return { at: now, files: Object.keys(files2).length, truncated, git: isGit, checkpoint };
}

const sinceCache = new Map();

/** Files added, changed or removed since tracking started. Cached for a few seconds. */
export function changedSinceStart(dir, { maxAgeMs = 5000 } = {}) {
  const file = baselineFile(dir);
  const hit = sinceCache.get(file);
  if (hit && Date.now() - hit.time < maxAgeMs) return hit.value;
  let base;
  try { base = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!base || typeof base.files !== 'object') return null;
  const cfg = loadConfig(dir);
  const { root, files } = listProjectFiles(dir, cfg);
  const now = new Set();
  const added = [];
  const changed = [];
  for (const rel0 of files) {
    const rel = slash(rel0);
    now.add(rel);
    const was = base.files[rel];
    let st;
    try { st = fs.statSync(path.join(root, rel0)); } catch { continue; }
    if (!was) { added.push(rel); continue; }
    if (st.size === was.size && Math.floor(st.mtimeMs) === was.mtime) continue;
    if (was.hash && st.size === was.size && st.size <= cfg.maxFileBytes) {
      try { if (sha256(fs.readFileSync(path.join(root, rel0))) === was.hash) continue; } catch { /* count as changed */ }
    }
    changed.push(rel);
  }
  const removed = Object.keys(base.files).filter((p) => !now.has(p));
  const value = { at: base.at, added, changed, removed };
  sinceCache.set(file, { time: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------------------
// Git history

/** Recent commits on HEAD, newest first: { sha, at, subject, files, ins, del }. */
export function gitCommits(dir, limit = 60) {
  const root = planRoot(dir);
  if (!repoRoot(root)) return [];
  let raw;
  try {
    raw = git(root, ['-c', 'core.quotepath=off', 'log', `-n${limit}`, '--no-merges', '--format=%x1e%H%x1f%ct%x1f%s', '--shortstat', 'HEAD']);
  } catch {
    return []; // no commits yet
  }
  const out = [];
  for (const rec of raw.split('\x1e')) {
    const lines = rec.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;
    const [sha, ct, subject] = lines[0].split('\x1f');
    if (!/^[0-9a-f]{40}$/.test(sha || '')) continue;
    const stat = lines.slice(1).join(' ');
    const num = (re) => { const m = re.exec(stat); return m ? Number(m[1]) : 0; };
    out.push({
      sha,
      at: Number(ct) * 1000,
      subject: (subject || '').slice(0, ITEM_MAX),
      files: num(/(\d+) files? changed/),
      ins: num(/(\d+) insertions?/),
      del: num(/(\d+) deletions?/),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Project notes: HANDOVER.md, README, TODO

export const HANDOVER_NAMES = ['HANDOVER.md', 'handover.md', 'Handover.md', 'docs/HANDOVER.md'];
const README_NAMES = ['README.md', 'readme.md', 'Readme.md', 'README.txt', 'README'];
const TODO_NAMES = ['TODO.md', 'todo.md', 'TODO.txt', 'TODO', 'docs/TODO.md'];

const SECTION_WORDS = [
  ['goal', /^(goal|goals|purpose|about|overview|what (this|it) is|project)\b/i],
  ['done', /^(done|done so far|completed|finished|progress|what'?s done|what has been done|history|changelog)\b/i],
  ['decisions', /^(decisions?|key decisions|choices|why)\b/i],
  ['inProgress', /^(in progress|current(ly)?|working on|now|status|ongoing|where (we|things) stand)\b/i],
  ['next', /^(next|next steps|to ?do|todos|remaining|open|plan|up next|what'?s next)\b/i],
];

export function findFile(root, names) {
  for (const n of names) {
    const p = path.join(root, n);
    try { if (fs.statSync(p).isFile()) return n; } catch { /* try next */ }
  }
  return null;
}

function readText(root, rel, max = 256 * 1024) {
  try {
    const buf = fs.readFileSync(path.join(root, rel));
    return buf.subarray(0, max).toString('utf8').replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

/** Drop the part stale-context writes itself, so it is never read back as the user's words. */
export function withoutAutoBlock(text) {
  const a = text.indexOf(AUTO_START);
  if (a < 0) return text;
  const b = text.indexOf(AUTO_END, a);
  return text.slice(0, a) + (b < 0 ? '' : text.slice(b + AUTO_END.length));
}

function clean(s) {
  const t = s.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
  // An all-italic line is a placeholder ("_Not written yet._"), not content.
  if (/^_[^_]+_$/.test(t)) return '';
  return t.slice(0, ITEM_MAX);
}

/** Bullet items (or sentences, when there are no bullets) of one section. */
function items(body) {
  const lines = body.split('\n');
  const bullets = [];
  for (const l of lines) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(l);
    if (m && m[2].trim()) bullets.push({ text: clean(m[2]), checked: m[1] ? m[1].toLowerCase() === 'x' : null });
  }
  if (bullets.length) return bullets.filter((b) => b.text);
  const para = clean(body.split(/\n\s*\n/).find((p) => p.trim() && !/^\s*[#|>`]/.test(p)) || '');
  return para ? [{ text: para, checked: null }] : [];
}

/** Split markdown into { heading, body } sections at ## (or #) headings. */
function sections(text) {
  const out = [];
  let cur = { heading: '', level: 0, body: [] };
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^(#{1,3})\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) {
      out.push(cur);
      cur = { heading: m[2], level: m[1].length, body: [] };
    } else {
      cur.body.push(line);
    }
  }
  out.push(cur);
  return out.map((s) => ({ heading: s.heading, level: s.level, body: s.body.join('\n') }));
}

function keyFor(heading) {
  const h = heading.replace(/[*_`:]/g, '').trim();
  for (const [k, re] of SECTION_WORDS) if (re.test(h)) return k;
  return null;
}

function emptySummary() {
  return { title: '', goal: '', done: [], decisions: [], inProgress: [], next: [], sources: [] };
}

function push(list, texts) {
  for (const t of texts) {
    if (list.length >= ITEMS_PER_SECTION) break;
    if (t && !list.includes(t)) list.push(t);
  }
}

/** What the project's own notes say about where it stands. */
export function readProjectNotes(dir) {
  const root = planRoot(dir);
  const sum = emptySummary();
  const handover = findFile(root, HANDOVER_NAMES);
  if (handover) {
    const text = readText(root, handover);
    if (text != null) {
      sum.sources.push(handover);
      for (const s of sections(withoutAutoBlock(text))) {
        const k = keyFor(s.heading);
        if (!k) continue;
        const its = items(s.body);
        if (k === 'goal') { if (!sum.goal && its.length) sum.goal = its.map((i) => i.text).join(' ').slice(0, ITEM_MAX * 2); }
        else push(sum[k], its.map((i) => i.text));
      }
    }
  }
  const readme = findFile(root, README_NAMES);
  if (readme) {
    const text = readText(root, readme, 64 * 1024);
    if (text != null) {
      sum.sources.push(readme);
      const t = /^#\s+(.+?)\s*#*\s*$/m.exec(text);
      if (t) sum.title = clean(t[1]).slice(0, 120);
      if (!sum.goal) {
        const secs = sections(text);
        // The first paragraph under the title, else under a Goal/About heading.
        const top = secs.find((s) => s.level <= 1 && items(s.body).length) || secs.find((s) => keyFor(s.heading) === 'goal' && items(s.body).length);
        if (top) {
          const it = items(top.body);
          sum.goal = (it[0].checked === null && it.length > 1 && !/^\s*[-*+]/m.test(top.body) ? it[0].text : it.map((i) => i.text).slice(0, 3).join('; ')).slice(0, ITEM_MAX * 2);
        }
      }
      for (const s of sections(text)) {
        const k = keyFor(s.heading);
        if (k === 'next') {
          const its = items(s.body);
          push(sum.done, its.filter((i) => i.checked === true).map((i) => i.text));
          push(sum.next, its.filter((i) => i.checked !== true).map((i) => i.text));
        }
      }
    }
  }
  const todo = findFile(root, TODO_NAMES);
  if (todo) {
    const text = readText(root, todo, 64 * 1024);
    if (text != null) {
      sum.sources.push(todo);
      const its = sections(text).flatMap((s) => items(s.body).filter((i) => i.checked !== null || /^\s*[-*+\d]/m.test(s.body)));
      push(sum.done, its.filter((i) => i.checked === true).map((i) => i.text));
      push(sum.next, its.filter((i) => i.checked !== true).map((i) => i.text));
    }
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Catch-up

/** Commits that were already there when tracking started (reachable from HEAD at that time). */
function commitsBefore(dir, baseline) {
  const head = baseline && baseline.checkpoint && baseline.checkpoint.head;
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return null;
  try {
    return new Set(git(planRoot(dir), ['rev-list', '-n', '2000', head]).split('\n').filter(Boolean));
  } catch {
    return null; // that commit is gone (history rewritten): fall back to dates
  }
}

// Git keeps whole seconds: a commit in the same second as the start is not
// counted as older than it.
function startSecond(h) {
  return Math.floor(Number(h.baseline.at) / 1000) * 1000;
}

/**
 * Was this commit made before tracking started? Also right for history saved
 * by older versions, which counted merged-in older commits as new.
 */
export function madeBefore(c, h) {
  return !!(c && (c.before || (h && h.baseline && Number(c.at) < startSecond(h))));
}

/** Commits split into before tracking and since, oldest-first order kept. */
export function splitCommits(h) {
  const all = (h && h.commits) || [];
  return { before: all.filter((c) => madeBefore(c, h)), after: all.filter((c) => !madeBefore(c, h)) };
}

export function hasHistory(data) {
  return !!(data.history && data.history.baseline);
}

/**
 * Fill data.history: take the starting snapshot if there is none yet, then
 * (re)read the git log and the project's notes. Safe to run again: the
 * starting point stays where it was.
 */
export function catchUp(data, dir, { now = Date.now(), commits = 60 } = {}) {
  const h = data.history && typeof data.history === 'object' ? data.history : {};
  const fresh = !h.baseline;
  if (fresh) h.baseline = takeBaseline(dir, { now });
  const earlier = commitsBefore(dir, h.baseline);
  h.commits = gitCommits(dir, commits).map((c) => {
    const reached = earlier ? earlier.has(c.sha) : false;
    const old = c.at < startSecond(h);
    // A commit made before tracking but brought in later by a merge is not
    // work done since tracking started: it counts as before, marked merged.
    return { ...c, before: reached || old, ...(earlier && !reached && old ? { merged: true } : {}) };
  });
  h.summary = readProjectNotes(dir);
  h.caughtUpAt = now;
  data.history = h;
  return { fresh, history: h };
}

function summaryLines(sum, { each = 5 } = {}) {
  const out = [];
  if (sum.goal) out.push(`Goal: ${sum.goal}`);
  const list = (title, arr) => { if (arr.length) out.push(`${title}:\n` + arr.slice(0, each).map((t) => `  - ${t}`).join('\n') + (arr.length > each ? `\n  (${arr.length - each} more)` : '')); };
  list('Done before tracking', sum.done);
  list('Decisions', sum.decisions);
  list('In progress', sum.inProgress);
  list('Next', sum.next);
  return out;
}

function cpShort(cp) {
  if (!cp) return 'not a git repository, so no code checkpoint';
  if (cp.error) return `code checkpoint not saved (${cp.error})`;
  return `code saved as copy ${cp.commit.slice(0, 8)} (kept apart, not on any branch${cp.branch ? `; taken while on ${cp.branch}` : ''})`;
}

/** Report after a catch-up run, for the CLI and the tools. */
export function catchUpText(res, dir) {
  const h = res.history;
  const b = h.baseline;
  const lines = [];
  lines.push(res.fresh
    ? `Tracking starts now (${fmtDate(b.at)} UTC): snapshot of ${b.files} file(s)${b.truncated ? ` (first ${MAX_FILES} only)` : ''}, ${cpShort(b.checkpoint)}.`
    : `Tracking started ${fmtDate(b.at)} UTC. History read again.`);
  const before = splitCommits(h).before;
  lines.push(before.length ? `Read ${before.length} earlier commit(s) from git.` : 'No earlier git commits found.');
  lines.push(h.summary.sources.length ? `Read notes from ${h.summary.sources.join(', ')}.` : 'No HANDOVER.md, README or TODO file found.');
  if (!findFile(planRoot(dir), HANDOVER_NAMES)) {
    lines.push('Tip: run `stale-context handover` (or /stale-context handover) to write HANDOVER.md, so the history also has the goal, decisions and next steps, and any other agent can pick the project up.');
  }
  return lines.join('\n');
}

/** Full history, for `stale-context history` and the plan_history tool. */
export function historyText(data, dir) {
  if (!hasHistory(data)) {
    return 'No history yet for this project. Run `stale-context catchup` (or /stale-context catchup) to read its git history and notes.';
  }
  const h = data.history;
  const lines = [`Tracking started ${fmtDate(h.baseline.at)} UTC (${cpShort(h.baseline.checkpoint)}).`];
  lines.push(...summaryLines(h.summary, { each: 10 }));
  if (h.summary.sources.length) lines.push(`(from ${h.summary.sources.join(', ')})`);
  const { before, after } = splitCommits(h);
  const merged = before.filter((c) => c.merged).length;
  if (before.length) {
    lines.push('Commits before tracking (newest first):');
    for (const c of before.slice(0, 25)) lines.push(`  ${c.sha.slice(0, 8)} ${fmtDate(c.at).slice(0, 10)} ${c.subject}`);
    if (before.length > 25) lines.push(`  (${before.length - 25} older)`);
  }
  if (after.length) lines.push(`Commits made since tracking started: ${after.length}.`);
  if (merged) lines.push(`${merged} older commit(s) made before tracking came in later through a merge; they are listed with the earlier commits, not counted as new work.`);
  const since = changedSinceStart(dir);
  if (since) {
    const n = since.added.length + since.changed.length + since.removed.length;
    lines.push(n ? `Files changed since tracking started: ${n} (${since.changed.length} changed, ${since.added.length} new, ${since.removed.length} removed).` : 'No files have changed since tracking started.');
  }
  lines.push('To bring the code back to a point in this history, use plan_restore with history set to a commit (or "start" for where tracking began).');
  return lines.join('\n');
}

/** A few lines for the agent's briefing at session start and after a reset. */
export function historyBriefing(data) {
  if (!hasHistory(data)) return null;
  const h = data.history;
  const s = h.summary || emptySummary();
  const before = splitCommits(h).before;
  if (!s.goal && !s.done.length && !s.inProgress.length && !s.next.length && !before.length) return null;
  const lines = [`[project history] This project was already under way when tracking started (${fmtDate(h.baseline.at)} UTC).`];
  lines.push(...summaryLines(s, { each: 4 }));
  if (before.length) lines.push('Latest earlier commits: ' + before.slice(0, 4).map((c) => `"${c.subject}"`).join('; '));
  lines.push('Use plan_history for more. Build on this rather than redoing it.');
  return lines.join('\n');
}

/** Restore the code to a point in the history: "start" or a commit (sha prefix). */
export function restoreHistory(data, ref, { confirm = false } = {}) {
  if (!hasHistory(data)) throw new Error('This project has no history yet. Run catch-up first.');
  const h = data.history;
  const r = String(ref || '').trim().toLowerCase();
  if (r === 'start' || r === 'tracking start') {
    const cp = h.baseline.checkpoint;
    if (!cp || cp.error) throw new Error('There is no code checkpoint for where tracking started' + (cp && cp.error ? ` (${cp.error})` : ' (not a git repository)') + '.');
    return restoreTo(data, cp.commit, `the code as it was when tracking started (${fmtDate(h.baseline.at)})`, { confirm, tool: 'plan_restore' });
  }
  if (!/^[0-9a-f]{4,40}$/.test(r)) throw new Error('history must be "start" or a commit id from plan_history.');
  const hits = h.commits.filter((c) => c.sha.startsWith(r));
  if (hits.length !== 1) throw new Error(hits.length ? `"${ref}" matches more than one commit; give more of the id.` : `No commit in the history starts with "${ref}".`);
  const c = hits[0];
  return restoreTo(data, c.sha, `commit ${c.sha.slice(0, 8)} "${c.subject}" (${fmtDate(c.at)})`, { confirm, tool: 'plan_restore' });
}

/** Clean copy of the history for the viewer and exported story. */
export function historyView(data, dir) {
  if (!hasHistory(data)) return null;
  const h = data.history;
  const s = h.summary || emptySummary();
  const str = (v, n = ITEM_MAX) => (typeof v === 'string' ? v.slice(0, n) : '');
  const arr = (a) => (Array.isArray(a) ? a.slice(0, ITEMS_PER_SECTION).map((t) => str(t)) : []);
  const cp = h.baseline.checkpoint;
  let since = null;
  try { since = changedSinceStart(dir); } catch { since = null; }
  return {
    startedAt: Number(h.baseline.at) || null,
    files: Number(h.baseline.files) || 0,
    checkpoint: cp && !cp.error && cp.commit ? { commit: String(cp.commit).slice(0, 8), branch: cp.branch ? str(cp.branch, 200) : null } : null,
    summary: { title: str(s.title, 120), goal: str(s.goal, ITEM_MAX * 2), done: arr(s.done), decisions: arr(s.decisions), inProgress: arr(s.inProgress), next: arr(s.next), sources: arr(s.sources) },
    // Oldest first, for the bar, with every commit made before tracking
    // ahead of the marker (merged-in older commits included).
    commits: (() => {
      const { before, after } = splitCommits({ ...h, commits: (h.commits || []).slice(0, 60) });
      const one = (c) => ({
        sha: String(c.sha).slice(0, 8), at: Number(c.at) || 0, subject: str(c.subject),
        files: Number(c.files) || 0, ins: Number(c.ins) || 0, del: Number(c.del) || 0,
        before: madeBefore(c, h), merged: !!c.merged,
      });
      return [...before.map(one).reverse(), ...after.map(one).reverse()];
    })(),
    since: since ? {
      count: since.added.length + since.changed.length + since.removed.length,
      changed: since.changed.length, added: since.added.length, removed: since.removed.length,
      list: [...since.changed.map((p) => ['changed', p]), ...since.added.map((p) => ['new', p]), ...since.removed.map((p) => ['removed', p])]
        .slice(0, 30).map(([k, p]) => ({ kind: k, path: str(p, 400) })),
    } : null,
  };
}

/** Catch-up on a project folder under the plan tree's lock. Returns the report text. */
export function catchUpProject(dir) {
  const cfg = loadConfig(dir);
  return withPlans(dir, (data) => catchUpText(catchUp(data, dir, { commits: cfg.historyCommits }), dir));
}
