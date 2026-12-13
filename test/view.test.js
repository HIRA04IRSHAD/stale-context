import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { sandbox } from './helpers.js';
import { callTool } from '../src/mcp.js';
import { handleHook } from '../src/hook.js';
import { serveView, viewData, storyHtml, writeStory, scriptJson, replayEvents, escapeHtml } from '../src/view.js';

function get(port, p, { host, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: host ? { host } : {} }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const EVIL = 'Redis </script><img src=x onerror=alert(1)>';

function story() {
  const sb = sandbox();
  callTool('plan_add', { name: EVIL, summary: 'cache <b>it</b>', choose: true }, sb.proj);
  callTool('plan_add', { name: 'LRU', under: '1', borrowed_from: ['1'], details: 'max 500 entries' }, sb.proj);
  callTool('plan_choose', { plan: 'LRU', leave_as: 'failed', reason: 'no Redis on the server' }, sb.proj);
  return sb;
}

test('viewer listens on 127.0.0.1 only and refuses other hosts', async () => {
  const { proj } = story();
  assert.throws(() => serveView(proj, { host: '0.0.0.0' }), /only listens on this computer/);
  const { server, port, url } = await serveView(proj);
  try {
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(url, `http://127.0.0.1:${port}/`);
    const ok = await get(port, '/');
    assert.equal(ok.status, 200);
    assert.match(ok.headers['content-security-policy'], /default-src 'none'/);
    // A page on another site that points its name at 127.0.0.1 is turned away.
    assert.equal((await get(port, '/data.json', { host: 'evil.example:' + port })).status, 403);
    assert.equal((await get(port, '/data.json', { host: `localhost:${port}` })).status, 200);
    assert.equal((await get(port, '/', { method: 'POST' })).status, 405);
    assert.equal((await get(port, '/nope')).status, 404);
  } finally {
    server.close();
  }
});

test('live data and the export download come from the server', async () => {
  const { proj } = story();
  const { server, port } = await serveView(proj);
  try {
    const d = JSON.parse((await get(port, '/data.json')).body);
    assert.equal(d.nodes.length, 2);
    assert.equal(d.current, 2);
    assert.equal(d.nodes[0].status, 'failed');
    assert.equal(d.nodes[0].reason, 'no Redis on the server');
    assert.deepEqual(d.nodes[1].borrowedFrom, [1]);
    // New plans show up on the next poll.
    callTool('plan_add', { name: 'Index' }, proj);
    assert.equal(JSON.parse((await get(port, '/data.json')).body).nodes.length, 3);
    const ex = await get(port, '/export');
    assert.match(ex.headers['content-disposition'], /attachment; filename=".*-plan-story\.html"/);
    assert.match(ex.body, /window\.VIEW_MODE = "story"/);
  } finally {
    server.close();
  }
});

test('plan text from chat cannot break out of the page', () => {
  const { proj } = story();
  const html = storyHtml(proj);
  assert.ok(!html.includes('<img src=x'), 'no raw tag from plan text');
  assert.ok(!html.includes('<b>it</b>'));
  const json = html.match(/<script id="view-data" type="application\/json">([^]*?)<\/script>/)[1];
  assert.ok(!/<\/script/i.test(json));
  assert.equal(JSON.parse(json).nodes[0].name, EVIL, 'the text itself is kept');
  assert.equal(JSON.parse(scriptJson({ s: '</script> &' })).s, '</script> &');
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  // The page script only ever sets text, never HTML.
  const client = fs.readFileSync(new URL('../src/viewer/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(client, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('export writes one self-contained file with the data built in', () => {
  const { proj } = story();
  const out = writeStory(proj, 'story.html');
  assert.equal(out, path.join(proj, 'story.html'));
  const html = fs.readFileSync(out, 'utf8');
  assert.match(html, /<script id="view-data" type="application\/json">/);
  assert.match(html, /window\.VIEW_MODE = "story"/);
  assert.match(html, /max 500 entries/);
  // Nothing to load from anywhere: no fonts, scripts or styles from the web.
  const urls = [...html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(urls, []);
  assert.doesNotMatch(html, /fonts\.googleapis|@import/);
  // The only server calls are the live poll and notes, and a saved story has
  // no key, so it never makes them.
  assert.doesNotMatch(html, /src="\/|fetch\('\/(?!data\.json|api\/notes)/);
  assert.match(html, /window\.VIEW_TOKEN = null;/);
});

test('replay events come out in the order things happened', () => {
  const { proj } = story();
  const ev = viewData(proj).events.map((e) => `${e.event} #${e.id}`);
  assert.deepEqual(ev, ['proposed #1', 'chosen #1', 'proposed #2', 'failed #1', 'chosen #2']);
  // Older trees have no sequence numbers: same-time events still go
  // proposed, then status changes, then chosen.
  const t = 1000;
  const old = {
    nodes: [
      { id: 1, history: [{ at: t, event: 'proposed' }, { at: t, event: 'chosen' }, { at: t + 5, event: 'failed', note: 'x' }] },
      { id: 2, history: [{ at: t + 5, event: 'proposed' }, { at: t + 5, event: 'chosen' }] },
    ],
  };
  assert.deepEqual(replayEvents(old).map((e) => `${e.event} #${e.id}`), ['proposed #1', 'chosen #1', 'proposed #2', 'failed #1', 'chosen #2']);
});

test('the files panel shows which files the agent read are out of date', () => {
  const { proj, file } = sandbox();
  const ev = (e, extra) => handleHook({ hook_event_name: e, session_id: 'v1', cwd: proj, ...extra });
  const a = file('a.js', 'one\n');
  const b = file('b.js', 'two\n');
  ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: a } });
  ev('PostToolUse', { tool_name: 'Read', tool_input: { file_path: b } });
  file('b.js', 'changed\n');
  const rows = viewData(proj).files.rows;
  assert.deepEqual(rows.map((r) => `${r.path}:${r.status}`), ['a.js:current', 'b.js:stale']);
  assert.ok(rows.every((r) => !path.isAbsolute(r.path)));
});

test('an empty project still gives a page', () => {
  const { proj } = sandbox();
  const d = viewData(proj);
  assert.equal(d.nodes.length, 0);
  assert.match(storyHtml(proj), /<div id="app"><\/div>/);
});
