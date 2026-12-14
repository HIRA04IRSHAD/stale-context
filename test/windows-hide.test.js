// Every program stale-context starts must start hidden. On Windows the plan viewer runs
// with no console of its own, so a git call without windowsHide opens a new console
// window each time the page refreshes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['src', 'bin'].flatMap((d) => fs.readdirSync(path.join(root, d))
  .filter((f) => f.endsWith('.js')).map((f) => path.join(root, d, f)));

test('every spawn and execFile call starts its program hidden', () => {
  let calls = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /\b(execFileSync|execFile|execSync|spawnSync|spawn|fork)\(/g;
    let m;
    while ((m = re.exec(text))) {
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      if (/import\s*\{[^}]*$/.test(before) || /function\s+$/.test(before)) continue;
      calls++;
      // Look at the call's own text, up to the closing bracket that matches it.
      let depth = 0, i = m.index + m[0].length - 1, end = i;
      for (; i < text.length; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
      }
      const call = text.slice(m.index, end + 1);
      assert.match(call, /windowsHide:\s*true/, `${path.relative(root, file)}: ${m[1]} without windowsHide: true`);
    }
  }
  assert.ok(calls >= 3, 'found the git and viewer calls');
});
