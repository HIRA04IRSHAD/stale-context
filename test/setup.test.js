import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupProject, removeFromProject, installSkill, skillText } from '../src/setup.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-setup-'));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('setup adds the hooks and the MCP server, and keeps what was there', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.claude'));
  const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ model: 'x', hooks: { PreToolUse: [mine] } }));
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other' } } }));

  const r = setupProject(dir, { bin: '/opt/sc/bin/stale-context.js' });
  assert.equal(r.changed.length, 2);
  const s = read(path.join(dir, '.claude', 'settings.json'));
  assert.equal(s.model, 'x');
  assert.deepEqual(s.hooks.PreToolUse[0], mine, 'their own hook stays first');
  assert.equal(s.hooks.PreToolUse[1].matcher, 'Read|Edit|MultiEdit|Write|NotebookEdit');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd']) {
    assert.ok(JSON.stringify(s.hooks[ev]).includes('stale-context.js\\" hook'), ev);
  }
  const m = read(path.join(dir, '.mcp.json'));
  assert.deepEqual(m.mcpServers.other, { command: 'other' });
  assert.deepEqual(m.mcpServers['stale-context'], { command: 'node', args: ['/opt/sc/bin/stale-context.js', 'mcp'] });
  assert.ok(fs.existsSync(path.join(dir, '.claude', 'settings.json.bak')), 'a backup of the old file is kept');

  // A second run changes nothing; a run from a moved copy replaces the old path.
  assert.deepEqual(setupProject(dir, { bin: '/opt/sc/bin/stale-context.js' }).changed, []);
  setupProject(dir, { bin: 'C:\\Tools\\stale-context\\bin\\stale-context.js' });
  const again = read(path.join(dir, '.claude', 'settings.json'));
  const all = JSON.stringify(again.hooks);
  assert.equal((all.match(/ hook"/g) || []).length, 5, 'one hook per event, never doubled');
  assert.ok(!all.includes('/opt/sc'));
  assert.ok(all.includes('C:\\\\Tools'));
});

test('setup refuses a broken settings file instead of overwriting it', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{ "hooks": ');
  assert.throws(() => setupProject(dir, { bin: '/x/stale-context.js' }), /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), '{ "hooks": ');
  assert.ok(!fs.existsSync(path.join(dir, '.mcp.json')));
});

test('setup --remove takes out only stale-context', () => {
  const dir = tmp();
  const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [mine] } }));
  setupProject(dir, { bin: '/x/stale-context.js' });
  const r = removeFromProject(dir);
  assert.equal(r.changed.length, 2);
  const s = read(path.join(dir, '.claude', 'settings.json'));
  assert.deepEqual(s.hooks, { SessionStart: [mine] });
  assert.deepEqual(read(path.join(dir, '.mcp.json')).mcpServers, {});
  assert.deepEqual(removeFromProject(dir).changed, []);
});

test('setup --global writes the user settings and leaves the project alone', () => {
  const dir = tmp(); const home = tmp();
  const r = setupProject(dir, { bin: '/x/stale-context.js', global: true, home });
  assert.equal(r.settingsFile, path.join(home, '.claude', 'settings.json'));
  assert.ok(read(r.settingsFile).hooks.PostToolUse);
  assert.ok(!fs.existsSync(path.join(dir, '.claude')));
  assert.ok(!fs.existsSync(path.join(dir, '.mcp.json')));
});

test('the skill points at this copy and lists the commands', () => {
  const home = tmp();
  const file = installSkill({ bin: '/opt/sc/bin/stale-context.js', home });
  assert.equal(file, path.join(home, '.claude', 'skills', 'stale-context', 'SKILL.md'));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^---\nname: stale-context\ndescription: .+\n/);
  assert.match(text, /node "\/opt\/sc\/bin\/stale-context\.js" setup/);
  for (const c of ['view', 'plans', 'note', 'status', 'export', 'setup --remove']) assert.ok(text.includes(c), c);
  const cmd = installSkill({ bin: '/x.js', home, asCommand: true });
  assert.equal(cmd, path.join(home, '.claude', 'commands', 'stale-context.md'));
  assert.equal(skillText('/a').split('\n')[0], '---');
});

test('the setup and install-skill commands work from a terminal', () => {
  const dir = tmp(); const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_PROJECT_DIR;
  const out = execFileSync(process.execPath, [bin, 'setup'], { cwd: dir, env, encoding: 'utf8' });
  assert.match(out, /stale-context is on/);
  assert.match(execFileSync(process.execPath, [bin, 'setup'], { cwd: dir, env, encoding: 'utf8' }), /already set up/);
  const sk = execFileSync(process.execPath, [bin, 'install-skill'], { cwd: dir, env, encoding: 'utf8' });
  assert.match(sk, /Installed the \/stale-context skill/);
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'stale-context', 'SKILL.md')));
  assert.match(execFileSync(process.execPath, [bin, 'setup', '--remove'], { cwd: dir, env, encoding: 'utf8' }), /Turned stale-context off/);
});
