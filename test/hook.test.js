import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox, lines } from './helpers.js';
import { handleHook } from '../src/hook.js';
import { loadState } from '../src/store.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');

function session(config) {
  const sb = sandbox(config);
  const sid = 'sess-' + Math.random().toString(36).slice(2);
  const ev = (hook_event_name, extra = {}) => handleHook({ hook_event_name, session_id: sid, cwd: sb.proj, ...extra });
  const read = (p, ti = {}) => ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: p, ...ti } });
  return { ...sb, sid, ev, read };
}

const ctx = (out) => out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext;

test('Bash that changes a read file gets a note right after it runs', () => {
  const { file, ev, read } = session();
  const p = file('app.py', lines(20));
  assert.equal(read(p), null);
  file('app.py', lines(20, (i) => (i === 4 ? 'formatted line 4' : `line ${i}`)));
  const out = ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'black .' } });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(ctx(out), /\+formatted line 4/);
});

test('a change made between turns is reported on the next prompt', () => {
  const { file, ev, read } = session();
  const p = file('notes.md', lines(10));
  read(p);
  file('notes.md', lines(10, (i) => (i === 9 ? 'user typed this' : `line ${i}`)));
  const out = ev('UserPromptSubmit', { prompt: 'continue' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(ctx(out), /user typed this/);
});

test('edit guard blocks an edit to a stale file, and the retry goes through', () => {
  const { file, ev, read } = session();
  const p = file('a.js', lines(10));
  read(p);
  file('a.js', lines(10, (i) => (i === 2 ? 'someone else' : `line ${i}`)));
  const edit = { tool_name: 'Edit', tool_input: { file_path: p, old_string: 'line 3', new_string: 'LINE 3' } };
  const out = ev('PreToolUse', edit);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /\+someone else[\s\S]*was not applied/);
  assert.equal(ev('PreToolUse', edit), null, 'second try is allowed');
});

test('edit guard in warn mode lets the edit run and attaches the diff after', () => {
  const { file, ev, read } = session({ guardEdits: 'warn' });
  const p = file('a.js', lines(10));
  read(p);
  file('a.js', lines(10, (i) => (i === 2 ? 'someone else' : `line ${i}`)));
  const edit = { tool_name: 'Edit', tool_input: { file_path: p, old_string: 'line 3', new_string: 'LINE 3' } };
  assert.equal(ev('PreToolUse', edit), null);
  file('a.js', lines(10, (i) => (i === 2 ? 'someone else' : i === 3 ? 'LINE 3' : `line ${i}`)));
  const out = ev('PostToolUse', edit);
  assert.match(ctx(out), /\+someone else[\s\S]*ran on the current file/);
});

test('edit guard off does nothing', () => {
  const { file, ev, read } = session({ guardEdits: 'off' });
  const p = file('a.js', lines(10));
  read(p);
  file('a.js', 'other\n');
  assert.equal(ev('PreToolUse', { tool_name: 'Write', tool_input: { file_path: p, content: 'x' } }), null);
});

test('summary or /clear resets tracking, since the agent no longer holds the files', () => {
  const { file, ev, read, sid, proj } = session();
  const p = file('a.js', lines(10));
  read(p);
  ev('SessionStart', { source: 'compact' });
  const st = loadState(sid, proj);
  assert.deepEqual(st.files, {});
  assert.equal(st.stats.resets, 1);
  file('a.js', 'changed\n');
  assert.equal(ev('UserPromptSubmit', { prompt: 'x' }), null, 'nothing to report for a file no longer held');
});

test('repeat-read blocking is off by default', () => {
  const { file, ev, read } = session();
  const p = file('a.js', lines(10));
  read(p);
  assert.equal(ev('PreToolUse', { tool_name: 'Read', tool_input: { file_path: p } }), null);
});

test('repeat-read blocking, when on, stops one unneeded re-read and allows a repeat', () => {
  const { file, ev, read, sid, proj } = session({ blockRedundantReads: true });
  const p = file('a.js', lines(10));
  read(p);
  const r = { tool_name: 'Read', tool_input: { file_path: p } };
  const out = ev('PreToolUse', r);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /already read a\.js/);
  assert.equal(ev('PreToolUse', r), null, 'asking again goes through');
  file('a.js', 'changed\n');
  assert.equal(ev('PreToolUse', r), null, 'changed files are never blocked');
  assert.equal(loadState(sid, proj).stats.readsBlocked, 1);
});

test('partial read that skips a changed part still reports it', () => {
  const { file, ev, read } = session();
  const p = file('a.txt', lines(100));
  read(p, { offset: 1, limit: 30 });
  file('a.txt', lines(100, (i) => (i === 10 ? 'changed ten' : i === 80 ? 'changed eighty' : `line ${i}`)));
  const out = read(p, { offset: 70, limit: 20 });
  assert.match(ctx(out), /changed ten/);
});

test('hook CLI never fails the turn, even on bad input', () => {
  const sb = sandbox();
  const res = spawnSync(process.execPath, [BIN, 'hook'], { input: 'not json', env: { ...process.env, STALE_CONTEXT_HOME: sb.home } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout.toString(), '');
  assert.ok(fs.readFileSync(path.join(sb.home, 'errors.log'), 'utf8').includes('JSON'));
});

test('hook CLI prints valid JSON for Claude Code', () => {
  const sb = sandbox();
  const p = sb.file('a.js', lines(5));
  const run = (obj) => spawnSync(process.execPath, [BIN, 'hook'], {
    input: JSON.stringify({ session_id: 'cli', cwd: sb.proj, ...obj }),
    env: { ...process.env, STALE_CONTEXT_HOME: sb.home },
  });
  run({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: p } });
  sb.file('a.js', 'new\ncontent\n');
  const res = run({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.toString());
  assert.match(out.hookSpecificOutput.additionalContext, /a\.js changed/);
});
