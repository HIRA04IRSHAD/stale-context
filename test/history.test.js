import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sandbox } from './helpers.js';
import { emptyTree, loadPlans, addPlan, briefing, restorePlan } from '../src/plans.js';
import {
  catchUp, catchUpText, historyText, historyBriefing, restoreHistory, changedSinceStart,
  readProjectNotes, gitCommits, historyView, listProjectFiles,
} from '../src/history.js';
import { handleHook } from '../src/hook.js';
import { callTool } from '../src/mcp.js';
import { viewData, storyHtml } from '../src/view.js';

const at = (sec) => ({ GIT_AUTHOR_DATE: `${sec} +0000`, GIT_COMMITTER_DATE: `${sec} +0000` });

/** A repo with three commits made "in the past", plus README, TODO and an ignored file. */
function halfDone(proj) {
  const g = (args, env = {}) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: proj, stdio: 'pipe', env: { ...process.env, ...env },
  }).toString().trim();
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true }); fs.writeFileSync(path.join(proj, rel), text); };
  const t0 = Math.floor(Date.now() / 1000) - 5 * 86400;
  g(['init', '-q']);
  w('.gitignore', 'node_modules/\nsecret.env\n');
  w('README.md', '# Card shop\n\nA small web shop for hand-made cards.\n\n## Install\n\nnpm install\n\n## Next steps\n\n- [x] Product list\n- [ ] Add payments\n');
  w('src/app.js', 'v1\n');
  g(['add', '-A']); g(['commit', '-q', '-m', 'Project setup'], at(t0));
  w('TODO.md', '- [x] Login page\n- [ ] Cart\n* [ ] Search\n');
  w('src/login.js', 'login\n');
  g(['add', '-A']); g(['commit', '-q', '-m', 'Add login page'], at(t0 + 86400));
  w('src/app.js', 'v2\n');
  g(['add', '-A']); g(['commit', '-q', '-m', 'Start the cart'], at(t0 + 2 * 86400));
  w('node_modules/x/index.js', 'dep\n');
  w('secret.env', 'KEY=1\n');
  w('notes.txt', 'not committed yet\n');
  return g;
}

test('catch-up on a half-done repo: snapshot, checkpoint, commits and notes; git state untouched', () => {
  const { proj } = sandbox();
  const g = halfDone(proj);
  const head = g(['rev-parse', 'HEAD']);
  const status = g(['status', '--porcelain']);
  const data = emptyTree(proj);
  const res = catchUp(data, proj);
  assert.equal(res.fresh, true);
  const h = data.history;
  // Every file git sees (tracked + untracked, not ignored).
  assert.equal(h.baseline.files, 6);
  assert.ok(h.baseline.checkpoint.commit && h.baseline.checkpoint.ref === 'refs/stale-context/tracking-start');
  assert.equal(g(['rev-parse', 'HEAD']), head, 'HEAD did not move');
  assert.equal(g(['status', '--porcelain']), status, 'index and files untouched');
  assert.deepEqual(h.commits.map((c) => c.subject), ['Start the cart', 'Add login page', 'Project setup']);
  assert.ok(h.commits.every((c) => c.before));
  assert.equal(h.commits[0].files, 1);
  assert.equal(h.summary.title, 'Card shop');
  assert.equal(h.summary.goal, 'A small web shop for hand-made cards.');
  assert.deepEqual(h.summary.done, ['Product list', 'Login page']);
  assert.deepEqual(h.summary.next, ['Add payments', 'Cart', 'Search']);
  assert.deepEqual(h.summary.sources, ['README.md', 'TODO.md']);
  const text = catchUpText(res, proj);
  assert.match(text, /snapshot of 6 file/);
  assert.match(text, /Read 3 earlier commit/);
  assert.match(text, /stale-context handover/, 'suggests a HANDOVER.md when there is none');
});

test('catch-up again rereads the history but keeps where tracking started', () => {
  const { proj } = sandbox();
  const g = halfDone(proj);
  const data = emptyTree(proj);
  catchUp(data, proj);
  const first = data.history.baseline;
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'After tracking']);
  const res = catchUp(data, proj);
  assert.equal(res.fresh, false);
  assert.equal(data.history.baseline, first);
  assert.equal(data.history.commits[0].subject, 'After tracking');
  assert.equal(data.history.commits[0].before, false);
  assert.match(historyText(data, proj), /Commits made since tracking started: 1/);
});

test('older commits brought in by a merge after tracking started do not count as new work', () => {
  const { proj } = sandbox();
  const g = halfDone(proj);
  const main = g(['rev-parse', '--abbrev-ref', 'HEAD']);
  const t0 = Math.floor(Date.now() / 1000) - 5 * 86400;
  // A side branch with work made days ago, not merged yet when tracking starts.
  g(['checkout', '-q', '-b', 'side', 'HEAD~2']);
  fs.writeFileSync(path.join(proj, 'side.txt'), 'side\n');
  g(['add', 'side.txt']); g(['commit', '-q', '-m', 'Old side work'], at(t0 + 3600));
  g(['checkout', '-q', main]);
  const data = emptyTree(proj);
  catchUp(data, proj);
  // After tracking starts: the merge, then one real new commit.
  g(['merge', '-q', '--no-edit', 'side']);
  fs.writeFileSync(path.join(proj, 'new.txt'), 'new\n');
  g(['add', 'new.txt']); g(['commit', '-q', '-m', 'New after tracking']);
  catchUp(data, proj);
  const old = data.history.commits.find((c) => c.subject === 'Old side work');
  assert.equal(old.before, true);
  assert.equal(old.merged, true);
  const fresh = data.history.commits.find((c) => c.subject === 'New after tracking');
  assert.equal(fresh.before, false);
  const text = historyText(data, proj);
  assert.match(text, /Commits made since tracking started: 1\./);
  assert.match(text, /1 older commit\(s\) made before tracking came in later through a merge/);
  const v = historyView(data, proj);
  const firstAfter = v.commits.findIndex((c) => !c.before);
  assert.ok(v.commits.slice(0, firstAfter).some((c) => c.merged), 'merged-in work sits before the marker');
  assert.ok(v.commits.slice(firstAfter).every((c) => !c.before));
  // History saved by an older version (merged commit marked as new) reads right too.
  for (const c of data.history.commits) { if (c.merged) { c.before = false; delete c.merged; } }
  assert.match(historyText(data, proj), /Commits made since tracking started: 1\./);
});

test('HANDOVER.md wins for goal, decisions and progress; its auto block and placeholders are not read', () => {
  const { proj, file } = sandbox();
  file('README.md', '# Name\n\nREADME goal.\n');
  file('HANDOVER.md', [
    '# Handover', '', '## Goal', '', 'Handover goal.', '',
    '## Decisions', '', '- Use Postgres, not Mongo', '',
    '## Current status', '', '- Checkout half done', '',
    '## Next steps', '', '_Not written yet._', '',
    '<!-- stale-context:auto:start -->', '## Next', '- from the auto block', '<!-- stale-context:auto:end -->', '',
  ].join('\n'));
  const s = readProjectNotes(proj);
  assert.equal(s.goal, 'Handover goal.');
  assert.deepEqual(s.decisions, ['Use Postgres, not Mongo']);
  assert.deepEqual(s.inProgress, ['Checkout half done']);
  assert.deepEqual(s.next, []);
  assert.deepEqual(s.sources, ['HANDOVER.md', 'README.md']);
});

test('a folder that is not a git repo: walked without ignored folders, no checkpoint, changes since start found', () => {
  const { proj, file } = sandbox();
  file('a.txt', 'hello\n');
  file('b.txt', 'bbb\n');
  file('node_modules/dep/x.js', 'x');
  const data = emptyTree(proj);
  const res = catchUp(data, proj);
  assert.deepEqual(listProjectFiles(proj).files.sort(), ['.stale-context.json', 'a.txt', 'b.txt'].filter((f) => fs.existsSync(path.join(proj, f))).sort());
  assert.equal(data.history.baseline.checkpoint, null);
  assert.deepEqual(data.history.commits, []);
  assert.match(catchUpText(res, proj), /not a git repository/);
  // Same size, new content, same modified time: still found, by hash.
  const st = fs.statSync(path.join(proj, 'a.txt'));
  fs.writeFileSync(path.join(proj, 'a.txt'), 'HELLO\n');
  fs.utimesSync(path.join(proj, 'a.txt'), st.atime, new Date(st.mtimeMs + 2000));
  fs.rmSync(path.join(proj, 'b.txt'));
  file('c.txt', 'new');
  const since = changedSinceStart(proj, { maxAgeMs: 0 });
  assert.deepEqual(since.changed, ['a.txt']);
  assert.deepEqual(since.added, ['c.txt']);
  assert.deepEqual(since.removed, ['b.txt']);
  assert.throws(() => restoreHistory(data, 'start'), /no code checkpoint/);
});

test('going back to a commit or to where tracking started: preview first, then restore, undo works', () => {
  const { proj } = sandbox();
  const g = halfDone(proj);
  const data = emptyTree(proj);
  catchUp(data, proj);
  const head = g(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(proj, 'src/app.js'), 'v3 after tracking\n');
  const login = data.history.commits.find((c) => c.subject === 'Add login page').sha;

  const preview = restoreHistory(data, login.slice(0, 7));
  assert.match(preview, /commit [0-9a-f]{8} "Add login page"/);
  assert.match(preview, /change src\/app\.js/);
  assert.match(preview, /Nothing has changed yet/);
  assert.equal(fs.readFileSync(path.join(proj, 'src/app.js'), 'utf8'), 'v3 after tracking\n');

  restoreHistory(data, 'start', { confirm: true });
  assert.equal(fs.readFileSync(path.join(proj, 'src/app.js'), 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(proj, 'notes.txt'), 'utf8'), 'not committed yet\n', 'untracked file from the snapshot kept');
  assert.equal(fs.readFileSync(path.join(proj, 'secret.env'), 'utf8'), 'KEY=1\n', 'ignored file left alone');
  assert.equal(g(['rev-parse', 'HEAD']), head);
  assert.match(restorePlan(data, null, { undo: true, confirm: true }), /Restored the code as it was before the last restore/);
  assert.equal(fs.readFileSync(path.join(proj, 'src/app.js'), 'utf8'), 'v3 after tracking\n');

  assert.throws(() => restoreHistory(data, 'zzz'), /must be "start" or a commit/);
  assert.throws(() => restoreHistory(data, 'abcdef0'), /No commit in the history/);
});

test('session start catches up once by itself and tells the agent the history; catchUp: false turns it off', () => {
  const sb = sandbox();
  halfDone(sb.proj);
  const ev = () => handleHook({ hook_event_name: 'SessionStart', session_id: 'h1', cwd: sb.proj, source: 'startup' });
  const out = ev().hookSpecificOutput.additionalContext;
  assert.match(out, /\[project history\] This project was already under way/);
  assert.match(out, /Goal: A small web shop/);
  assert.match(out, /Next:\n {2}- Add payments/);
  assert.match(out, /"Start the cart"/);
  const at1 = loadPlans(sb.proj).history.baseline.at;
  ev();
  assert.equal(loadPlans(sb.proj).history.baseline.at, at1, 'no second snapshot');

  const off = sandbox({ catchUp: false });
  halfDone(off.proj);
  assert.equal(handleHook({ hook_event_name: 'SessionStart', session_id: 'h2', cwd: off.proj, source: 'startup' }), null);
  assert.equal(loadPlans(off.proj).history, undefined);
});

test('an empty new project gets a snapshot but no history briefing', () => {
  const { proj } = sandbox();
  const data = emptyTree(proj);
  catchUp(data, proj);
  assert.equal(historyBriefing(data), null);
  assert.equal(briefing(data), null);
  addPlan(data, { name: 'Plan A' });
  assert.ok(briefing(data));
});

test('plan_history tool catches up on first use, and the viewer and story carry the history', () => {
  const { proj } = sandbox();
  halfDone(proj);
  const out = callTool('plan_history', {}, proj);
  assert.match(out, /Tracking starts now/);
  assert.match(out, /Commits before tracking \(newest first\):\n {2}[0-9a-f]{8} \d{4}-\d\d-\d\d Start the cart/);
  assert.doesNotMatch(callTool('plan_history', {}, proj), /Tracking starts now/);
  assert.match(callTool('plan_history', { catch_up: true }, proj), /History read again/);

  const v = viewData(proj, { files: { rows: [] } });
  assert.equal(v.history.commits.length, 3);
  assert.equal(v.history.commits[0].subject, 'Project setup', 'oldest first for the bar');
  assert.equal(v.history.commits[0].sha.length, 8);
  assert.equal(v.history.summary.title, 'Card shop');
  assert.equal(v.history.since.count, 0);
  assert.ok(v.history.checkpoint.commit);
  assert.ok(storyHtml(proj).includes('Start the cart'));
  assert.equal(historyView(emptyTree(proj), proj), null);
});

test('git commits: none in a fresh repo, none outside a repo', () => {
  const { proj } = sandbox();
  assert.deepEqual(gitCommits(proj), []);
  execFileSync('git', ['init', '-q'], { cwd: proj });
  assert.deepEqual(gitCommits(proj), []);
});
