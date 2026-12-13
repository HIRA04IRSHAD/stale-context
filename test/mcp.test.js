import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox, lines } from './helpers.js';
import { handleMessage, TOOLS } from '../src/mcp.js';
import { handleHook } from '../src/hook.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');

test('initialize, tools/list and unknown methods', () => {
  const init = handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.serverInfo.name, 'stale-context');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.equal(handleMessage({ jsonrpc: '2.0', id: 3, method: 'nope' }).error.code, -32601);
});

test('tools work on the latest session for the project', () => {
  const sb = sandbox();
  const p = sb.file('a.txt', lines(50));
  handleHook({ hook_event_name: 'PostToolUse', session_id: 'm1', cwd: sb.proj, tool_name: 'Read', tool_input: { file_path: p } });
  sb.file('a.txt', lines(50, (i) => (i === 20 ? 'twenty!' : `line ${i}`)));
  const call = (name, args) => handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }, sb.proj).result;

  assert.match(call('stale_status').content[0].text, /stale\s+a\.txt/);
  assert.match(call('stale_diff', { path: 'a.txt' }).content[0].text, /\+twenty!/);
  assert.match(call('stale_check').content[0].text, /Every file you read is still current/);
  assert.match(call('stale_stats').content[0].text, /Changed files reported: 1/);
  assert.match(call('stale_forget', { path: 'a.txt' }).content[0].text, /Stopped tracking a\.txt/);
  const bad = call('stale_diff', {});
  assert.equal(bad.isError, true);
});

test('the real server answers over stdio', async () => {
  const sb = sandbox();
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: sb.proj, env: { ...process.env, STALE_CONTEXT_HOME: sb.home } });
  const replies = [];
  let buf = '';
  const done = new Promise((resolve) => {
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        replies.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        if (replies.length === 2) resolve();
      }
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stale_status', arguments: {} } }) + '\n');
  await done;
  child.kill();
  assert.equal(replies[0].id, 1);
  assert.equal(replies[1].id, 2);
  assert.match(replies[1].result.content[0].text, /No (session|files)/);
});
