import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, lines } from './helpers.js';
import { loadConfig, DEFAULTS } from '../src/config.js';
import { newState } from '../src/store.js';
import {
  recordRead, recordWrite, checkAndReport, checkFile, fullDiff, statsReport, statusReport,
} from '../src/tracker.js';

function setup(config) {
  const sb = sandbox(config);
  const cfg = loadConfig(sb.proj);
  const state = newState('t', sb.proj);
  return { ...sb, cfg, state };
}

test('reports a modified file with a diff, then treats it as current', () => {
  const { file, cfg, state } = setup();
  const p = file('a.js', lines(30));
  recordRead(state, p, {}, cfg);
  file('a.js', lines(30, (i) => (i === 15 ? 'changed fifteen' : `line ${i}`)));
  const note = checkAndReport(state, cfg);
  assert.match(note, /a\.js changed \(\+1 -1 lines\)/);
  assert.match(note, /-line 15\n\+changed fifteen/);
  assert.match(note, /@@ -13,5 \+13,5 @@/);
  assert.equal(checkAndReport(state, cfg), null, 'the same change is not reported twice');
});

test('the agent\'s own edits are not reported back to it', () => {
  const { file, cfg, state } = setup();
  const p = file('a.js', lines(10));
  recordRead(state, p, {}, cfg);
  file('a.js', lines(10, (i) => (i === 3 ? 'edited' : `line ${i}`)));
  recordWrite(state, p, {}, cfg);
  assert.equal(checkAndReport(state, cfg), null);
});

test('touching a file without changing it reports nothing', () => {
  const { file, cfg, state } = setup();
  const p = file('a.js', lines(5));
  recordRead(state, p, {}, cfg);
  file('a.js', lines(5));
  assert.equal(checkAndReport(state, cfg), null);
});

test('spacing-only change gets a one-line note', () => {
  const { file, cfg, state } = setup();
  const p = file('a.js', 'function f(a,b){\n  return a+b\n}\n');
  recordRead(state, p, {}, cfg);
  file('a.js', 'function f(a,b){\n\n    return a+b\n}\r\n');
  const note = checkAndReport(state, cfg);
  assert.match(note, /reformatted: only spacing or line breaks changed/);
  assert.doesNotMatch(note, /@@/);
  assert.equal(statsReport(state).whitespaceOnly, 1);
});

test('partial read: change outside what was read gets a short note', () => {
  const { file, cfg, state } = setup();
  const p = file('big.txt', lines(200));
  recordRead(state, p, { offset: 1, limit: 50 }, cfg);
  file('big.txt', lines(200, (i) => (i === 150 ? 'far away edit' : `line ${i}`)));
  const note = checkAndReport(state, cfg);
  assert.match(note, /changed only outside what you read \(you read lines 1-50; changes at old line 150/);
  assert.doesNotMatch(note, /far away edit/);
});

test('partial read: change inside what was read shows the diff', () => {
  const { file, cfg, state } = setup();
  const p = file('big.txt', lines(200));
  recordRead(state, p, { offset: 100, limit: 20 }, cfg);
  file('big.txt', lines(200, (i) => (i === 110 ? 'inside edit' : `line ${i}`)));
  const note = checkAndReport(state, cfg);
  assert.match(note, /\+inside edit/);
});

test('read ranges add up and shift when lines are inserted above them', () => {
  const { file, cfg, state } = setup();
  const p = file('big.txt', lines(100));
  recordRead(state, p, { offset: 50, limit: 10 }, cfg);
  file('big.txt', 'new top\n' + lines(100));
  checkAndReport(state, cfg);
  assert.deepEqual(state.files[p].ranges, [[51, 60]]);
  recordRead(state, p, { offset: 1, limit: 60 }, cfg);
  assert.deepEqual(state.files[p].ranges, [[1, 60]]);
  recordRead(state, p, {}, cfg);
  assert.equal(state.files[p].ranges, 'all');
});

test('deleted, renamed and moved files', () => {
  const { file, proj, cfg, state } = setup();
  const a = file('a.js', 'alpha content\n');
  const b = file('b.js', 'beta content\n');
  const c = file('c.js', 'gamma content\n');
  for (const p of [a, b, c]) recordRead(state, p, {}, cfg);
  fs.rmSync(a);
  fs.renameSync(b, path.join(proj, 'b2.js'));
  fs.mkdirSync(path.join(proj, 'src'));
  fs.renameSync(c, path.join(proj, 'src', 'c.js'));
  const note = checkAndReport(state, cfg);
  assert.match(note, /- a\.js was deleted\./);
  assert.match(note, /- b\.js was moved to b2\.js/);
  assert.match(note, /- c\.js was moved to src\/c\.js/, 'paths in notes use "/" on every OS');
  assert.ok(state.files[path.join(proj, 'src', 'c.js')], 'tracking follows the move');
});

test('binary and very large files are tracked by hash only', () => {
  const { file, cfg, state } = setup({ maxFileBytes: 1000 });
  const bin = file('img.bin', Buffer.from([1, 0, 2, 3]));
  const big = file('big.log', 'x'.repeat(2000));
  recordRead(state, bin, {}, cfg);
  recordRead(state, big, {}, cfg);
  file('img.bin', Buffer.from([1, 0, 2, 3, 4]));
  file('big.log', 'y'.repeat(2500));
  const note = checkAndReport(state, cfg);
  assert.match(note, /img\.bin \(binary\) changed: 4 bytes -> 5 bytes/);
  assert.match(note, /big\.log changed \(2\.4 KB, too large to diff\)/);
});

test('long diffs are cut short with a pointer, and stale_diff gives the full one', () => {
  const { file, cfg, state } = setup({ maxLinesPerFile: 10 });
  const p = file('a.txt', lines(300));
  recordRead(state, p, {}, cfg);
  file('a.txt', lines(300, (i) => (i % 10 === 0 ? `edit ${i}` : `line ${i}`)));
  const note = checkAndReport(state, cfg);
  assert.match(note, /more diff lines not shown\. Call the stale_diff tool with path "a\.txt"/);
  const full = fullDiff(state, p, cfg).text;
  assert.match(full, /Last change to a\.txt/);
  assert.match(full, /\+edit 300/);
});

test('a small file is sent in full when that is shorter than the diff', () => {
  const { file, cfg, state } = setup();
  const p = file('tiny.js', 'a\nb\nc\n');
  recordRead(state, p, {}, cfg);
  file('tiny.js', 'a\nB\nc\n');
  const note = checkAndReport(state, cfg);
  assert.match(note, /here it is in full, with line numbers/);
  assert.match(note, / {3}2 {2}B/);
});

test('the whole note stays under the size cap', () => {
  const { file, cfg, state } = setup({ maxNoteChars: 1500 });
  const ps = [];
  for (let i = 0; i < 12; i++) ps.push(file(`f${i}.txt`, lines(80)));
  for (const p of ps) recordRead(state, p, {}, cfg);
  for (let i = 0; i < 12; i++) file(`f${i}.txt`, lines(80, (n) => (n % 7 === 0 ? `changed ${n}` : `line ${n}`)));
  const note = checkAndReport(state, cfg);
  assert.ok(note.length <= 1500 + 300, `note was ${note.length} chars`);
  assert.match(note, /Also changed \(left out to keep this short\)/);
});

test('git branch switch is noticed', () => {
  const { file, proj, cfg, state } = setup();
  fs.mkdirSync(path.join(proj, '.git'));
  fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const p = file('a.js', lines(5));
  recordRead(state, p, {}, cfg);
  assert.equal(checkAndReport(state, cfg), null);
  fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/feature\n');
  file('a.js', lines(5, (i) => (i === 2 ? 'feature version' : `line ${i}`)));
  const note = checkAndReport(state, cfg);
  assert.match(note, /Git branch changed: main -> feature\. 1 file\(s\) you read differ/);
  assert.equal(statsReport(state).branchSwitches, 1);
});

test('status and stats', () => {
  const { file, cfg, state } = setup();
  const a = file('a.txt', lines(400));
  const b = file('b.txt', lines(5));
  recordRead(state, a, {}, cfg);
  recordRead(state, b, {}, cfg);
  file('a.txt', lines(400, (i) => (i === 7 ? 'x' : `line ${i}`)));
  const rows = statusReport(state, cfg);
  assert.deepEqual(rows.map((r) => [r.path, r.status]), [['a.txt', 'stale'], ['b.txt', 'current']]);
  checkAndReport(state, cfg);
  const s = statsReport(state);
  assert.equal(s.filesReported, 1);
  assert.ok(s.estimatedTokensSaved > 500, `saved ${s.estimatedTokensSaved}`);
});

test('defaults are sane and project config overrides them', () => {
  const { proj } = sandbox({ guardEdits: 'warn' });
  const cfg = loadConfig(proj);
  assert.equal(cfg.guardEdits, 'warn');
  assert.equal(cfg.blockRedundantReads, DEFAULTS.blockRedundantReads);
  assert.equal(DEFAULTS.blockRedundantReads, false);
});

test('checkFile does not change what is stored', () => {
  const { file, cfg, state } = setup();
  const p = file('a.txt', lines(5));
  recordRead(state, p, {}, cfg);
  file('a.txt', 'different\n');
  assert.ok(checkFile(state, p, cfg));
  assert.ok(checkFile(state, p, cfg), 'still stale until reported');
});
