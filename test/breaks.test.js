// One test per problem found while trying to break the tool. Each test
// does what a real user did and checks the tool now copes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sandbox, lines, canSymlink, NO_SYMLINKS } from './helpers.js';
import { restoreCheckpoint } from '../src/checkpoint.js';
import { handleHook } from '../src/hook.js';
import { callTool } from '../src/mcp.js';
import { loadPlans, pathTo, treeText, emptyTree, addPlan, choosePlan } from '../src/plans.js';
import { sessionPath, latestSession, saveState, newState } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { readFileInfo, checkFile, recordRead } from '../src/tracker.js';

function hooks(proj, sid = 's1') {
  const ev = (e, extra = {}) => handleHook({ hook_event_name: e, session_id: sid, cwd: proj, ...extra });
  const read = (p, ti = {}) => ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: p, ...ti } });
  const bash = () => ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'x' } });
  const ctx = (out) => (out ? out.hookSpecificOutput.additionalContext || out.hookSpecificOutput.permissionDecisionReason : '');
  return { ev, read, bash, ctx };
}

function gitRepo(dir) {
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' }).toString();
  g('init', '-q');
  return g;
}

// 1. Same size edit with the old mtime put back (cp -p, touch -d, rsync -t).
test('an edit that keeps the size and restores the old mtime is still caught', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  const p = file('cfg.txt', 'port=8080\n');
  const old = fs.statSync(p);
  read(p);
  fs.writeFileSync(p, 'port=9090\n');
  fs.utimesSync(p, old.atime, old.mtime);
  assert.equal(fs.statSync(p).mtimeMs, old.mtimeMs);
  assert.match(ctx(bash()), /port=9090/);
});

// 1b. Edit in the same clock tick as the read (coarse file system clocks).
test('a same-size edit with an identical mtime and ctime right after a read is caught', () => {
  const { proj } = sandbox();
  const cfg = loadConfig(proj);
  const p = path.join(proj, 'a.txt');
  fs.writeFileSync(p, 'aaaa\n');
  const state = newState('x', proj);
  recordRead(state, p, {}, cfg);
  fs.writeFileSync(p, 'bbbb\n');
  // Pretend the file system could not tell the two writes apart.
  const st = fs.statSync(p);
  Object.assign(state.files[p], { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, seenAt: st.mtimeMs + 500 });
  const c = checkFile(state, p, cfg);
  assert.ok(c, 'change found');
  assert.equal(c.type, 'modified');
});

// 2. A file too big to read in one go (over 2 GB made Node throw).
test('a huge file is fingerprinted without reading it whole, and changes are reported', () => {
  const { proj } = sandbox({ maxFileBytes: 1000 });
  const { read, bash, ctx } = hooks(proj);
  const p = path.join(proj, 'big.log');
  fs.writeFileSync(p, 'x'.repeat(5000));
  read(p);
  const state = JSON.parse(fs.readFileSync(sessionPath('s1'), 'utf8'));
  assert.equal(state.files[p].kind, 'large', 'big file is tracked');
  fs.appendFileSync(p, 'more');
  assert.match(ctx(bash()), /big\.log changed .*too large to diff/);
  // The real case: a sparse file over Node's 2 GB read limit.
  const huge = path.join(proj, 'huge.bin');
  const fd = fs.openSync(huge, 'w');
  fs.ftruncateSync(fd, 3 * 1024 * 1024 * 1024);
  fs.closeSync(fd);
  const info = readFileInfo(huge, loadConfig(proj));
  assert.equal(info.kind, 'large');
  assert.ok(info.hash && !info.unreadable);
  fs.rmSync(huge);
});

// 3. A file that cannot be read for a moment is not reported as deleted.
test('a file that cannot be read right now is skipped, not called deleted', () => {
  const { proj, file } = sandbox();
  const cfg = loadConfig(proj);
  const p = file('locked.txt', 'one\n');
  const state = newState('x', proj);
  recordRead(state, p, {}, cfg);
  fs.writeFileSync(p, 'two\n');
  const orig = fs.readFileSync;
  fs.readFileSync = (f, ...a) => { if (f === p) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return orig(f, ...a); };
  try {
    assert.equal(checkFile(state, p, cfg), null);
  } finally {
    fs.readFileSync = orig;
  }
  assert.equal(checkFile(state, p, cfg).type, 'modified');
});

// 4. One 200 KB minified line changed: the note used to be either huge or empty.
test('very long lines are shortened in notes', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  const p = file('app.min.js', 'a'.repeat(200000) + '\n');
  read(p);
  file('app.min.js', 'b'.repeat(200000) + '\n');
  const note = ctx(bash());
  assert.match(note, /app\.min\.js changed/);
  assert.match(note, /more chars on this line/);
  assert.ok(note.length < 2000, `note is ${note.length} chars`);
});

// 5. A file emptied out showed a blank "here it is in full".
test('a file that becomes empty says so', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  const p = file('todo.md', 'a\nb\nc\n');
  read(p);
  file('todo.md', '');
  assert.match(ctx(bash()), /todo\.md is now empty \(it had 3 lines\)/);
});

// 6. Deleting a folder of thousands of read files: slow, and a giant note.
test('deleting a folder of many read files is quick and gives one short line', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  for (let i = 0; i < 400; i++) read(file(`gen/f${i}.txt`, `file ${i}\n`));
  for (let i = 0; i < 2000; i++) file(`other/o${i}.txt`, `other ${i} here\n`);
  fs.rmSync(path.join(proj, 'gen'), { recursive: true });
  const t = Date.now();
  const note = ctx(bash());
  const ms = Date.now() - t;
  assert.match(note, /400 files you read were deleted: gen\/f0\.txt, .*and 390 more\./);
  assert.ok(note.length < 1000, `note is ${note.length} chars`);
  assert.ok(ms < 3000, `took ${ms} ms`);
});

// 6b. The "Also changed" list had no limit.
test('the list of files left out of a note is capped', () => {
  const { proj, file } = sandbox({ maxNoteChars: 600 });
  const { read, bash, ctx } = hooks(proj);
  const ps = [];
  for (let i = 0; i < 60; i++) { ps.push(file(`m${i}.txt`, lines(30))); read(ps[i]); }
  ps.forEach((p, i) => file(`m${i}.txt`, lines(30, (n) => `changed ${n} ${i}`)));
  const note = ctx(bash());
  assert.match(note, /Also changed .*and \d+ more\./);
  assert.ok(note.length < 1500, `note is ${note.length} chars`);
});

// 7. A damaged session file was thrown away without a word.
test('a damaged session record is kept aside and the agent is told', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  read(file('a.txt', 'x\n'));
  fs.writeFileSync(sessionPath('s1'), '{"version":1,"files":');
  const note = ctx(bash());
  assert.match(note, /record of the files you read in this session was damaged/);
  const kept = fs.readdirSync(path.dirname(sessionPath('s1'))).filter((f) => f.includes('.broken-'));
  assert.equal(kept.length, 1);
  assert.equal(ctx(bash()), '', 'said only once');
});

// 8. Malformed hook input threw inside the hook.
test('odd hook input is ignored quietly', () => {
  const { proj } = sandbox();
  for (const input of [null, [], 'x', 42, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: 12345 } },
    { hook_event_name: 'PostToolUse', session_id: 7, cwd: proj, tool_name: 'Edit', tool_input: 'nope' }]) {
    assert.doesNotThrow(() => handleHook(input));
  }
});

// 9. A damaged plan tree was replaced by an empty one, losing all plans.
test('a damaged plan tree file is kept, not written over', () => {
  const { proj, home } = sandbox();
  callTool('plan_add', { name: 'A', choose: true }, proj);
  const dir = path.join(home, 'plans');
  const f = path.join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(f, '{"version":2,"nodes":[{"id":1,');
  const out = callTool('plan_tree', {}, proj);
  assert.match(out, /could not be read, so a new one was started\. The old file was kept/);
  const kept = fs.readdirSync(dir).filter((x) => x.includes('.broken-'));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), /"nodes":\[\{"id":1,/);
});

// 10. Leaving a plan marked it failed unless told otherwise.
test('leaving a plan without saying why marks it tried, not failed', () => {
  const { proj } = sandbox();
  callTool('plan_add', { name: 'A', choose: true }, proj);
  callTool('plan_add', { name: 'B', choose: true }, proj);
  assert.match(callTool('plan_tree', {}, proj), /◐ #1 A \[tried\]/);
});

// 11. Hooks used the project folder and tools a subfolder: two trees.
test('plans made from a subfolder of a repo are the same tree as from its top', () => {
  const { proj } = sandbox();
  gitRepo(proj);
  fs.mkdirSync(path.join(proj, 'web', 'src'), { recursive: true });
  callTool('plan_add', { name: 'From the top' }, proj);
  assert.match(callTool('plan_tree', {}, path.join(proj, 'web', 'src')), /From the top/);
  assert.equal(loadPlans(path.join(proj, 'web')).nodes.length, 1);
});

// 12. The status tools picked up another project's session.
test('status never shows another project\'s session', () => {
  const { base, proj } = sandbox();
  const other = path.join(base, 'other');
  fs.mkdirSync(other);
  const st = newState('elsewhere', other);
  st.files[path.join(other, 'secret.txt')] = { hash: 'x', size: 1, mtimeMs: 1, kind: 'text', lines: 1, ranges: 'all' };
  saveState(st);
  assert.equal(latestSession(proj), null);
  assert.doesNotMatch(callTool('stale_status', {}, proj), /secret\.txt/);
});

// 13. A hand-edited tree with a parent loop hung the briefing.
test('a loop in plan parents does not hang', () => {
  const { proj } = sandbox();
  const data = emptyTree(proj);
  addPlan(data, { name: 'A' });
  addPlan(data, { name: 'B', under: 'A' });
  data.nodes[0].parent = 2;
  assert.equal(pathTo(data, data.nodes[1]).length, 2);
  assert.match(treeText(data), /#1 A/);
  assert.match(treeText(data), /#2 B/);
  assert.doesNotThrow(() => choosePlan(data, 'B', {}, { checkpoints: false }));
});

// 14-17. Restoring a plan's code.
function restoreRepo() {
  const { proj } = sandbox();
  const g = gitRepo(proj);
  const w = (rel, text) => { const p = path.join(proj, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  w('.gitignore', 'secret.env\n');
  w('a.txt', 'A1\n');
  w('run.sh', '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(proj, 'run.sh'), 0o755);
  // The symlink is only needed by the symlink test; the other restore tests
  // run the same way without it where symlinks are not allowed.
  if (canSymlink) {
    g('config', 'core.symlinks', 'true'); // Git for Windows defaults to false
    fs.symlinkSync('a.txt', path.join(proj, 'link'));
  }
  g('add', '-A');
  g('commit', '-qm', 'init');
  callTool('plan_add', { name: 'alpha', choose: true }, proj);
  w('notes.md', 'alpha notes\n');
  callTool('plan_add', { name: 'beta', choose: true }, proj);
  return { proj, g, w };
}

test('restore never overwrites a file git ignores, and undo puts it back', () => {
  const { proj, w } = restoreRepo();
  w('.gitignore', 'secret.env\nnotes.md\n');
  w('notes.md', 'PRECIOUS user edits\n');
  const preview = callTool('plan_restore', { plan: 'alpha' }, proj);
  assert.match(preview, /would be moved to a backup folder, not overwritten: notes\.md/);
  const done = callTool('plan_restore', { plan: 'alpha', confirm: true }, proj);
  assert.match(done, /moved, not deleted, to .*stale-context-backup/);
  assert.equal(fs.readFileSync(path.join(proj, 'notes.md'), 'utf8'), 'alpha notes\n');
  const undo = callTool('plan_restore', { undo: true, confirm: true }, proj);
  assert.match(undo, /Put back from the backup folder: notes\.md/);
  assert.equal(fs.readFileSync(path.join(proj, 'notes.md'), 'utf8'), 'PRECIOUS user edits\n');
});

test('restore copes with a folder where a file used to be, and never stops half way', () => {
  const { proj, w } = restoreRepo();
  fs.rmSync(path.join(proj, 'a.txt'));
  w('a.txt/inner.txt', 'x\n');
  w('a.txt/secret.env', 'ignored but precious\n');
  const done = callTool('plan_restore', { plan: 'alpha', confirm: true }, proj);
  assert.match(done, /Restored plan #1/);
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'A1\n');
  const backup = done.match(/to (\S+stale-context-backup\S+):/)[1];
  assert.equal(fs.readFileSync(path.join(backup, 'a.txt', 'secret.env'), 'utf8'), 'ignored but precious\n');
  callTool('plan_restore', { undo: true, confirm: true }, proj);
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt', 'inner.txt'), 'utf8'), 'x\n');
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt', 'secret.env'), 'utf8'), 'ignored but precious\n');
});

test('restore brings back symlinks and executable bits', { skip: !canSymlink && NO_SYMLINKS }, () => {
  const { proj, w } = restoreRepo();
  fs.rmSync(path.join(proj, 'link'));
  w('link', 'now a plain file\n');
  fs.chmodSync(path.join(proj, 'run.sh'), 0o644);
  callTool('plan_restore', { plan: 'alpha', confirm: true }, proj);
  assert.ok(fs.lstatSync(path.join(proj, 'link')).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(proj, 'link')), 'a.txt');
  // Windows files have no executable bit to check.
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(proj, 'run.sh')).mode & 0o777, 0o755);
});

test('restore falls back to a plain file when symlinks cannot be made', () => {
  const { proj } = restoreRepo();
  // Build a checkpoint holding a symlink with git itself (so this runs even
  // where symlinks are not allowed), then make symlink creation fail the way
  // Windows does without Developer Mode.
  const run = (args, opts = {}) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: proj, stdio: 'pipe', ...opts }).toString().trim();
  const idx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-i-')), 'index');
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  const blob = run(['hash-object', '-w', '--stdin'], { input: 'a.txt' });
  run(['read-tree', 'HEAD'], { env });
  run(['update-index', '--add', '--cacheinfo', `120000,${blob},shortcut`], { env });
  const tree = run(['write-tree'], { env });
  const commit = run(['commit-tree', tree, '-p', 'HEAD', '-m', 'with a symlink']);
  const orig = fs.symlinkSync;
  fs.symlinkSync = () => { const e = new Error('EPERM: operation not permitted, symlink'); e.code = 'EPERM'; throw e; };
  let res;
  try {
    res = restoreCheckpoint(proj, commit, { dryRun: false });
  } finally {
    fs.symlinkSync = orig;
  }
  assert.deepEqual(res.plainLinks, ['shortcut']);
  assert.equal(fs.readFileSync(path.join(proj, 'shortcut'), 'utf8'), 'a.txt', 'link target written as a plain file');
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'A1\n', 'the rest of the restore still happened');
});

test('if a restore fails part way, undo still works', () => {
  const { proj, w } = restoreRepo();
  w('a.txt', 'beta version\n');
  w('b.txt', 'new in beta\n');
  const orig = fs.writeFileSync;
  let n = 0;
  fs.writeFileSync = (f, ...a) => { if (String(f).startsWith(proj) && !String(f).includes('.git') && ++n === 1) throw new Error('disk full'); return orig(f, ...a); };
  let msg;
  try {
    msg = callTool('plan_restore', { plan: 'alpha', confirm: true }, proj);
  } catch (err) {
    msg = err.message;
  } finally {
    fs.writeFileSync = orig;
  }
  assert.match(msg, /restore stopped after .* Your files from before are saved/);
  callTool('plan_restore', { undo: true, confirm: true }, proj);
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'beta version\n');
  assert.equal(fs.readFileSync(path.join(proj, 'b.txt'), 'utf8'), 'new in beta\n');
});

test('restore leaves submodules alone and says so', () => {
  const { proj, g } = restoreRepo();
  // A submodule entry (gitlink) added after alpha, then alpha's end point
  // recorded with it: point at any commit id.
  const head = g('rev-parse', 'HEAD').trim();
  g('update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`);
  g('commit', '-qm', 'add submodule');
  callTool('plan_choose', { plan: 'alpha' }, proj);
  g('rm', '-q', '--cached', 'vendor/lib');
  g('commit', '-qm', 'drop submodule');
  const out = callTool('plan_restore', { plan: 'alpha', point: 'start', confirm: true }, proj);
  assert.doesNotMatch(out, /stopped/);
  const out2 = callTool('plan_restore', { plan: 'beta', confirm: true }, proj);
  assert.doesNotMatch(out2, /stopped/);
});

test('restoring a checkpoint that was deleted from git says so plainly', () => {
  const { proj, g } = restoreRepo();
  g('update-ref', '-d', 'refs/stale-context/plan-1-end');
  const data = loadPlans(proj);
  data.nodes[0].checkpoints.end.commit = '0123456789abcdef0123456789abcdef01234567';
  fs.writeFileSync(path.join(process.env.STALE_CONTEXT_HOME, 'plans', fs.readdirSync(path.join(process.env.STALE_CONTEXT_HOME, 'plans'))[0]), JSON.stringify(data));
  assert.throws(() => callTool('plan_restore', { plan: 'alpha', confirm: true }, proj), /no longer in the repository/);
});

// 18. Line endings changed from CRLF to LF read as "(0 lines)".
test('a line-ending-only change is described as that', () => {
  const { proj, file } = sandbox();
  const { read, bash, ctx } = hooks(proj);
  const p = file('w.txt', 'a\r\nb\r\n');
  read(p);
  file('w.txt', 'a\nb\n');
  assert.match(ctx(bash()), /w\.txt only had its line endings changed/);
});
