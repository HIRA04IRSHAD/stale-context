import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { sandbox } from './helpers.js';
import { handleHook } from '../src/hook.js';
import { runningViewer, stablePort, viewerFile, ensureViewer, autoViewOn } from '../src/autoview.js';
import { loadConfig } from '../src/config.js';

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    }).on('error', reject);
  });
}

function stop(v) {
  try { process.kill(v.pid, 'SIGTERM'); } catch { /* gone */ }
}

test('the viewer starts by itself at session start, once per project, and tells the user where', async () => {
  const sb = sandbox();
  process.env.STALE_CONTEXT_AUTOVIEW = '1';
  let v;
  try {
    const ev = (source) => handleHook({ hook_event_name: 'SessionStart', session_id: 's-' + source, cwd: sb.proj, source });
    const out = ev('startup');
    v = runningViewer(sb.proj);
    assert.ok(v, 'a viewer is running');
    assert.equal(v.port, stablePort(sb.proj), 'the same port for this project each time');
    assert.match(out.systemMessage, new RegExp(`stale-context viewer: http://127\\.0\\.0\\.1:${v.port}/`));
    assert.match(out.hookSpecificOutput.additionalContext, /plan viewer for this project is open/);
    const page = await get(v.url + 'data.json');
    assert.equal(page.status, 200);
    // A second session reuses it.
    const again = ev('resume');
    assert.equal(runningViewer(sb.proj).pid, v.pid);
    assert.match(again.systemMessage, new RegExp(String(v.port)));
    // After /clear nothing new is said.
    const cleared = ev('clear');
    assert.ok(!cleared || !cleared.systemMessage);
  } finally {
    process.env.STALE_CONTEXT_AUTOVIEW = '0';
    if (v) stop(v);
  }
  // Once it stops, its record goes and the next check finds nothing.
  for (let i = 0; i < 40 && fs.existsSync(viewerFile(sb.proj)); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(runningViewer(sb.proj), null);
});

test('auto-start can be turned off, and a record left by a stopped viewer is cleared', () => {
  const sb = sandbox({ viewer: 'off' });
  process.env.STALE_CONTEXT_AUTOVIEW = '1';
  try {
    assert.equal(autoViewOn(loadConfig(sb.proj)), false);
    const out = handleHook({ hook_event_name: 'SessionStart', session_id: 'off', cwd: sb.proj, source: 'startup' });
    assert.ok(!out || !out.systemMessage);
    assert.equal(runningViewer(sb.proj), null);
  } finally {
    process.env.STALE_CONTEXT_AUTOVIEW = '0';
  }
  fs.mkdirSync(sb.home + '/viewers', { recursive: true });
  fs.writeFileSync(viewerFile(sb.proj), JSON.stringify({ pid: 2 ** 22 + 12345, port: 41234 }));
  assert.equal(runningViewer(sb.proj), null);
  assert.equal(fs.existsSync(viewerFile(sb.proj)), false);
  assert.equal(autoViewOn({ viewer: 'auto' }), false, 'STALE_CONTEXT_AUTOVIEW=0 wins');
  assert.equal(typeof ensureViewer, 'function');
});
