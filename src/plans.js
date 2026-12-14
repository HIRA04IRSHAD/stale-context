// Plan tree: the approaches tried in a project, kept outside the agent's
// context. Each approach is a node; a variation of an approach is a child
// node. "Going back" moves the current pointer to an earlier node, and the
// agent is shown the path to it and why the other branches were set aside.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './config.js';
import { sha256, withLock, keepBroken } from './store.js';
import { findGitDir } from './git.js';
import { takeCheckpoint, restoreCheckpoint, returnBackups } from './checkpoint.js';

export const STATUSES = ['proposed', 'chosen', 'tried', 'failed', 'dropped'];
const MARK = { proposed: '○', chosen: '●', tried: '◐', failed: '✗', dropped: '◌' };

/**
 * The folder a tree belongs to: the git repo's top folder when inside one,
 * so the hooks (project folder) and the tools (maybe a subfolder) share it.
 */
export function planRoot(cwd) {
  const dir = path.resolve(cwd || process.cwd());
  const g = findGitDir(dir);
  return g ? g.root : dir;
}
export function projectKey(cwd) {
  return sha256(planRoot(cwd)).slice(0, 16);
}
export function plansFile(cwd) {
  return path.join(homeDir(), 'plans', projectKey(cwd) + '.json');
}

export function emptyTree(cwd) {
  return { version: 2, cwd: planRoot(cwd), nextId: 1, current: null, nodes: [], prompts: 0, lastReminder: -100, lastSafety: null };
}

export function loadPlans(cwd) {
  const file = plansFile(cwd);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return emptyTree(cwd); } // none yet
  try {
    const data = JSON.parse(raw);
    if (data && data.version === 2 && Array.isArray(data.nodes)) {
      for (const n of data.nodes) {
        n.history = Array.isArray(n.history) ? n.history : [];
        n.files = Array.isArray(n.files) ? n.files : [];
        n.borrowedFrom = Array.isArray(n.borrowedFrom) ? n.borrowedFrom : [];
        n.checkpoints = n.checkpoints && typeof n.checkpoints === 'object' ? n.checkpoints : {};
      }
      return data;
    }
  } catch {
    // damaged: handled below
  }
  // Never write over a tree we could not read: keep a copy first.
  const data = emptyTree(cwd);
  data.recovered = keepBroken(file) || 'unknown';
  return data;
}

/** One-time notice that the saved tree was damaged, for tool and hook output. */
export function recoveredNote(data) {
  if (!data.recovered) return '';
  const where = data.recovered;
  delete data.recovered;
  return `[plan tree] The saved plan tree could not be read, so a new one was started. The old file was kept at ${where}.\n`;
}

export function savePlans(cwd, data) {
  const p = plansFile(cwd);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  data.updatedAt = Date.now();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
}

/** Load, change and save the tree under a lock. fn returns the result. */
export function withPlans(cwd, fn) {
  return withLock('plans-' + projectKey(cwd), () => {
    const data = loadPlans(cwd);
    const before = JSON.stringify(data);
    let out;
    try {
      out = fn(data);
    } finally {
      // Save even if fn threw part way (a restore that stopped must still
      // remember its safety checkpoint), but only when something changed.
      if (JSON.stringify(data) !== before) savePlans(cwd, data);
    }
    return out;
  });
}

export function byId(data, id) {
  return data.nodes.find((n) => n.id === id) || null;
}

/** Find a node by id ("3" or "#3"), exact name, or unique name prefix. */
export function findPlan(data, ref) {
  if (ref == null || ref === '') return null;
  const s = String(ref).trim().replace(/^#/, '');
  if (/^\d+$/.test(s)) {
    const n = byId(data, Number(s));
    if (n) return n;
  }
  const low = s.toLowerCase();
  const exact = data.nodes.filter((n) => n.name.toLowerCase() === low);
  if (exact.length === 1) return exact[0];
  const pre = data.nodes.filter((n) => n.name.toLowerCase().startsWith(low));
  return pre.length === 1 ? pre[0] : null;
}

function mustFind(data, ref) {
  const n = findPlan(data, ref);
  if (!n) {
    const names = data.nodes.map((x) => `#${x.id} ${x.name}`).join(', ') || 'none yet';
    throw new Error(`No plan matches "${ref}". Plans: ${names}.`);
  }
  return n;
}

function log(data, node, event, note) {
  // seq orders events across plans, for the replay in the viewer.
  data.seq = (data.seq || 0) + 1;
  node.history.push({ at: Date.now(), seq: data.seq, event, ...(note ? { note } : {}) });
}

export function pathTo(data, node) {
  const out = [];
  const seen = new Set();
  for (let n = node; n && !seen.has(n.id); n = n.parent ? byId(data, n.parent) : null) {
    seen.add(n.id);
    out.unshift(n);
  }
  return out;
}

function children(data, id) {
  return data.nodes.filter((n) => n.parent === id);
}

function checkpointFor(data, node, which) {
  try {
    const cp = takeCheckpoint(data.cwd, `plan-${node.id}-${which}`, `stale-context checkpoint: plan #${node.id} ${node.name} (${which})`);
    return cp || { error: 'not a git repository' };
  } catch (err) {
    return { error: String(err.message || err).split('\n')[0] };
  }
}

/** Add an approach. `under` makes it a variation of another node. */
export function addPlan(data, { name, summary = '', details = '', under, borrowedFrom = [], choose = false }, opts = {}) {
  if (!name || !String(name).trim()) throw new Error('A plan needs a short name.');
  const clean = String(name).trim();
  if (data.nodes.some((n) => n.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error(`A plan named "${clean}" already exists. Use plan_update to change it, or pick another name.`);
  }
  const parent = under != null && under !== '' ? mustFind(data, under) : null;
  const borrowed = (Array.isArray(borrowedFrom) ? borrowedFrom : [borrowedFrom])
    .filter((r) => r != null && r !== '')
    .map((r) => mustFind(data, r).id);
  const node = {
    id: data.nextId++,
    parent: parent ? parent.id : null,
    name: clean,
    summary,
    details,
    status: 'proposed',
    reason: null,
    borrowedFrom: borrowed,
    files: [],
    checkpoints: {},
    history: [],
    createdAt: Date.now(),
  };
  data.nodes.push(node);
  log(data, node, 'proposed', parent ? `variation of #${parent.id} ${parent.name}` : undefined);
  if (choose) return { node, briefing: choosePlan(data, node.id, {}, opts) };
  return { node, briefing: null };
}

export function updatePlan(data, ref, { status, reason, note, details, summary }) {
  const node = mustFind(data, ref);
  if (summary != null) node.summary = summary;
  if (details) node.details = node.details ? `${node.details}\n${details}` : details;
  if (note) log(data, node, 'note', note);
  if (status) {
    if (!STATUSES.includes(status)) throw new Error(`Status must be one of: ${STATUSES.join(', ')}.`);
    if (status === 'chosen') throw new Error('Use plan_choose to make a plan the current one.');
    node.status = status;
    if (reason) node.reason = reason;
    if (data.current === node.id) data.current = null;
    log(data, node, status, reason);
  }
  return node;
}

/**
 * Correct a plan's own text: its name, summary, details or the reason it was
 * set aside. Each given field replaces the old text (updatePlan adds to
 * details instead). Kept in the plan's history as an "edited" event.
 */
export function editPlan(data, ref, { name, summary, details, reason } = {}) {
  const node = mustFind(data, ref);
  const changed = [];
  if (name != null) {
    const clean = String(name).trim();
    if (!clean) throw new Error('A plan needs a short name.');
    if (clean.length > 120) throw new Error('Keep the plan name under 120 characters.');
    if (data.nodes.some((n) => n !== node && n.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`A plan named "${clean}" already exists.`);
    }
    if (clean !== node.name) { changed.push(`name (was "${node.name}")`); node.name = clean; }
  }
  const text = (v, max, what) => {
    const t = String(v).trim();
    if (t.length > max) throw new Error(`Keep the ${what} under ${max} characters.`);
    return t;
  };
  if (summary != null) {
    const t = text(summary, 2000, 'summary');
    if (t !== (node.summary || '')) { node.summary = t; changed.push('summary'); }
  }
  if (details != null) {
    const t = text(details, 20000, 'details');
    if (t !== (node.details || '')) { node.details = t; changed.push('details'); }
  }
  if (reason != null) {
    if (!['failed', 'dropped', 'tried'].includes(node.status)) throw new Error('Only a plan that was set aside (failed, dropped or tried) has a reason to correct.');
    const t = text(reason, 2000, 'reason');
    if (t !== (node.reason || '')) { node.reason = t || null; changed.push('reason'); }
  }
  if (!changed.length) return { node, changed };
  log(data, node, 'edited', `corrected ${changed.join(', ')}`);
  return { node, changed };
}

/**
 * Make a node the current plan (a new choice or going back). The plan being
 * left is marked `leaveAs` with a reason. Takes code checkpoints unless
 * opts.checkpoints is false. Returns a briefing for the agent.
 */
export function choosePlan(data, ref, { leaveAs = 'tried', reason = '' } = {}, opts = {}) {
  const target = mustFind(data, ref);
  const left = data.current ? byId(data, data.current) : null;
  if (left && left.id === target.id) throw new Error(`"${target.name}" is already the current plan.`);
  if (left && !['failed', 'dropped', 'tried'].includes(leaveAs)) throw new Error('leave_as must be failed, dropped or tried.');
  const useGit = opts.checkpoints !== false;
  if (left) {
    if (useGit) left.checkpoints.end = checkpointFor(data, left, 'end');
    left.status = leaveAs;
    left.reason = reason || left.reason || `left for #${target.id} ${target.name}`;
    log(data, left, leaveAs, reason || `left for #${target.id} ${target.name}`);
  }
  const wasUsed = target.history.some((h) => ['chosen', 'tried', 'failed', 'dropped'].includes(h.event) && h.event !== 'proposed');
  target.status = 'chosen';
  target.reason = null;
  data.current = target.id;
  if (useGit && !target.checkpoints.start) target.checkpoints.start = checkpointFor(data, target, 'start');
  log(data, target, 'chosen', left ? `came from #${left.id} ${left.name}` : undefined);
  return switchBriefing(data, target, left, wasUsed);
}

export function fmtDate(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

function label(n) {
  return `#${n.id} ${n.name} [${n.status}]`;
}

function oneLine(n) {
  return `${label(n)}${n.summary ? ': ' + n.summary : ''}${n.reason && n.status !== 'chosen' ? ` (why: ${n.reason})` : ''}`;
}

function cpText(cp) {
  if (!cp) return 'none';
  if (cp.error) return `not saved (${cp.error})`;
  // A saved copy kept apart under refs/stale-context/: never a commit on the branch.
  return `saved copy ${cp.commit.slice(0, 8)} (taken while on ${cp.branch || 'a detached HEAD'}; not a commit on it), ${fmtDate(cp.at)}`;
}

function switchBriefing(data, target, left, wasUsed) {
  const out = [`[plan tree] Current plan is now #${target.id} "${target.name}".`];
  const trail = pathTo(data, target);
  if (trail.length > 1) out.push('Path from the top: ' + trail.map((n) => `#${n.id} ${n.name}`).join(' > '));
  if (target.summary) out.push(`Summary: ${target.summary}`);
  if (target.details) out.push(`Details:\n${target.details}`);
  for (const b of target.borrowedFrom) {
    const src = byId(data, b);
    if (src) out.push(`Borrows from #${src.id} ${src.name}${src.summary ? ': ' + src.summary : ''}`);
  }
  if (wasUsed) {
    const past = target.history.filter((h) => h.note && h.event !== 'proposed').map((h) => `  - ${fmtDate(h.at)} ${h.event}: ${h.note}`);
    out.push('You used this plan before.' + (past.length ? ' What happened then:\n' + past.join('\n') : ''));
  }
  if (left) {
    out.push(`You left #${left.id} "${left.name}" as ${left.status}${left.reason ? ` because: ${left.reason}` : ''}. Do not carry its details into this plan.`);
    if (left.files.length) {
      out.push(`Files changed while "${left.name}" was current; check they hold nothing from it: ${left.files.join(', ')}`);
    }
  }
  const setAside = data.nodes.filter((n) => n.id !== target.id && n !== left && ['failed', 'dropped'].includes(n.status));
  if (setAside.length) out.push('Already set aside, do not repeat:\n' + setAside.map((n) => '  - ' + oneLine(n)).join('\n'));
  const cp = target.checkpoints.end || target.checkpoints.start;
  if (wasUsed && cp && !cp.error) {
    out.push(`Code checkpoint for this plan: ${cpText(cp)}. To bring the code back to it, call plan_restore (it shows a preview first).`);
  }
  return out.join('\n');
}

/** The tree as indented text. */
export function treeText(data) {
  if (!data.nodes.length) return 'No plans recorded for this project yet.';
  const lines = [];
  const shown = new Set();
  const walk = (parentId, depth) => {
    for (const n of children(data, parentId)) {
      if (shown.has(n.id)) continue;
      shown.add(n.id);
      const here = n.id === data.current ? '  <- current' : '';
      const borrow = n.borrowedFrom.length ? ` (borrows from ${n.borrowedFrom.map((b) => '#' + b).join(', ')})` : '';
      lines.push(`${'   '.repeat(depth)}${MARK[n.status] || '?'} ${oneLine(n)}${borrow}${here}`);
      walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  // Nodes whose parent is missing or that sit in a loop (a hand-edited
  // file): show them at the top level rather than hiding them.
  for (const n of data.nodes) {
    if (shown.has(n.id)) continue;
    shown.add(n.id);
    lines.push(`${MARK[n.status] || '?'} ${oneLine(n)}${n.id === data.current ? '  <- current' : ''}`);
    walk(n.id, 1);
  }
  lines.push('Key: ● current  ○ proposed  ◐ tried  ✗ failed  ◌ dropped');
  return lines.join('\n');
}

export function showText(data, ref) {
  const n = mustFind(data, ref);
  const lines = [oneLine(n)];
  const trail = pathTo(data, n);
  if (trail.length > 1) lines.push('Path: ' + trail.map((x) => `#${x.id} ${x.name}`).join(' > '));
  if (n.details) lines.push(`Details:\n${n.details}`);
  const kids = children(data, n.id);
  if (kids.length) lines.push('Variations: ' + kids.map(label).join(', '));
  if (n.files.length) lines.push(`Files changed while current: ${n.files.join(', ')}`);
  lines.push(`Code checkpoints: start ${cpText(n.checkpoints.start)}; end ${cpText(n.checkpoints.end)}`);
  const mine = notesText(data, n.id);
  if (mine) lines.push(mine);
  lines.push('History:');
  for (const h of n.history) lines.push(`  - ${fmtDate(h.at)} ${h.event}${h.note ? ': ' + h.note : ''}`);
  return lines.join('\n');
}

/**
 * Put the code back to a plan's checkpoint. Without confirm, only previews.
 * `point` is "end" (code when the plan was left) or "start" (when it began);
 * default is end if saved, else start. With undo, goes back to the code as
 * it was before the last restore.
 */
export function restorePlan(data, ref, { point, confirm = false, undo = false } = {}) {
  let target;
  let what;
  if (undo) {
    if (!data.lastSafety) throw new Error('There is no restore to undo.');
    target = data.lastSafety.commit;
    what = 'the code as it was before the last restore';
  } else {
    const n = mustFind(data, ref);
    const which = point || (n.checkpoints.end && !n.checkpoints.end.error ? 'end' : 'start');
    const cp = n.checkpoints[which];
    if (!cp || cp.error) throw new Error(`Plan #${n.id} has no saved ${which} checkpoint${cp && cp.error ? ` (${cp.error})` : ''}.`);
    target = cp.commit;
    what = `plan #${n.id} "${n.name}" (${which} checkpoint, ${fmtDate(cp.at)})`;
  }
  return restoreTo(data, target, what, { confirm, undo });
}

/**
 * Bring the working files back to `target` (any commit in the repo), saving
 * the current files first. Shared by plan checkpoints and project history.
 */
export function restoreTo(data, target, what, { confirm = false, undo = false, tool = 'plan_restore' } = {}) {
  const prevBackup = data.lastBackup || null;
  const res = restoreCheckpoint(data.cwd, target, {
    dryRun: !confirm,
    // Remember the safety checkpoint before any file is touched, so undo
    // works even if the restore stops part way.
    onSafety: (safety) => { data.lastSafety = safety; data.lastBackup = null; },
  });
  const { plan } = res;
  const verb = (c) => (c.status === 'A' ? 'add' : c.status === 'D' ? 'remove' : 'change');
  const list = res.changes.filter((c) => c.mode !== '160000').map((c) => `  ${verb(c)} ${c.path}`);
  const extra = [];
  if (plan.skipped.length) extra.push(`Left alone (submodules; update them with git yourself): ${plan.skipped.join(', ')}`);
  if (!list.length && !plan.backup.length) {
    return [`The code already matches ${what}. Nothing to do.`, ...extra].join('\n');
  }
  if (!confirm) {
    if (plan.backup.length) {
      extra.push(`These are not in git (ignored files, or folders holding them) and are in the way, so they would be moved to a backup folder, not overwritten: ${plan.backup.join(', ')}`);
    }
    return [`Restoring ${what} would touch ${list.length} file(s):`, ...list, ...extra,
      'Nothing has changed yet. Your current files would be saved first, so this can be undone.',
      `Ask the user before you confirm. To go ahead, call ${tool} again with confirm: true.`].join('\n');
  }
  const out = [`Restored ${what}. ${list.length} file(s) changed:`, ...list, ...extra];
  if (undo && prevBackup) {
    // Put back the ignored files the restore being undone had moved aside.
    const { back, left } = returnBackups(res.root, prevBackup);
    if (back.length) out.push(`Put back from the backup folder: ${back.join(', ')}`);
    if (left.length) out.push(`Still in the backup folder ${prevBackup} (something else is in their place now): ${left.join(', ')}`);
  }
  data.lastBackup = res.backupDir || null;
  if (res.backupDir) out.push(`Files git ignores that were in the way were moved, not deleted, to ${res.backupDir}: ${plan.backup.join(', ')}`);
  if (res.plainLinks && res.plainLinks.length) {
    out.push(`These could not be made as symlinks on this computer, so each is a plain file holding the link's target, as git does here (on Windows, Developer Mode allows symlinks): ${res.plainLinks.join(', ')}`);
  }
  out.push(`Your files from before are saved as ${res.safety.ref}; call plan_restore with undo: true to go back. HEAD, the branch and staged changes were left alone.`);
  return out.join('\n');
}

/** Short summary to put back in front of the agent after a reset or at start. */
export function briefing(data) {
  if (!data.nodes.length) {
    const only = notesText(data, null, 5);
    return only ? '[plan tree] No approaches logged yet.\n' + only : null;
  }
  const cur = data.current ? byId(data, data.current) : null;
  const lines = ['[plan tree] Approaches already discussed in this project (kept outside your context; use the plan_* tools):'];
  if (cur) {
    lines.push('Current plan: ' + pathTo(data, cur).map((n) => `#${n.id} ${n.name}`).join(' > ') + (cur.summary ? ` (${cur.summary})` : ''));
    if (cur.details) lines.push('Details: ' + cur.details.split('\n').slice(0, 6).join(' | '));
    const mine = notesText(data, cur.id, 5);
    if (mine) lines.push(mine);
  } else {
    lines.push('No plan is current right now.');
  }
  const off = data.nodes.filter((n) => ['failed', 'dropped'].includes(n.status));
  if (off.length) lines.push('Set aside, do not repeat:\n' + off.map((n) => '  - ' + oneLine(n)).join('\n'));
  const open = data.nodes.filter((n) => ['proposed', 'tried'].includes(n.status));
  if (open.length) lines.push('Still open:\n' + open.map((n) => '  - ' + oneLine(n)).join('\n'));
  const proj = notesText(data, null, 5);
  if (proj) lines.push(proj);
  return lines.join('\n');
}

/** Remember a file changed while the current plan was in use. */
export function noteFile(data, rel) {
  const cur = data.current ? byId(data, data.current) : null;
  if (!cur || cur.files.includes(rel)) return false;
  cur.files.push(rel);
  if (cur.files.length > 50) cur.files.shift();
  return true;
}

// ---------- the user's own notes (added in the plan viewer or the CLI) ----------

export const NOTE_MAX = 2000;

function userNotes(data) {
  return Array.isArray(data.userNotes) ? data.userNotes : [];
}

function cleanNoteText(text) {
  const t = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
  if (!t) throw new Error('A note needs some text.');
  if (t.length > NOTE_MAX) throw new Error(`A note can be at most ${NOTE_MAX} characters (this one has ${t.length}).`);
  return t;
}

/** Add a note on a plan (plan given) or on the whole project (plan null). */
export function addNote(data, { plan = null, text }) {
  let planId = null;
  if (plan != null && plan !== '') planId = mustFind(data, plan).id;
  const clean = cleanNoteText(text);
  if (!Array.isArray(data.userNotes)) data.userNotes = [];
  const list = data.userNotes;
  data.nextNoteId = Math.max(data.nextNoteId || 1, ...list.map((x) => x.id + 1));
  data.seq = (data.seq || 0) + 1;
  const note = { id: data.nextNoteId++, plan: planId, text: clean, at: Date.now(), seq: data.seq };
  list.push(note);
  return note;
}

function mustFindNote(data, id) {
  const n = userNotes(data).find((x) => x.id === Number(id));
  if (!n) throw new Error(`There is no note #${id}.`);
  return n;
}

export function editNote(data, id, text) {
  const n = mustFindNote(data, id);
  n.text = cleanNoteText(text);
  n.editedAt = Date.now();
  return n;
}

export function deleteNote(data, id) {
  const n = mustFindNote(data, id);
  data.userNotes = userNotes(data).filter((x) => x !== n);
  return n;
}

/** The user's notes as text for the agent: on one plan, or on the project. */
export function notesText(data, planId = null, max = 10) {
  const list = userNotes(data).filter((x) => x.plan === planId);
  if (!list.length) return '';
  const shown = list.slice(-max).map((x) => `  - ${x.text.replace(/\n+/g, ' ')}`);
  const more = list.length > max ? `  (and ${list.length - max} older)` : '';
  return [planId == null ? "The user's notes on this project:" : "The user's notes on this plan:", ...shown, more].filter(Boolean).join('\n');
}

// A user message that sounds like going back to, or comparing, plans.
const SWITCH_TALK = /\b(go(ing)? back|back to|switch(ing)? (back|to)|revert(ing)? to|earlier (plan|approach|idea|option|version)|previous (plan|approach|idea|option)|other (plan|approach|option)|first (plan|approach|option|idea)|(plan|option|approach) [a-z0-9]\b|didn'?t work|did not work|not working|try (the )?other)/i;
// A user message that sounds like weighing approaches.
const APPROACH_TALK = /\b(approach|alternative|option|instead|another way|different way|plan [a-z0-9]|let'?s try|we could|what if|or we)\b/i;

export function mentionsSwitch(prompt) {
  return SWITCH_TALK.test(String(prompt || ''));
}
export function mentionsApproaches(prompt) {
  return APPROACH_TALK.test(String(prompt || ''));
}

export const REMINDER =
  '[plan tree] If you and the user are weighing approaches, log each one with plan_add (a variation goes under its parent with "under"), ' +
  'mark the one you go with using plan_choose, and when one fails, record why. Going back later is then clean.';

/**
 * What the UserPromptSubmit hook should add for this prompt, if anything.
 * Each note shows only when the plan tree changed since that note was last
 * shown, so the agent is not told the same thing on every message.
 */
export function promptNote(data, prompt, every = 5) {
  data.prompts = (data.prompts || 0) + 1;
  const seq = data.seq || 0;
  if (data.nodes.length && mentionsSwitch(prompt)) {
    if (data.lastTreeSeq === seq) return null; // the agent has this tree already
    data.lastTreeSeq = seq;
    return '[plan tree] Your message may be about going back to an earlier approach. Here is the plan tree:\n' + treeText(data) +
      '\nIf you switch, use plan_choose: it shows you the path to that plan and why the others were set aside.';
  }
  if (mentionsApproaches(prompt) && data.lastReminderSeq !== seq && data.prompts - (data.lastReminder || 0) >= every) {
    data.lastReminder = data.prompts;
    data.lastReminderSeq = seq;
    return REMINDER;
  }
  return null;
}
