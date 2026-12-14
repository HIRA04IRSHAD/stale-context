import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox } from './helpers.js';
import { callTool } from '../src/mcp.js';
import { loadPlans, withPlans, addNote, editNote, deleteNote, briefing, showText, NOTE_MAX } from '../src/plans.js';
import { serveView, viewData, storyHtml } from '../src/view.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');

function req(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
    });
    r.on('error', reject);
    if (body != null) r.write(body);
    r.end();
  });
}

function twoPlans() {
  const sb = sandbox();
  callTool('plan_add', { name: 'Redis cache', choose: true }, sb.proj);
  callTool('plan_add', { name: 'LRU cache', under: '1' }, sb.proj);
  return sb;
}

test('notes can be added to a plan or the project, edited and deleted', () => {
  const { proj } = twoPlans();
  const a = withPlans(proj, (d) => addNote(d, { plan: 'Redis', text: '  Ask IT about the Redis port  ' }));
  const b = withPlans(proj, (d) => addNote(d, { text: 'Demo is on Friday' }));
  assert.equal(a.plan, 1);
  assert.equal(a.text, 'Ask IT about the Redis port');
  assert.equal(b.plan, null);
  assert.notEqual(a.id, b.id);
  withPlans(proj, (d) => editNote(d, a.id, 'IT says the port stays closed'));
  let d = loadPlans(proj);
  assert.equal(d.userNotes.find((x) => x.id === a.id).text, 'IT says the port stays closed');
  assert.ok(d.userNotes.find((x) => x.id === a.id).editedAt);
  withPlans(proj, (x) => deleteNote(x, b.id));
  d = loadPlans(proj);
  assert.deepEqual(d.userNotes.map((x) => x.id), [a.id]);
  // A new note never reuses a deleted note's number.
  const c = withPlans(proj, (x) => addNote(x, { text: 'again' }));
  assert.ok(c.id > b.id);
});

test('bad notes are refused with a clear reason', () => {
  const { proj } = twoPlans();
  assert.throws(() => withPlans(proj, (d) => addNote(d, { text: '   ' })), /needs some text/);
  assert.throws(() => withPlans(proj, (d) => addNote(d, { text: 'x'.repeat(NOTE_MAX + 1) })), /at most/);
  assert.throws(() => withPlans(proj, (d) => addNote(d, { plan: 'nope', text: 'hi' })), /No plan matches/);
  assert.throws(() => withPlans(proj, (d) => editNote(d, 99, 'hi')), /no note #99/);
  assert.throws(() => withPlans(proj, (d) => deleteNote(d, 99)), /no note #99/);
  assert.equal(loadPlans(proj).userNotes, undefined, 'nothing was saved');
});

test('the agent sees your notes in its briefing and in plan_show', () => {
  const { proj } = twoPlans();
  withPlans(proj, (d) => addNote(d, { plan: 1, text: 'Keep the cache under 100 MB' }));
  withPlans(proj, (d) => addNote(d, { text: 'Client demo on Friday' }));
  const d = loadPlans(proj);
  const b = briefing(d);
  assert.match(b, /The user's notes on this plan:\n {2}- Keep the cache under 100 MB/);
  assert.match(b, /The user's notes on this project:\n {2}- Client demo on Friday/);
  assert.match(showText(d, '1'), /Keep the cache under 100 MB/);
  assert.doesNotMatch(showText(d, '2'), /100 MB/);
});

test('project notes reach the agent even before any plan exists', () => {
  const { proj } = sandbox();
  withPlans(proj, (d) => addNote(d, { text: 'Use Postgres, not MySQL' }));
  assert.match(briefing(loadPlans(proj)), /Use Postgres, not MySQL/);
});

test('notes show in the viewer data and take their place in the replay', () => {
  const { proj } = twoPlans();
  withPlans(proj, (d) => addNote(d, { plan: 2, text: 'Try this next' }));
  callTool('plan_add', { name: 'Index' }, proj);
  const v = viewData(proj);
  assert.deepEqual(v.notes.map((n) => [n.plan, n.text]), [[2, 'Try this next']]);
  const ev = v.events.map((e) => `${e.event} #${e.id}`);
  assert.deepEqual(ev, ['proposed #1', 'chosen #1', 'proposed #2', 'user-note #2', 'proposed #3']);
});

test('the live viewer saves notes only for its own page', async () => {
  const { proj } = twoPlans();
  const { server, port } = await serveView(proj);
  try {
    const page = await req(port, '/');
    const token = page.body.match(/window\.VIEW_TOKEN = "([0-9a-f]{48})";/)[1];
    const json = { 'content-type': 'application/json' };
    const add = JSON.stringify({ action: 'add', plan: 1, text: 'From the viewer </script><img src=x onerror=alert(1)>' });

    // No key, a wrong key, another site, or a form post: all refused.
    assert.equal((await req(port, '/api/notes', { method: 'POST', headers: json, body: add })).status, 403);
    assert.equal((await req(port, '/api/notes', { method: 'POST', headers: { ...json, 'x-stale-context-token': 'f'.repeat(48) }, body: add })).status, 403);
    assert.equal((await req(port, '/api/notes', { method: 'POST', headers: { ...json, 'x-stale-context-token': token, origin: 'https://evil.example' }, body: add })).status, 403);
    assert.equal((await req(port, '/api/notes', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-stale-context-token': token }, body: add })).status, 415);
    assert.equal((await req(port, '/api/notes', { method: 'POST', headers: { ...json, 'x-stale-context-token': token, host: 'evil.example:' + port }, body: add })).status, 403);
    assert.equal(loadPlans(proj).userNotes, undefined, 'nothing saved by refused calls');

    const ok = { ...json, 'x-stale-context-token': token, origin: `http://127.0.0.1:${port}` };
    const r1 = await req(port, '/api/notes', { method: 'POST', headers: ok, body: add });
    assert.equal(r1.status, 200);
    const id = JSON.parse(r1.body).note.id;
    assert.equal(JSON.parse((await req(port, '/data.json')).body).notes[0].plan, 1);

    const r2 = await req(port, '/api/notes', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'edit', id, text: 'Edited' }) });
    assert.equal(JSON.parse(r2.body).data.notes[0].text, 'Edited');
    const bad = await req(port, '/api/notes', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'add', text: '' }) });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.body).error, /needs some text/);
    const big = await req(port, '/api/notes', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'add', text: 'x'.repeat(40000) }) });
    assert.equal(big.status, 413);

    // The export carries the notes but no key.
    const ex = await req(port, '/export');
    assert.match(ex.body, /Edited/);
    assert.match(ex.body, /window\.VIEW_TOKEN = null;/);
    assert.ok(!ex.body.includes(token));

    const r3 = await req(port, '/api/notes', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'delete', id }) });
    assert.equal(JSON.parse(r3.body).data.notes.length, 0);
  } finally {
    server.close();
  }
});

test('note text from anywhere is kept as text in the saved story', () => {
  const { proj } = twoPlans();
  withPlans(proj, (d) => addNote(d, { text: '</script><img src=x onerror=alert(1)>' }));
  const html = storyHtml(proj);
  assert.ok(!html.includes('<img src=x'));
  const json = html.match(/<script id="view-data" type="application\/json">([^]*?)<\/script>/)[1];
  assert.equal(JSON.parse(json).notes[0].text, '</script><img src=x onerror=alert(1)>');
});

test('the note command adds a note from the terminal', () => {
  const { proj, home } = twoPlans();
  const env = { ...process.env, STALE_CONTEXT_HOME: home };
  delete env.CLAUDE_PROJECT_DIR;
  const out = execFileSync(process.execPath, [bin, 'note', '--plan', 'LRU', 'Check', 'memory', 'use'], { cwd: proj, env, encoding: 'utf8' });
  assert.match(out, /Saved note #1 on plan #2/);
  assert.equal(loadPlans(proj).userNotes[0].text, 'Check memory use');
});

test('a plan\'s text can be corrected from the viewer, the command line and the MCP tool', async () => {
  const { proj } = twoPlans();
  const { server, port } = await serveView(proj);
  try {
    const page = await req(port, '/');
    const token = page.body.match(/window\.VIEW_TOKEN = "([0-9a-f]{48})";/)[1];
    const ok = { 'content-type': 'application/json', 'x-stale-context-token': token };
    const body = JSON.stringify({ action: 'edit', plan: 2, name: 'LRU cache in memory', summary: 'Keep the last 500 reads' });
    assert.equal((await req(port, '/api/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 403);
    const r = await req(port, '/api/plan', { method: 'POST', headers: ok, body });
    assert.equal(r.status, 200);
    const n = JSON.parse(r.body).data.nodes.find((x) => x.id === 2);
    assert.equal(n.name, 'LRU cache in memory');
    assert.equal(n.summary, 'Keep the last 500 reads');
    const bad = await req(port, '/api/plan', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'edit', plan: 2, name: 'Redis cache' }) });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.body).error, /already exists/);
    assert.equal((await req(port, '/api/plan', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'edit', plan: 'x' }) })).status, 400);
    assert.equal((await req(port, '/api/plan', { method: 'POST', headers: ok, body: JSON.stringify({ action: 'edit', plan: 2, summary: 5 }) })).status, 400);
  } finally {
    server.close();
  }
  const run = (...a) => execFileSync(process.execPath, [bin, ...a], { cwd: proj, env: { ...process.env, CLAUDE_PROJECT_DIR: proj } }).toString();
  assert.match(run('rename', '1', 'Redis', 'cache', 'on', 'the', 'server'), /Corrected #1 "Redis cache on the server": name/);
  assert.match(run('plan-edit', '2', '--details', 'Uses a Map with a size limit'), /details/);
  assert.equal(loadPlans(proj).nodes[1].details, 'Uses a Map with a size limit');
  assert.match(callTool('plan_edit', { plan: '2', summary: 'Last 1000 reads' }, proj), /Corrected #2/);
  assert.match(callTool('plan_edit', { plan: '2', summary: 'Last 1000 reads' }, proj), /Nothing to change/);
  assert.equal(viewData(proj).events.filter((e) => e.event === 'edited').length, 4);
});
