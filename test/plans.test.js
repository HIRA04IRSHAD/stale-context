import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sandbox } from './helpers.js';
import {
  emptyTree, addPlan, choosePlan, updatePlan, treeText, showText, briefing, noteFile,
  promptNote, restorePlan, loadPlans, findPlan, REMINDER, editPlan,
} from '../src/plans.js';
import { handleHook } from '../src/hook.js';
import { callTool } from '../src/mcp.js';

const noGit = { checkpoints: false };

function tree() {
  const sb = sandbox();
  return { ...sb, data: emptyTree(sb.proj) };
}

test('plans form a tree, variations sit under their parent', () => {
  const { data } = tree();
  addPlan(data, { name: 'Redis cache', summary: 'cache API responses in Redis' });
  addPlan(data, { name: 'Redis with TTL', under: 'Redis cache', summary: '5 min expiry' });
  addPlan(data, { name: 'In-memory LRU', summary: 'no extra service' });
  const text = treeText(data);
  assert.match(text, /^○ #1 Redis cache \[proposed\]/m);
  assert.match(text, /^ {3}○ #2 Redis with TTL \[proposed\]: 5 min expiry/m);
  assert.match(text, /^○ #3 In-memory LRU/m);
  assert.throws(() => addPlan(data, { name: 'redis cache' }), /already exists/);
  assert.throws(() => addPlan(data, { name: 'x', under: 'nope' }), /No plan matches/);
});

test('finding plans by id, name and unique prefix', () => {
  const { data } = tree();
  addPlan(data, { name: 'Redis cache' });
  addPlan(data, { name: 'Postgres queue' });
  assert.equal(findPlan(data, '#2').name, 'Postgres queue');
  assert.equal(findPlan(data, 'redis').id, 1);
  assert.equal(findPlan(data, 'P').id, 2);
  assert.equal(findPlan(data, 'zzz'), null);
});

test('going back: the failed plan is recorded and the briefing keeps them apart', () => {
  const { data } = tree();
  addPlan(data, { name: 'Redis cache', details: 'use ioredis\nkey = route + user id' });
  addPlan(data, { name: 'In-memory LRU', details: 'lru-cache, max 500 entries' });
  choosePlan(data, 'Redis cache', {}, noGit);
  noteFile(data, 'src/cache.js');
  let b = choosePlan(data, 'In-memory LRU', { leaveAs: 'failed', reason: 'no Redis on the host' }, noGit);
  assert.match(b, /Current plan is now #2 "In-memory LRU"/);
  assert.match(b, /lru-cache, max 500 entries/);
  assert.match(b, /left #1 "Redis cache" as failed because: no Redis on the host/);
  assert.match(b, /Files changed while "Redis cache" was current; check they hold nothing from it: src\/cache\.js/);
  // Back again to Redis after the LRU fails too.
  b = choosePlan(data, 'Redis cache', { leaveAs: 'failed', reason: 'memory use too high' }, noGit);
  assert.match(b, /You used this plan before/);
  assert.match(b, /failed: no Redis on the host/);
  assert.match(b, /key = route \+ user id/);
  assert.equal(data.current, 1);
  assert.equal(findPlan(data, 2).status, 'failed');
});

test('a variation shows its path from the top, and borrowed ideas are named', () => {
  const { data } = tree();
  addPlan(data, { name: 'REST API' });
  addPlan(data, { name: 'GraphQL', summary: 'one endpoint' });
  addPlan(data, { name: 'REST v2', under: 'REST API', borrowedFrom: ['GraphQL'] });
  const b = choosePlan(data, 'REST v2', {}, noGit);
  assert.match(b, /Path from the top: #1 REST API > #3 REST v2/);
  assert.match(b, /Borrows from #2 GraphQL: one endpoint/);
  assert.match(treeText(data), /REST v2 \[chosen\] \(borrows from #2\) {2}<- current/);
});

test('update, show and the short briefing', () => {
  const { data } = tree();
  addPlan(data, { name: 'A', choose: true }, noGit);
  addPlan(data, { name: 'B' });
  updatePlan(data, 'B', { status: 'dropped', reason: 'too slow', note: 'benchmarked at 2s' });
  assert.throws(() => updatePlan(data, 'B', { status: 'chosen' }), /plan_choose/);
  assert.match(showText(data, 'B'), /benchmarked at 2s/);
  const br = briefing(data);
  assert.match(br, /Current plan: #1 A/);
  assert.match(br, /Set aside, do not repeat:\n {2}- #2 B \[dropped\] \(why: too slow\)/);
  assert.equal(briefing(emptyTree('/tmp')), null);
});

test('prompt hints: plan tree on "go back", reminder on approach talk, not too often', () => {
  const { data } = tree();
  assert.equal(promptNote(data, 'fix the typo in README', 5), null);
  assert.equal(promptNote(data, 'what if we tried another approach', 5), REMINDER);
  assert.equal(promptNote(data, 'or we could use a queue instead', 5), null, 'not again so soon');
  addPlan(data, { name: 'Queue' });
  assert.match(promptNote(data, "that didn't work, let's go back to the queue", 5), /Here is the plan tree/);
});

test('prompt hints show only when the plan tree changed since they were last shown', () => {
  const { data } = tree();
  addPlan(data, { name: 'Queue' });
  assert.match(promptNote(data, "it's not working", 5), /Here is the plan tree/);
  assert.equal(promptNote(data, 'still not working', 5), null, 'same tree: not shown again');
  assert.equal(promptNote(data, "didn't work either", 5), null);
  addPlan(data, { name: 'Cron job' });
  assert.match(promptNote(data, "that didn't work", 5), /Cron job/, 'the tree changed: shown again');
  // The approaches reminder: once, then not again until a plan changes,
  // however many messages pass.
  assert.equal(promptNote(data, 'what if we tried another approach', 1), REMINDER);
  for (let i = 0; i < 8; i++) assert.equal(promptNote(data, 'or we could try a different option', 1), null);
  updatePlan(data, 'Queue', { status: 'failed', reason: 'too slow' });
  assert.equal(promptNote(data, 'what about another approach', 1), REMINDER);
});

test('a plan\'s text can be corrected: name, summary, details and the reason it was left', () => {
  const { data } = tree();
  const { node } = addPlan(data, { name: 'Redis cahce', summary: 'old', details: 'line one' });
  const r = editPlan(data, node.id, { name: '  Redis cache ', summary: 'Cache reads in Redis', details: 'Replaced text' });
  assert.equal(node.name, 'Redis cache');
  assert.equal(node.summary, 'Cache reads in Redis');
  assert.equal(node.details, 'Replaced text', 'replaces, does not add');
  assert.deepEqual(r.changed, ['name (was "Redis cahce")', 'summary', 'details']);
  assert.equal(node.history.at(-1).event, 'edited');
  assert.deepEqual(editPlan(data, node.id, { summary: 'Cache reads in Redis' }).changed, [], 'no change, no event');
  assert.throws(() => editPlan(data, node.id, { name: '  ' }), /needs a short name/);
  addPlan(data, { name: 'LRU' });
  assert.throws(() => editPlan(data, node.id, { name: 'lru' }), /already exists/);
  assert.throws(() => editPlan(data, node.id, { reason: 'x' }), /set aside/);
  updatePlan(data, node.id, { status: 'failed', reason: 'wrong reason' });
  editPlan(data, 'Redis cache', { reason: 'The server has no Redis' });
  assert.equal(node.reason, 'The server has no Redis');
  assert.match(treeText(data), /The server has no Redis/);
});

function gitRepo(dir) {
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'app.js'), 'v1\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'secret.txt\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'first');
  return g;
}

test('code checkpoints: preview, restore, undo; HEAD and branch untouched', () => {
  const { proj, data } = tree();
  const g = gitRepo(proj);
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: proj }).toString().trim();
  const before = head();
  const f = (n) => path.join(proj, n);

  addPlan(data, { name: 'Plan A', choose: true });
  fs.writeFileSync(f('app.js'), 'plan A code\n');
  fs.writeFileSync(f('a-only.js'), 'helper for A\n');         // untracked file
  fs.writeFileSync(f('secret.txt'), 'ignored\n');             // ignored file

  addPlan(data, { name: 'Plan B' });
  choosePlan(data, 'Plan B', { reason: 'A was too slow' });  // saves A's end checkpoint
  fs.rmSync(f('a-only.js'));
  fs.writeFileSync(f('app.js'), 'plan B code\n');
  fs.writeFileSync(f('b-only.js'), 'helper for B\n');

  const preview = restorePlan(data, 'Plan A', {});
  assert.match(preview, /would touch 3 file\(s\)/);
  assert.match(preview, /add a-only\.js/);
  assert.match(preview, /remove b-only\.js/);
  assert.match(preview, /change app\.js/);
  assert.equal(fs.readFileSync(f('app.js'), 'utf8'), 'plan B code\n', 'preview changes nothing');
  assert.equal(data.lastSafety, null);

  const done = restorePlan(data, 'Plan A', { confirm: true });
  assert.match(done, /Restored plan #1 "Plan A" \(end checkpoint/);
  assert.equal(fs.readFileSync(f('app.js'), 'utf8'), 'plan A code\n');
  assert.ok(fs.existsSync(f('a-only.js')));
  assert.ok(!fs.existsSync(f('b-only.js')));
  assert.equal(fs.readFileSync(f('secret.txt'), 'utf8'), 'ignored\n', 'ignored files are left alone');
  assert.equal(head(), before, 'HEAD did not move');
  assert.equal(g('status', '--porcelain').toString().includes('a-only.js'), true);

  restorePlan(data, null, { undo: true, confirm: true });
  assert.equal(fs.readFileSync(f('app.js'), 'utf8'), 'plan B code\n');
  assert.ok(fs.existsSync(f('b-only.js')));
  assert.match(showText(data, 'Plan A'), /start saved copy [0-9a-f]{8} \(taken while on (master|main); not a commit on it\)/);
});

test('without git, plans still work and restore says why it cannot', () => {
  const { data } = tree();
  addPlan(data, { name: 'X', choose: true });
  addPlan(data, { name: 'Y' });
  choosePlan(data, 'Y', { reason: 'no' });
  assert.throws(() => restorePlan(data, 'X', {}), /not a git repository/);
});

test('hooks: tree comes back after a summary, files are logged, switch talk shows the tree', () => {
  const { proj, file } = sandbox();
  const sid = 'p1';
  const ev = (e, extra = {}) => handleHook({ hook_event_name: e, session_id: sid, cwd: proj, ...extra });
  callTool('plan_add', { name: 'Websockets', summary: 'push updates', choose: true }, proj);
  callTool('plan_add', { name: 'Polling', summary: 'every 5s' }, proj);
  const p = file('server.js', 'x\n');
  ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: p } });
  file('server.js', 'y\n');
  ev('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: p } });
  assert.deepEqual(loadPlans(proj).nodes[0].files, ['server.js']);

  const start = ev('SessionStart', { source: 'compact' });
  assert.match(start.hookSpecificOutput.additionalContext, /Current plan: #1 Websockets \(push updates\)/);

  const out = ev('UserPromptSubmit', { prompt: 'websockets are not working, go back to polling' });
  assert.match(out.hookSpecificOutput.additionalContext, /Here is the plan tree/);

  const sw = callTool('plan_choose', { plan: 'Polling', leave_as: 'failed', reason: 'proxy drops websockets' }, proj);
  assert.match(sw, /Files changed while "Websockets" was current; check they hold nothing from it: server\.js/);
  assert.match(callTool('plan_tree', {}, proj), /✗ #1 Websockets \[failed\]: push updates \(why: proxy drops websockets\)/);
});

test('plan tree can be turned off', () => {
  const { proj } = sandbox({ planTree: false });
  callTool('plan_add', { name: 'A', choose: true }, proj);
  const out = handleHook({ hook_event_name: 'SessionStart', session_id: 'off', cwd: proj, source: 'compact' });
  assert.equal(out, null);
});
