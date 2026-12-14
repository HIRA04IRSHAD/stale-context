// The viewer runs only when the user asks for it, and the page never checks
// for changes by itself: nothing starts programs in the background on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox } from './helpers.js';
import { handleHook } from '../src/hook.js';
import { runningViewer, stablePort, viewerFile, ensureViewer } from '../src/autoview.js';
import { pageHtml } from '../src/view.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(root, 'bin', 'stale-context.js');

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    }).on('error', reject);
  });
}

test('sessions and messages never start the viewer, even with the old "viewer": "auto" setting', () => {
  const sb = sandbox({ viewer: 'auto', planTree: true });
  process.env.STALE_CONTEXT_AUTOVIEW = '1'; // the old switch does nothing now
  try {
    for (const source of ['startup', 'resume', 'clear']) {
      const out = handleHook({ hook_event_name: 'SessionStart', session_id: 's-' + source, cwd: sb.proj, source });
      assert.ok(!out || !out.systemMessage, 'no viewer link is announced');
      assert.doesNotMatch(JSON.stringify(out || {}), /127\.0\.0\.1/);
    }
    handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-startup', cwd: sb.proj, prompt: 'hello' });
    assert.equal(runningViewer(sb.proj), null, 'no viewer is running');
    assert.equal(fs.existsSync(path.join(sb.home, 'viewers')), false);
  } finally {
    delete process.env.STALE_CONTEXT_AUTOVIEW;
  }
});

test('view --background starts it when asked, once per project, and view --stop stops it', async () => {
  const sb = sandbox();
  const env = { ...process.env, STALE_CONTEXT_HOME: sb.home, CLAUDE_PROJECT_DIR: sb.proj };
  let v = null;
  try {
    const first = ensureViewer(sb.proj, {}, { waitMs: 5000 });
    assert.ok(first && first.started, 'started');
    v = runningViewer(sb.proj);
    assert.equal(v.port, stablePort(sb.proj), 'the same port for this project each time');
    assert.equal((await get(v.url + 'data.json')).status, 200);
    const again = ensureViewer(sb.proj, {}, { waitMs: 0 });
    assert.equal(again.started, false, 'a second ask reuses it');
    assert.equal(runningViewer(sb.proj).pid, v.pid);
    const said = execFileSync(process.execPath, [BIN, 'view', '--stop'], { env, cwd: sb.proj, windowsHide: true }).toString();
    assert.match(said, /Stopped the viewer/);
    assert.equal(runningViewer(sb.proj), null);
    v = null;
    const none = execFileSync(process.execPath, [BIN, 'view', '--stop'], { env, cwd: sb.proj, windowsHide: true }).toString();
    assert.match(none, /No background viewer is running/);
  } finally {
    if (v) { try { process.kill(v.pid, 'SIGTERM'); } catch { /* gone */ } }
  }
});

test('a record left by a stopped viewer is cleared', () => {
  const sb = sandbox();
  fs.mkdirSync(sb.home + '/viewers', { recursive: true });
  fs.writeFileSync(viewerFile(sb.proj), JSON.stringify({ pid: 2 ** 22 + 12345, port: 41234 }));
  assert.equal(runningViewer(sb.proj), null);
  assert.equal(fs.existsSync(viewerFile(sb.proj)), false);
});

test('the page updates only when you press Refresh: no timer fetches new data', () => {
  const client = fs.readFileSync(path.join(root, 'src', 'viewer', 'client.js'), 'utf8');
  const timers = client.match(/setInterval\(/g) || [];
  assert.equal(timers.length, 1, 'only the replay\'s play button uses a timer');
  assert.match(client, /playing = setInterval\(/);
  // The one place that asks the server for new data is refresh().
  const fetches = [...client.matchAll(/fetch\('\/data\.json'/g)];
  assert.equal(fetches.length, 1);
  const inRefresh = client.slice(client.indexOf('function refresh()'), client.indexOf('function refresh()') + 400);
  assert.match(inRefresh, /fetch\('\/data\.json'/);
  assert.doesNotMatch(client, /setInterval\(\s*(poll|refresh)/);
  assert.doesNotMatch(client, /setTimeout\(\s*(poll|refresh)/);
  // The button is on the live page.
  const page = pageHtml({ project: 'p', nodes: [], events: [], files: [], notes: [], generatedAt: Date.now() }, 'live', { token: 't' });
  assert.match(page, /onclick: refresh/);
});
