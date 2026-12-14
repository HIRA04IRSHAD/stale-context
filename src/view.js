// The plan viewer: a page that draws the plan tree, lets you click a plan
// for its details, replays how the tree grew, and lists the files the agent
// read. `serveView` runs it live on 127.0.0.1; `storyHtml` makes one
// self-contained file with the data built in.
import { historyView } from './history.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { loadPlans, planRoot, STATUSES, withPlans, addNote, editNote, deleteNote, editPlan } from './plans.js';
import { loadConfig } from './config.js';
import { projectSessions, loadState } from './store.js';
import { statusReport, staleSummary } from './tracker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(here, 'viewer');

/** Plans folder: Claude Code sets CLAUDE_PROJECT_DIR for hooks and tools. */
function projectOf(cwd) {
  return process.env.CLAUDE_PROJECT_DIR || cwd || process.cwd();
}

function str(v, max = 4000) {
  if (v == null) return '';
  const s = String(v);
  return s.length > max ? s.slice(0, max) + ' ...' : s;
}

function cleanCheckpoint(cp) {
  if (!cp) return null;
  if (cp.error) return { error: str(cp.error, 200) };
  return { commit: str(cp.commit, 12).slice(0, 8), branch: cp.branch ? str(cp.branch, 120) : null, at: Number(cp.at) || null };
}

/**
 * Every change to the tree in order, for the replay slider. Built from each
 * plan's history; `seq` (newer trees) gives the exact order across plans.
 */
export function replayEvents(data) {
  const out = [];
  for (const n of data.nodes) {
    (n.history || []).forEach((h, i) => {
      out.push({ id: n.id, event: str(h.event, 40), note: str(h.note, 600), at: Number(h.at) || 0, seq: h.seq ?? null, i });
    });
  }
  // The user's own notes take their place in the story too.
  (Array.isArray(data.userNotes) ? data.userNotes : []).forEach((u, i) => {
    out.push({ id: Number.isInteger(u.plan) ? u.plan : null, event: 'user-note', note: str(u.text, 600), at: Number(u.at) || 0, seq: u.seq ?? null, i, noteId: u.id });
  });
  const rank = (e) => (e.event === 'proposed' ? 0 : e.event === 'chosen' ? 2 : 1);
  out.sort((a, b) => {
    if (a.seq != null && b.seq != null) return a.seq - b.seq;
    if (a.at !== b.at) return a.at - b.at;
    if (a.id === b.id) return a.i - b.i;
    return rank(a) - rank(b);
  });
  return out.map(({ i, seq, ...e }) => e);
}

const STALE_KEEP = 10;

/** Every session's stale log in this project, merged per file. */
export function staleLogRows(sessions) {
  const merged = {};
  for (const st of sessions) {
    const sum = staleSummary(st, { keep: STALE_KEEP });
    for (const [rel, s] of Object.entries(sum)) {
      const m = merged[rel] || (merged[rel] = { count: 0, last: 0, events: [] });
      m.count += s.count;
      m.last = Math.max(m.last, s.last);
      m.events.push(...s.events);
    }
  }
  for (const m of Object.values(merged)) {
    m.events.sort((a, b) => b.at - a.at);
    m.events = m.events.slice(0, STALE_KEEP).map((e) => {
      const out = { at: e.at, type: str(e.type, 40), how: str(e.how, 40) };
      if (e.added != null) out.added = e.added;
      if (e.removed != null) out.removed = e.removed;
      if (e.to) out.to = str(e.to, 400);
      return out;
    });
  }
  return merged;
}

/**
 * Files read in the latest session of this project, current or not, each
 * with how many times it went stale (from every session kept for this
 * project). Files that went stale before but are not watched now are listed
 * too, as "not watched".
 */
export function fileRows(cwd) {
  const sessions = projectSessions(cwd);
  if (!sessions.length) return { session: null, rows: [], staleTotal: 0, logSince: null, web: [] };
  const st = sessions[0];
  const state = loadState(st.sessionId, st.cwd || cwd);
  const cfg = loadConfig(state.cwd || cwd);
  const log = staleLogRows(sessions);
  const none = { count: 0, last: null, events: [] };
  const rows = statusReport(state, cfg).map((r) => ({
    path: str(r.path, 400), status: r.status, seen: str(r.seen, 200), size: r.size,
    stale: log[r.path] || none,
  }));
  const shown = new Set(rows.map((r) => r.path));
  const gone = Object.keys(log).filter((p) => !shown.has(p)).sort((a, b) => log[b].last - log[a].last);
  for (const p of gone) rows.push({ path: str(p, 400), status: 'unwatched', seen: '', size: null, stale: log[p] });
  const staleTotal = Object.values(log).reduce((n, s) => n + s.count, 0);
  // The earliest time any kept session began its stale log: before this,
  // nothing was recorded, so "no entries" must not read as "never stale".
  const starts = sessions.map((x) => Number(x.staleLogSince)).filter((n) => n > 0);
  const logSince = starts.length ? Math.min(...starts) : null;
  const web = (Array.isArray(state.web) ? state.web : []).slice(0, 30)
    .filter((w) => w && typeof w.url === 'string' && /^https?:\/\//.test(w.url))
    .map((w) => ({ url: str(w.url, 300), at: Number(w.at) || 0, count: Number(w.count) || 1 }));
  return { session: { updatedAt: state.updatedAt }, rows, staleTotal, logSince, web };
}

/** Everything the page needs, with only plain values (no paths outside the project). */
export function viewData(cwd, { files } = {}) {
  const dir = projectOf(cwd);
  const data = loadPlans(dir);
  const root = planRoot(dir);
  const nodes = data.nodes.map((n) => ({
    id: n.id,
    parent: n.parent ?? null,
    name: str(n.name, 200),
    summary: str(n.summary, 600),
    details: str(n.details),
    status: STATUSES.includes(n.status) ? n.status : 'proposed',
    reason: n.reason ? str(n.reason, 600) : null,
    borrowedFrom: (n.borrowedFrom || []).filter((b) => Number.isInteger(b)),
    files: (n.files || []).map((f) => str(f, 400)).slice(0, 50),
    checkpoints: { start: cleanCheckpoint(n.checkpoints && n.checkpoints.start), end: cleanCheckpoint(n.checkpoints && n.checkpoints.end) },
    history: (n.history || []).map((h) => ({ at: Number(h.at) || 0, event: str(h.event, 40), note: str(h.note, 600) })),
    createdAt: Number(n.createdAt) || null,
  }));
  return {
    project: path.basename(root),
    generatedAt: Date.now(),
    current: data.current ?? null,
    nodes,
    events: replayEvents(data),
    notes: (Array.isArray(data.userNotes) ? data.userNotes : []).map((u) => ({
      id: u.id, plan: Number.isInteger(u.plan) ? u.plan : null, text: str(u.text, 2000),
      at: Number(u.at) || null, editedAt: Number(u.editedAt) || null,
    })),
    files: files || fileRows(dir),
    history: historyView(data, dir),
  };
}

/** JSON that is safe inside a <script> element: no "<" can close it. */
export function scriptJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * The page. mode "live" fetches new data only when you press Refresh; mode "story" has the
 * data built in and needs nothing else.
 */
export function pageHtml(data, mode = 'live', { token = null } = {}) {
  const css = fs.readFileSync(path.join(ASSETS, 'style.css'), 'utf8');
  const js = fs.readFileSync(path.join(ASSETS, 'client.js'), 'utf8');
  const title = `${data.project} plan tree`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>${escapeHtml(title)}</title>
<style>
${css}
</style>
</head>
<body class="mode-${mode}">
<div id="app"></div>
<script id="view-data" type="application/json">${scriptJson(data)}</script>
<script>
window.VIEW_MODE = ${JSON.stringify(mode)};
window.VIEW_TOKEN = ${mode === 'live' && token ? JSON.stringify(String(token)) : 'null'};
${js}
</script>
</body>
</html>
`;
}

/** The project story: one self-contained file. */
export function storyHtml(cwd, opts = {}) {
  return pageHtml(viewData(cwd, opts), 'story');
}

export function writeStory(cwd, file) {
  const out = path.resolve(cwd || process.cwd(), file || 'plan-story.html');
  fs.writeFileSync(out, storyHtml(cwd));
  return out;
}

/**
 * Serve the live viewer on 127.0.0.1 only. Requests whose Host header is not
 * this machine are refused, so a web page cannot reach it by DNS tricks.
 * Resolves to { server, url, port }.
 */
export function serveView(cwd, { port = 0, host = '127.0.0.1' } = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('The viewer only listens on this computer (127.0.0.1).');
  // A fresh secret per run. Only the page this server sends knows it, so a
  // web page from anywhere else cannot add, change or delete notes.
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    server.lastSeen = Date.now(); // for the background viewer's idle stop
    const addr = server.address();
    const okHosts = new Set([`127.0.0.1:${addr.port}`, `localhost:${addr.port}`, `[::1]:${addr.port}`]);
    if (!okHosts.has(String(req.headers.host || '').toLowerCase())) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'POST' && (req.url === '/api/notes' || req.url === '/api/plan')) {
      handlePost(cwd, req, res, token, okHosts, req.url === '/api/plan' ? planAction : noteAction);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET' });
      res.end();
      return;
    }
    const base = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/') {
        res.writeHead(200, { ...base, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP });
        res.end(pageHtml(viewData(cwd), 'live', { token }));
      } else if (url.pathname === '/data.json') {
        res.writeHead(200, { ...base, 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(viewData(cwd)));
      } else if (url.pathname === '/export') {
        const d = viewData(cwd);
        const name = `${d.project.replace(/[^A-Za-z0-9._-]/g, '_') || 'project'}-plan-story.html`;
        res.writeHead(200, {
          ...base,
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': `attachment; filename="${name}"`,
        });
        res.end(pageHtml(d, 'story'));
      } else {
        res.writeHead(404, { ...base, 'content-type': 'text/plain' });
        res.end('Not found');
      }
    } catch (err) {
      res.writeHead(500, { ...base, 'content-type': 'text/plain' });
      res.end('The viewer could not read the plan data.');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.lastSeen = Date.now();
      const p = server.address().port;
      resolve({ server, port: p, url: `http://127.0.0.1:${p}/` });
    });
  });
}

const BODY_MAX = 32 * 1024;

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

/** POST /api/notes: { action: "add" | "edit" | "delete", plan, id, text }. */
function noteAction(data, msg) {
  if (msg.action === 'add') {
    const plan = msg.plan == null || msg.plan === '' ? null : Number(msg.plan);
    if (plan != null && !Number.isInteger(plan)) throw new Error('That plan id is not a number.');
    return addNote(data, { plan, text: msg.text });
  }
  if (msg.action === 'edit') return editNote(data, msg.id, msg.text);
  if (msg.action === 'delete') return deleteNote(data, msg.id);
  throw new Error('Unknown action.');
}

/** POST /api/plan: { action: "edit", plan, name?, summary?, details?, reason? }. */
function planAction(data, msg) {
  if (msg.action !== 'edit') throw new Error('Unknown action.');
  const id = Number(msg.plan);
  if (!Number.isInteger(id)) throw new Error('That plan id is not a number.');
  const opts = {};
  for (const k of ['name', 'summary', 'details', 'reason']) {
    if (msg[k] == null) continue;
    if (typeof msg[k] !== 'string') throw new Error(`The ${k} must be text.`);
    opts[k] = msg[k];
  }
  return editPlan(data, id, opts).node;
}

/**
 * A change sent from the page. Needs the page's secret in the
 * x-stale-context-token header (a custom header, so other sites' pages cannot
 * send it), JSON content, and, when the browser names one, an Origin on this
 * computer.
 */
function handlePost(cwd, req, res, token, okHosts, action) {
  const origin = req.headers.origin;
  if (origin && !okHosts.has(String(origin).toLowerCase().replace(/^http:\/\//, ''))) return sendJson(res, 403, { error: 'Not allowed from another site.' });
  const given = String(req.headers['x-stale-context-token'] || '');
  if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) {
    return sendJson(res, 403, { error: 'Missing or wrong viewer key. Reload the page.' });
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return sendJson(res, 415, { error: 'Send JSON.' });
  let body = '';
  let tooBig = false;
  req.setEncoding('utf8');
  req.on('data', (c) => {
    if (tooBig) return;
    body += c;
    if (body.length > BODY_MAX) { tooBig = true; body = ''; }
  });
  req.on('end', () => {
    if (tooBig) return sendJson(res, 413, { error: 'That is too long.' });
    let msg;
    try { msg = JSON.parse(body); } catch { return sendJson(res, 400, { error: 'That was not valid JSON.' }); }
    if (!msg || typeof msg !== 'object') return sendJson(res, 400, { error: 'Nothing to do.' });
    const dir = projectOf(cwd);
    try {
      const done = withPlans(dir, (data) => action(data, msg));
      sendJson(res, 200, { ok: true, note: { id: done.id }, data: viewData(cwd) });
    } catch (err) {
      sendJson(res, 400, { error: str(err.message, 300) });
    }
  });
}
