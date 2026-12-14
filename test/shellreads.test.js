import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { sandbox, lines } from './helpers.js';
import { shellReads, splitCommand, cleanUrl } from '../src/shellreads.js';
import { handleHook } from '../src/hook.js';
import { loadState } from '../src/store.js';
import { callTool } from '../src/mcp.js';
import { fileRows } from '../src/view.js';

const R = '/p';
const reads = (cmd, opts = {}) => shellReads(cmd, { cwd: R, ...opts }).map((r) => {
  const o = { path: path.relative(R, r.path).split(path.sep).join('/'), how: r.how }; // "/" on Windows too
  for (const k of ['limit', 'tail', 'offset']) if (r[k] != null) o[k] = r[k];
  return o;
});

test('shell commands that print files to the agent count as reads', () => {
  assert.deepEqual(reads('cat src/a.js'), [{ path: 'src/a.js', how: 'shell' }]);
  assert.deepEqual(reads('cat a.js b.js'), [{ path: 'a.js', how: 'shell' }, { path: 'b.js', how: 'shell' }]);
  assert.deepEqual(reads('head -n 20 a.js'), [{ path: 'a.js', how: 'shell', limit: 20 }]);
  assert.deepEqual(reads('head -5 a.js'), [{ path: 'a.js', how: 'shell', limit: 5 }]);
  assert.deepEqual(reads('head a.js'), [{ path: 'a.js', how: 'shell', limit: 10 }]);
  assert.deepEqual(reads('tail -n 30 log.txt'), [{ path: 'log.txt', how: 'shell', tail: 30 }]);
  assert.deepEqual(reads('tail -n +5 a.js'), [{ path: 'a.js', how: 'shell', offset: 5 }]);
  assert.deepEqual(reads('grep -n "TODO" src/a.js'), [{ path: 'src/a.js', how: 'search' }]);
  assert.deepEqual(reads('grep -e foo -e bar a.js b.js'), [{ path: 'a.js', how: 'search' }, { path: 'b.js', how: 'search' }]);
  assert.deepEqual(reads('rg -n --type js useState src/app.js'), [{ path: 'src/app.js', how: 'search' }]);
  assert.deepEqual(reads("cat 'my file.txt'"), [{ path: 'my file.txt', how: 'shell' }]);
  assert.deepEqual(reads('cat my\\ file.txt'), [{ path: 'my file.txt', how: 'shell' }]);
  assert.deepEqual(reads('cd src && cat a.js'), [{ path: 'src/a.js', how: 'shell' }]);
  assert.deepEqual(reads('cat a.js 2>/dev/null'), [{ path: 'a.js', how: 'shell' }]);
  assert.deepEqual(reads('cat a.js 2>&1'), [{ path: 'a.js', how: 'shell' }]);
  assert.deepEqual(reads('cat < a.js'), [{ path: 'a.js', how: 'shell' }]);
  assert.deepEqual(reads('LANG=C sudo cat a.js'), [{ path: 'a.js', how: 'shell' }]);
  assert.deepEqual(reads('npm test; cat out.txt'), [{ path: 'out.txt', how: 'shell' }]);
});

test('commands whose output never reached the agent, or are unclear, are not counted', () => {
  assert.deepEqual(reads('cat a.js > b.js'), []);
  assert.deepEqual(reads('cat a.js >> b.js'), []);
  assert.deepEqual(reads('cat a.js &> /dev/null'), []);
  assert.deepEqual(reads('cat a.js | grep foo'), [], 'only part of it was shown');
  assert.deepEqual(reads('cat $FILE'), []);
  assert.deepEqual(reads('cat src/*.js'), []);
  assert.deepEqual(reads('cat "$(ls | head -1)"'), []);
  assert.deepEqual(reads('cat ~/.bashrc'), []);
  assert.deepEqual(reads('cd $HOME && cat a.js'), []);
  assert.deepEqual(reads('tail -f log.txt'), []);
  assert.deepEqual(reads('head -c 100 a.bin'), []);
  assert.deepEqual(reads('rm a.js'), []);
  assert.deepEqual(reads('echo "cat a.js"'), []);
  assert.deepEqual(reads('grep foo'), [], 'reading stdin');
  assert.deepEqual(reads("cat 'unclosed"), []);
  assert.equal(splitCommand(null), null);
});

test('PowerShell reads: Get-Content, its aliases and Select-String, with Windows paths', () => {
  const ps = (cmd) => reads(cmd, { ps: true });
  assert.deepEqual(ps('Get-Content src\\app.js').map((r) => r.how), ['shell']);
  assert.deepEqual(ps('Get-Content -Path a.js -TotalCount 15'), [{ path: 'a.js', how: 'shell', limit: 15 }]);
  assert.deepEqual(ps('gc a.js -Tail 8'), [{ path: 'a.js', how: 'shell', tail: 8 }]);
  assert.deepEqual(ps('type a.js'), [{ path: 'a.js', how: 'shell' }]);
  assert.deepEqual(ps('Select-String -Pattern "TODO" -Path a.js'), [{ path: 'a.js', how: 'search' }]);
  assert.deepEqual(ps('Get-Content a.js | Select-Object -First 5'), []);
  assert.deepEqual(ps('Get-Content a.js > $null'), []);
  assert.deepEqual(ps('Get-Content $env:FILE'), []);
});

function session() {
  const sb = sandbox();
  const sid = 'sh-' + Math.random().toString(36).slice(2);
  const ev = (hook_event_name, extra = {}) => handleHook({ hook_event_name, session_id: sid, cwd: sb.proj, ...extra });
  const bash = (command, tool = 'Bash') => ev('PostToolUse', { tool_name: tool, tool_input: { command } });
  return { ...sb, sid, ev, bash, state: () => loadState(sid, sb.proj) };
}

test('a file read with cat is watched: a later change is reported like any read', () => {
  const s = session();
  const p = s.file('src/app.js', lines(12));
  assert.equal(s.bash('cat src/app.js'), null);
  const rec = s.state().files[p];
  assert.equal(rec.ranges, 'all');
  assert.equal(rec.via, 'shell');
  s.file('src/app.js', lines(12, (i) => (i === 4 ? 'changed four' : `line ${i}`)));
  const out = s.bash('npm run build');
  assert.match(out.hookSpecificOutput.additionalContext, /src\/app\.js/);
  assert.match(out.hookSpecificOutput.additionalContext, /changed four/);
  const row = fileRows(s.proj).rows.find((r) => r.path === 'src/app.js');
  assert.match(row.seen, /by a shell command/);
  assert.equal(row.stale.count, 1);
});

test('head, tail and grep record what they showed; files outside the project are left alone', () => {
  const s = session();
  const a = s.file('a.txt', lines(100));
  const b = s.file('b.txt', lines(50));
  const c = s.file('c.txt', lines(5));
  s.bash('head -n 10 a.txt && tail -n 5 b.txt && grep -n line c.txt');
  const st = s.state();
  assert.deepEqual(st.files[a].ranges, [[1, 10]]);
  assert.deepEqual(st.files[b].ranges, [[46, 50]]);
  assert.equal(st.files[c].via, 'search');
  s.bash(`cat ${path.join(s.home, 'x.txt')}`);
  assert.equal(Object.keys(s.state().files).length, 3);
  // A change outside the lines head showed is not reported.
  s.file('a.txt', lines(100, (i) => (i === 90 ? 'ninety' : `line ${i}`)));
  const out = s.bash('true');
  assert.ok(!out || !/ninety/.test(out.hookSpecificOutput.additionalContext));
});

test('the Grep tool on one file and the PowerShell tool are watched too; the setting turns it off', () => {
  const s = session();
  const p = s.file('g.js', lines(6));
  s.ev('PostToolUse', { tool_name: 'Grep', tool_input: { pattern: 'line', path: p, output_mode: 'content' } });
  assert.equal(s.state().files[p].via, 'search');
  const q = s.file('w.js', lines(6));
  s.bash('Get-Content w.js', 'PowerShell');
  assert.equal(s.state().files[q].via, 'shell');
  const off = session();
  off.file('.stale-context.json', JSON.stringify({ watchShellReads: false }));
  const r = off.file('x.js', lines(3));
  off.bash('cat x.js');
  assert.equal(off.state().files[r], undefined);
});

test('web pages read with WebFetch are listed, without their query, and never watched', () => {
  const s = session();
  const fetch = (url) => s.ev('PostToolUse', { tool_name: 'WebFetch', tool_input: { url, prompt: 'x' } });
  fetch('https://docs.example.com/api/v2?token=secret#part');
  fetch('https://docs.example.com/api/v2?other=1');
  fetch('file:///etc/passwd');
  fetch('not a url');
  const web = s.state().web;
  assert.equal(web.length, 1);
  assert.equal(web[0].url, 'https://docs.example.com/api/v2');
  assert.equal(web[0].count, 2);
  assert.equal(fileRows(s.proj).web[0].url, 'https://docs.example.com/api/v2');
  const p = s.file('a.js', lines(2));
  s.ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: p } });
  assert.match(callTool('stale_status', {}, s.proj), /Read from the web[\s\S]*docs\.example\.com\/api\/v2/);
  assert.equal(cleanUrl('javascript:alert(1)'), null);
});
