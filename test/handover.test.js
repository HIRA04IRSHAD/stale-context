import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox } from './helpers.js';
import { emptyTree, addPlan, choosePlan, updatePlan, addNote, withPlans, savePlans } from '../src/plans.js';
import { catchUp, readProjectNotes } from '../src/history.js';
import { refreshHandover, handoverText, newHandover } from '../src/handover.js';
import { handleHook } from '../src/hook.js';
import { callTool } from '../src/mcp.js';

const noGit = { checkpoints: false };
const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');
const START = '<!-- stale-context:auto:start -->';
const END = '<!-- stale-context:auto:end -->';

function project() {
  const sb = sandbox();
  sb.file('README.md', '# Card shop\n\nA small web shop for hand-made cards.\n');
  sb.file('TODO.md', '- [x] Product list\n- [ ] Payments\n');
  const data = emptyTree(sb.proj);
  addPlan(data, { name: 'Stripe checkout', summary: 'hosted payment page', choose: true }, noGit);
  addPlan(data, { name: 'PayPal buttons' });
  updatePlan(data, 'PayPal buttons', { status: 'dropped', reason: 'fees too high' });
  addNote(data, { text: 'Demo on Friday' });
  return { ...sb, data, hand: path.join(sb.proj, 'HANDOVER.md') };
}

test('a new HANDOVER.md: plain sections for any agent, filled from the project, plus the kept-up-to-date block', () => {
  const { proj, data, hand } = project();
  const res = refreshHandover(data, proj, { create: true });
  assert.deepEqual(res, { file: hand, created: true, changed: true });
  const text = fs.readFileSync(hand, 'utf8');
  assert.match(text, /^# Handover: Card shop\n/);
  for (const h of ['## Goal', '## Done so far', '## Decisions', '## In progress', '## Next steps']) assert.ok(text.includes(h), h);
  assert.match(text, /## Goal\n\nA small web shop for hand-made cards\./);
  assert.match(text, /## Done so far\n\n- Product list/);
  assert.match(text, /- Using: Stripe checkout \(hosted payment page\)/);
  assert.match(text, /- Not using: PayPal buttons \(fees too high\)/);
  assert.match(text, /## In progress\n\n- Stripe checkout: hosted payment page/);
  assert.match(text, /## Next steps\n\n- Payments/);
  assert.ok(text.indexOf(START) > text.indexOf('## Next steps') && text.includes(END));
  assert.match(text, /### Current approach\n- Stripe checkout: hosted payment page/);
  assert.match(text, /- PayPal buttons \(dropped\): fees too high/);
  assert.match(text, /### Notes\n- Demo on Friday/);
  assert.match(handoverText(res, proj), /Wrote HANDOVER\.md/);
  // Read back, it gives the same facts (and not the block's own lines).
  const s = readProjectNotes(proj);
  assert.equal(s.goal, 'A small web shop for hand-made cards.');
  assert.ok(s.decisions.includes('Not using: PayPal buttons (fees too high)'));
  assert.equal(s.sources[0], 'HANDOVER.md');
});

test('refresh: only the marked block changes, nothing is written when nothing changed', () => {
  const { proj, data, hand } = project();
  refreshHandover(data, proj, { create: true, now: Date.UTC(2026, 0, 1) });
  const mine = fs.readFileSync(hand, 'utf8').replace('A small web shop for hand-made cards.', 'My own goal words.') + '\n## After the block\n\nKeep me.\n';
  fs.writeFileSync(hand, mine);
  const t = new Date(Date.UTC(2026, 0, 1));
  fs.utimesSync(hand, t, t);
  const again = refreshHandover(data, proj, { now: Date.UTC(2026, 0, 2) });
  assert.equal(again.changed, false, 'only the time would differ');
  assert.equal(fs.statSync(hand).mtimeMs, t.getTime());

  choosePlan(data, 'PayPal buttons', { leaveAs: 'failed', reason: 'Stripe blocked in our country' }, noGit);
  const r = refreshHandover(data, proj);
  assert.equal(r.changed, true);
  const text = fs.readFileSync(hand, 'utf8');
  assert.ok(text.includes('My own goal words.'));
  assert.ok(text.endsWith('## After the block\n\nKeep me.\n'));
  assert.match(text, /### Current approach\n- PayPal buttons/);
  assert.match(text, /- Stripe checkout \(did not work\): Stripe blocked in our country/);
  assert.equal(text.split(START).length, 2, 'one block');
  assert.equal(handoverText(r, proj), 'Refreshed the stale-context block in HANDOVER.md.');
});

test('refresh keeps Windows line endings, adds a block to a hand-written file, and mends a block with no end marker', () => {
  const { proj, data, hand } = project();
  fs.writeFileSync(hand, '# Handover\r\n\r\n## Goal\r\n\r\nShip it.\r\n');
  refreshHandover(data, proj);
  let text = fs.readFileSync(hand, 'utf8');
  assert.ok(text.startsWith('# Handover\r\n\r\n## Goal\r\n\r\nShip it.\r\n\r\n' + START));
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF');
  assert.equal(refreshHandover(data, proj).changed, false);

  fs.writeFileSync(hand, `# Handover\n\nmine\n\n${START}\nold half block\n`);
  refreshHandover(data, proj);
  text = fs.readFileSync(hand, 'utf8');
  assert.ok(text.startsWith('# Handover\n\nmine\n\n' + START));
  assert.ok(!text.includes('old half block'));
  assert.ok(text.trimEnd().endsWith(END));
});

test('without create, a project with no HANDOVER.md is left alone', () => {
  const { proj, data, hand } = project();
  assert.deepEqual(refreshHandover(data, proj), { file: null, created: false, changed: false });
  assert.equal(fs.existsSync(hand), false);
  assert.match(handoverText({ file: null }, proj), /no HANDOVER\.md/);
});

test('the block lists files changed since tracking started, but not HANDOVER.md itself', () => {
  const { proj, data, hand, file } = project();
  catchUp(data, proj);
  file('src/new.js', 'x');
  refreshHandover(data, proj, { create: true });
  const text = fs.readFileSync(hand, 'utf8');
  assert.match(text, /### Files changed since tracking started \(\d{4}-\d\d-\d\d\)\n- src\/new\.js \(new\)\n/);
  assert.ok(!/HANDOVER\.md \((new|changed)\)/.test(text));
});

test('session end refreshes HANDOVER.md: "update" only refreshes, "create" also writes one, "off" does nothing', () => {
  const end = (sb) => handleHook({ hook_event_name: 'SessionEnd', session_id: 'e1', cwd: sb.proj, reason: 'exit' });
  const save = (sb) => { const d = emptyTree(sb.proj); addPlan(d, { name: 'Plan A', choose: true }, noGit); savePlans(sb.proj, d); };

  const upd = sandbox();
  save(upd);
  assert.equal(end(upd), null);
  assert.equal(fs.existsSync(path.join(upd.proj, 'HANDOVER.md')), false, 'default does not create one');
  upd.file('HANDOVER.md', '# Handover\n\n## Goal\n\nX\n');
  end(upd);
  assert.match(fs.readFileSync(path.join(upd.proj, 'HANDOVER.md'), 'utf8'), /### Current approach\n- Plan A/);

  const cre = sandbox({ handover: 'create' });
  save(cre);
  end(cre);
  assert.match(fs.readFileSync(path.join(cre.proj, 'HANDOVER.md'), 'utf8'), /^# Handover: /);

  const off = sandbox({ handover: 'off' });
  save(off);
  off.file('HANDOVER.md', 'untouched\n');
  end(off);
  assert.equal(fs.readFileSync(path.join(off.proj, 'HANDOVER.md'), 'utf8'), 'untouched\n');
});

test('plan_handover tool and the handover / catchup / history commands', () => {
  const { proj, hand } = project();
  withPlans(proj, (d) => addPlan(d, { name: 'Only plan' }));
  assert.match(callTool('plan_handover', {}, proj), /Wrote HANDOVER\.md/);
  assert.ok(fs.existsSync(hand));
  assert.match(callTool('plan_handover', {}, proj), /already up to date/);

  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], { cwd: proj, env, encoding: 'utf8' });
  assert.match(run('catchup'), /Tracking starts now .* snapshot of \d+ file/);
  assert.match(run('catch-up'), /History read again/);
  assert.match(run('history'), /Goal: A small web shop/);
  assert.match(run('handover'), /already up to date|Refreshed/);
  const printed = run('handover', '--print');
  assert.match(printed, /^# Handover: Card shop/);
  assert.match(run('help'), /catchup .*\n.*\n\s+history/);
});

test('the print form never writes', () => {
  const { proj, data, hand } = project();
  assert.match(newHandover(data, proj), /## Next steps/);
  assert.equal(fs.existsSync(hand), false);
});
