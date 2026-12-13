import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLines, diffLines, hasChanges, buildHunks, formatHunks, mapRange, stats } from '../src/diff.js';

function apply(ops, a, b) {
  // Rebuild the new file from ops to prove the script is valid.
  const out = [];
  for (const o of ops) {
    if (o.t === '=') { assert.equal(a[o.a], b[o.b]); out.push(a[o.a]); }
    if (o.t === '+') out.push(b[o.b]);
  }
  return out;
}

test('splitLines handles trailing newline and CRLF', () => {
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\r\nb'), ['a', 'b']);
});

test('identical input has no changes', () => {
  const a = ['x', 'y', 'z'];
  assert.equal(hasChanges(diffLines(a, [...a])), false);
});

test('insert, delete and replace produce a valid, minimal script', () => {
  const a = ['a', 'b', 'c', 'd', 'e'];
  const b = ['a', 'B', 'c', 'e', 'f'];
  const ops = diffLines(a, b);
  assert.deepEqual(apply(ops, a, b), b);
  assert.deepEqual(stats(ops), { add: 2, del: 2 });
});

test('random edits always rebuild the new file', () => {
  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 200; round++) {
    const a = Array.from({ length: rnd(30) }, () => String.fromCharCode(97 + rnd(5)));
    const b = a.slice();
    for (let k = rnd(8); k > 0; k--) {
      const op = rnd(3);
      const i = rnd(b.length + 1);
      if (op === 0) b.splice(i, 0, String.fromCharCode(97 + rnd(5)));
      else if (op === 1 && b.length) b.splice(Math.min(i, b.length - 1), 1);
      else if (b.length) b[Math.min(i, b.length - 1)] = 'Z';
    }
    const ops = diffLines(a, b);
    assert.deepEqual(apply(ops, a, b), b);
    assert.equal(ops.filter((o) => o.t !== '+').length, a.length);
  }
});

test('a very different file falls back to replace-all and stays valid', () => {
  const a = Array.from({ length: 300 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 300 }, (_, i) => `b${i}`);
  const ops = diffLines(a, b, { maxD: 10 });
  assert.deepEqual(apply(ops, a, b), b);
});

test('hunks carry correct line numbers and context', () => {
  const a = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
  const b = ['1', '2', '3', '4', 'five', '6', '7', '8', '9', '10'];
  const ops = diffLines(a, b);
  const text = formatHunks(buildHunks(ops, a, b, 2));
  assert.deepEqual(text, ['@@ -3,5 +3,5 @@', ' 3', ' 4', '-5', '+five', ' 6', ' 7']);
});

test('far apart changes make separate hunks', () => {
  const a = Array.from({ length: 40 }, (_, i) => String(i + 1));
  const b = a.slice();
  b[2] = 'x';
  b[35] = 'y';
  const hunks = buildHunks(diffLines(a, b), a, b, 2);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[1].bStart, 34);
});

test('mapRange follows lines that moved', () => {
  const a = ['a', 'b', 'c', 'd'];
  const b = ['new', 'new2', 'a', 'b', 'c', 'd'];
  const ops = diffLines(a, b);
  assert.deepEqual(mapRange(ops, 2, 3), [4, 5]);
  const gone = diffLines(['a', 'b'], ['x']);
  assert.equal(mapRange(gone, 1, 2), null);
});
