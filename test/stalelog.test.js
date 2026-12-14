import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, lines } from './helpers.js';
import { handleHook } from '../src/hook.js';
import { loadState, saveState, newState, sessionPath } from '../src/store.js';
import { logStale, staleSummary, STALE_LOG_MAX } from '../src/tracker.js';
import { callTool } from '../src/mcp.js';
import { fileRows, viewData, storyHtml } from '../src/view.js';

function session(config, sb = sandbox(config)) {
  const sid = 'sess-' + Math.random().toString(36).slice(2);
  const ev = (hook_event_name, extra = {}) => handleHook({ hook_event_name, session_id: sid, cwd: sb.proj, ...extra });
  const read = (p, ti = {}) => ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: p, ...ti } });
  const bash = () => ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'true' } });
  const log = () => loadState(sid, sb.proj).staleLog;
  return { ...sb, sid, ev, read, bash, log };
}

const row = (rows, p) => rows.find((r) => r.path === p);

test('a warned change is logged, and the log stays after the file is re-read', () => {
  const s = session();
  const p = s.file('app.js', lines(20));
  s.read(p);
  s.file('app.js', lines(20, (i) => (i === 5 ? 'changed 5' : `line ${i}`)) + 'extra\n');
  assert.ok(s.bash());
  let log = s.log();
  assert.equal(log.length, 1);
  assert.equal(log[0].type, 'modified');
  assert.equal(log[0].how, 'warned');
  assert.equal(log[0].added, 2);
  assert.equal(log[0].removed, 1);
  s.read(p);
  log = s.log();
  assert.equal(log.length, 1, 're-reading the same content adds nothing');
  const r = row(fileRows(s.proj).rows, 'app.js');
  assert.equal(r.status, 'current');
  assert.equal(r.stale.count, 1);
  assert.equal(r.stale.events[0].how, 'warned');
  assert.ok(r.stale.last > 0);
});

test('a change the agent re-reads before any warning is still logged', () => {
  const s = session();
  const p = s.file('notes.md', lines(10));
  s.read(p);
  s.file('notes.md', lines(10, (i) => (i === 2 ? 'new two' : `line ${i}`)));
  assert.equal(s.read(p), null, 'a whole re-read needs no note');
  const log = s.log();
  assert.equal(log.length, 1);
  assert.equal(log[0].how, 'reread');
  assert.equal(log[0].type, 'modified');
});

test('an edit stopped on an old copy is logged as edit-stopped', () => {
  const s = session({ guardEdits: 'block' });
  const p = s.file('a.py', lines(10));
  s.read(p);
  s.file('a.py', lines(10, (i) => (i === 3 ? 'someone else' : `line ${i}`)));
  const out = s.ev('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p } });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(s.log()[0].how, 'edit-stopped');
});

test('touching a file without changing it is not logged', () => {
  const s = session();
  const p = s.file('same.txt', lines(5));
  s.read(p);
  s.file('same.txt', lines(5));
  s.bash();
  assert.equal(s.log().length, 0);
});

test('the log survives a context clear and is counted across sessions of the project', () => {
  const sb = sandbox();
  const a = session(undefined, sb);
  const p = sb.file('x.js', lines(8));
  a.read(p);
  sb.file('x.js', lines(8, (i) => (i === 1 ? 'one' : `line ${i}`)));
  a.bash();
  a.ev('SessionStart', { source: 'clear' });
  assert.equal(a.log().length, 1, 'kept after /clear');
  assert.deepEqual(loadState(a.sid, sb.proj).files, {}, 'files start over');

  const b = session(undefined, sb);
  b.read(p);
  sb.file('x.js', lines(8, (i) => (i === 2 ? 'two' : `line ${i}`)));
  b.bash();
  const rows = fileRows(sb.proj);
  assert.equal(rows.staleTotal, 2);
  assert.equal(row(rows.rows, 'x.js').stale.count, 2);

  // Another project's session never shows here.
  const other = sandbox();
  const c = session(undefined, other);
  const q = other.file('x.js', lines(3));
  c.read(q);
  other.file('x.js', 'gone\n');
  c.bash();
  assert.equal(fileRows(other.proj).staleTotal, 1);
});

test('a deleted file keeps its record and shows as not watched', () => {
  const s = session();
  const p = s.file('old.txt', lines(4));
  s.read(p);
  fs.rmSync(p);
  s.bash();
  assert.equal(s.log()[0].type, 'deleted');
  const r = row(fileRows(s.proj).rows, 'old.txt');
  assert.equal(r.status, 'unwatched');
  assert.equal(r.stale.count, 1);
  assert.equal(r.stale.events[0].type, 'deleted');
});

test('the log is capped, oldest first out, and the summary keeps the newest', () => {
  const sb = sandbox();
  const st = newState('cap', sb.proj);
  const abs = path.join(sb.proj, 'f.txt');
  for (let i = 0; i < STALE_LOG_MAX + 20; i++) logStale(st, abs, { type: 'modified' }, 'warned');
  assert.equal(st.staleLog.length, STALE_LOG_MAX);
  const sum = staleSummary(st, { keep: 3 });
  assert.equal(sum['f.txt'].count, STALE_LOG_MAX);
  assert.equal(sum['f.txt'].events.length, 3);
  logStale(st, abs, null);
  assert.equal(st.staleLog.length, STALE_LOG_MAX, 'nothing logged without a change');
});

test('an older session file without a log still loads', () => {
  const sb = sandbox();
  const st = newState('old', sb.proj);
  delete st.staleLog;
  fs.mkdirSync(path.dirname(sessionPath('old')), { recursive: true });
  fs.writeFileSync(sessionPath('old'), JSON.stringify(st));
  assert.deepEqual(loadState('old', sb.proj).staleLog, []);
  assert.equal(fileRows(sb.proj).staleTotal, 0);
  saveState(loadState('old', sb.proj));
});

test('the log knows when it began, so no entries does not read as never', () => {
  const sb = sandbox();
  // An older session from before the log: no start until its first save.
  const st = newState('pre', sb.proj);
  delete st.staleLog;
  delete st.staleLogSince;
  st.createdAt = st.updatedAt = 1000;
  fs.mkdirSync(path.dirname(sessionPath('pre')), { recursive: true });
  fs.writeFileSync(sessionPath('pre'), JSON.stringify(st));
  assert.equal(loadState('pre', sb.proj).staleLogSince, null);
  assert.equal(fileRows(sb.proj).logSince, null);
  const before = Date.now();
  saveState(loadState('pre', sb.proj));
  const since = loadState('pre', sb.proj).staleLogSince;
  assert.ok(since >= before, 'starts when this version first saves it, never earlier');
  assert.equal(fileRows(sb.proj).logSince, since);
  // A new session starts its log when it is made; the earliest start wins.
  const s = session(undefined, sb);
  const p = sb.file('a.txt', lines(3));
  s.read(p);
  assert.ok(loadState(s.sid, sb.proj).staleLogSince >= since);
  assert.equal(fileRows(sb.proj).logSince, since);
  const html = storyHtml(sb.proj);
  assert.ok(html.includes('logSince'), 'the export carries it');
});

test('stale_status, the viewer data and the story export include the log', () => {
  const s = session();
  const p = s.file('lib.js', lines(6));
  s.read(p);
  s.file('lib.js', lines(6, (i) => (i === 6 ? 'six' : `line ${i}`)));
  s.bash();
  s.file('lib.js', lines(6, (i) => (i === 6 ? 'SIX' : `line ${i}`)));
  s.bash();
  assert.match(callTool('stale_status', {}, s.proj), /lib\.js .*went stale 2 times, last \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  const d = viewData(s.proj);
  assert.equal(d.files.staleTotal, 2);
  assert.equal(row(d.files.rows, 'lib.js').stale.events.length, 2);
  assert.match(storyHtml(s.proj), /"staleTotal":2/);
});
