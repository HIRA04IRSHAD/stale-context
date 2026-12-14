// HANDOVER.md: a plain markdown note on where the project stands, written so
// that any person or coding agent (Claude Code, Cursor, Codex, ...) can pick
// the work up. The top part is the project's own words; stale-context only
// keeps one marked block at the bottom up to date.
import fs from 'node:fs';
import path from 'node:path';
import { planRoot, byId, pathTo, fmtDate } from './plans.js';
import {
  AUTO_START, AUTO_END, HANDOVER_NAMES, findFile, readProjectNotes, gitCommits, changedSinceStart,
} from './history.js';

const STATUS_WORD = { proposed: 'idea', chosen: 'in use', tried: 'tried', failed: 'did not work', dropped: 'dropped' };

function oneLine(s, max = 240) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** The handover file of a project, or null. */
export function handoverPath(dir) {
  const root = planRoot(dir);
  const rel = findFile(root, HANDOVER_NAMES);
  return rel ? path.join(root, rel) : null;
}

/** The block stale-context keeps up to date, without the "Updated" line's time. */
export function autoBlock(data, dir, { now = Date.now() } = {}) {
  const lines = [AUTO_START, '## Kept up to date by stale-context', ''];
  lines.push('_This part is rewritten at the end of each session. Edit the sections above it instead._', '');
  const cur = data.current ? byId(data, data.current) : null;
  lines.push('### Current approach');
  if (cur) {
    lines.push(`- ${pathTo(data, cur).map((n) => n.name).join(' > ')}${cur.summary ? `: ${oneLine(cur.summary)}` : ''}`);
    if (cur.files && cur.files.length) lines.push(`- Files it touched: ${cur.files.slice(-10).join(', ')}`);
  } else {
    lines.push('- None recorded yet.');
  }
  lines.push('');
  const others = data.nodes.filter((n) => n.id !== data.current);
  if (others.length) {
    lines.push('### Approaches already tried or discussed');
    for (const n of others.slice(-15)) {
      const why = n.reason || n.summary;
      lines.push(`- ${n.name} (${STATUS_WORD[n.status] || n.status})${why ? `: ${oneLine(why)}` : ''}`);
    }
    lines.push('');
  }
  const notes = (data.userNotes || []).slice(-8);
  if (notes.length) {
    lines.push('### Notes');
    for (const n of notes) {
      const plan = n.plan ? byId(data, n.plan) : null;
      lines.push(`- ${plan ? `(${plan.name}) ` : ''}${oneLine(n.text, 400)}`);
    }
    lines.push('');
  }
  const commits = gitCommits(dir, 8);
  if (commits.length) {
    lines.push('### Recent commits');
    for (const c of commits) lines.push(`- ${c.sha.slice(0, 8)} ${fmtDate(c.at).slice(0, 10)}: ${oneLine(c.subject, 160)}`);
    lines.push('');
  }
  const since = changedSinceStart(dir, { maxAgeMs: 0 });
  if (since) {
    const own = new Set(HANDOVER_NAMES);
    const keep = (p) => !own.has(p);
    const all = [...since.changed.filter(keep).map((p) => `${p} (changed)`), ...since.added.filter(keep).map((p) => `${p} (new)`),
      ...since.removed.filter(keep).map((p) => `${p} (removed)`)];
    if (all.length) {
      lines.push(`### Files changed since tracking started (${fmtDate(since.at).slice(0, 10)})`);
      for (const f of all.slice(0, 20)) lines.push(`- ${f}`);
      if (all.length > 20) lines.push(`- ...and ${all.length - 20} more`);
      lines.push('');
    }
  }
  lines.push(`Updated ${fmtDate(now)} UTC.`, AUTO_END);
  return lines.join('\n');
}

function section(title, items, empty) {
  const body = items.length ? items.map((t) => `- ${t}`).join('\n') : empty;
  return `## ${title}\n\n${body}\n`;
}

/** A new HANDOVER.md, filled from what the project already says about itself. */
export function newHandover(data, dir, { now = Date.now() } = {}) {
  const root = planRoot(dir);
  const sum = readProjectNotes(dir);
  const commits = gitCommits(dir, 12);
  const cur = data.current ? byId(data, data.current) : null;
  const name = sum.title || path.basename(root);
  const done = sum.done.length ? sum.done : commits.slice(0, 8).map((c) => oneLine(c.subject, 160));
  const decisions = [...sum.decisions];
  for (const n of data.nodes.filter((x) => x.status === 'chosen' || x.status === 'failed' || x.status === 'dropped').slice(-6)) {
    decisions.push(n.status === 'chosen' ? `Using: ${n.name}${n.summary ? ` (${oneLine(n.summary)})` : ''}` : `Not using: ${n.name}${n.reason ? ` (${oneLine(n.reason)})` : ''}`);
  }
  const inProgress = sum.inProgress.length ? sum.inProgress : cur ? [`${cur.name}${cur.summary ? `: ${oneLine(cur.summary)}` : ''}`] : [];
  const parts = [
    `# Handover: ${name}`,
    '',
    'Where this project stands, for whoever works on it next: a person or any coding agent. Keep the sections above the marked block current; the block at the bottom is refreshed automatically.',
    '',
    `## Goal\n\n${sum.goal || '_Not written yet: one or two sentences on what this project is for._'}\n`,
    section('Done so far', done, '_Nothing recorded yet._'),
    section('Decisions', decisions, '_None recorded yet: add choices made and why, so they are not reopened._'),
    section('In progress', inProgress, '_Nothing recorded yet._'),
    section('Next steps', sum.next, '_Not written yet._'),
    autoBlock(data, dir, { now }),
    '',
  ];
  return parts.join('\n');
}

function stamp(text) {
  return text.replace(/^Updated .* UTC\.$/m, 'Updated');
}

/**
 * Write or refresh HANDOVER.md.
 * create: write a new file when there is none (otherwise only refresh).
 * Returns { file, created, changed } or { file: null } when nothing was done.
 */
export function refreshHandover(data, dir, { create = false, now = Date.now() } = {}) {
  let file = handoverPath(dir);
  if (!file) {
    if (!create) return { file: null, created: false, changed: false };
    file = path.join(planRoot(dir), 'HANDOVER.md');
    const text = newHandover(data, dir, { now });
    fs.writeFileSync(file, text);
    return { file, created: true, changed: true };
  }
  const old = fs.readFileSync(file, 'utf8');
  const crlf = /\r\n/.test(old);
  const text = old.replace(/\r\n/g, '\n');
  const block = autoBlock(data, dir, { now });
  let next;
  const a = text.indexOf(AUTO_START);
  const b = a < 0 ? -1 : text.indexOf(AUTO_END, a);
  if (a >= 0 && b >= 0) {
    next = text.slice(0, a) + block + text.slice(b + AUTO_END.length);
  } else if (a >= 0) {
    // Start marker without an end: replace from the marker to the end.
    next = text.slice(0, a) + block + '\n';
  } else {
    next = text.replace(/\s*$/, '') + '\n\n' + block + '\n';
  }
  if (stamp(next) === stamp(text)) return { file, created: false, changed: false };
  fs.writeFileSync(file, crlf ? next.replace(/\n/g, '\r\n') : next);
  return { file, created: false, changed: true };
}

export function handoverText(res, dir) {
  if (!res.file) return 'There is no HANDOVER.md in this project.';
  const rel = path.relative(planRoot(dir), res.file).split(path.sep).join('/');
  if (res.created) {
    return `Wrote ${rel}, filled from the project's README, TODO, git history and plan tree. ` +
      'Read it and improve the Goal, Done so far, Decisions, In progress and Next steps sections in plain words ' +
      '(any person or agent should understand them); leave the marked block at the bottom alone. Then run catch-up so the history uses it.';
  }
  return res.changed ? `Refreshed the stale-context block in ${rel}.` : `${rel} is already up to date.`;
}
