// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). No SDK needed.
import readline from 'node:readline';
import { loadConfig } from './config.js';
import { loadState, saveState, withLock, latestSession } from './store.js';
import { withPlans, recoveredNote, addPlan, choosePlan, updatePlan, editPlan, treeText, showText, restorePlan, STATUSES, fmtDate } from './plans.js';
import { catchUp, catchUpText, historyText, restoreHistory } from './history.js';
import { refreshHandover, handoverText } from './handover.js';
import {
  statusReport, fullDiff, checkAndReport, statsReport, resolvePath, relPath, staleSummary,
} from './tracker.js';

const VERSION = '0.1.0';

export const TOOLS = [
  {
    name: 'stale_status',
    description: 'List the files you have read in this session and whether your copy of each is still current, stale, moved or deleted.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stale_check',
    description: 'Check now whether any file you read has changed, and get a short note of what changed. Your copies then count as current.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stale_diff',
    description: 'Full diff for one file: what changed since you read it, or the full version of a change that was shown to you cut short.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File path, absolute or relative to the project.' } },
      required: ['path'],
    },
  },
  {
    name: 'stale_stats',
    description: 'How much context stale-context has saved: notes sent, full re-reads avoided, edits stopped, estimated tokens saved.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stale_forget',
    description: 'Stop tracking a file (for example one you no longer care about).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'plan_add',
    description: 'Record an approach you and the user discussed, as a node in the plan tree. Use "under" for a variation of an existing plan. ' +
      'Log every real option, even ones not chosen, so you can go back to them later without mixing them up.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short name, e.g. "Redis cache".' },
        summary: { type: 'string', description: 'One line on what the approach is.' },
        details: { type: 'string', description: 'Key decisions and specifics that must not get mixed up with other plans.' },
        under: { type: 'string', description: 'Parent plan (id or name) if this is a variation of it.' },
        borrowed_from: { type: 'array', items: { type: 'string' }, description: 'Other plans this one takes ideas from.' },
        choose: { type: 'boolean', description: 'Make it the current plan right away.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'plan_choose',
    description: 'Make a plan the current one: when you pick an approach, or when you go back to an earlier one after another failed. ' +
      'Records why you left the current plan and shows the path to the new one and what was already set aside.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id or name.' },
        leave_as: { type: 'string', enum: ['failed', 'dropped', 'tried'], description: 'What happened to the plan you are leaving: failed if it did not work, dropped if you set it aside, tried otherwise (default tried).' },
        reason: { type: 'string', description: 'Why you are leaving the current plan.' },
      },
      required: ['plan'],
    },
  },
  {
    name: 'plan_update',
    description: 'Change a plan: add details or a note, or set its status (proposed, tried, failed, dropped) with a reason.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string' },
        status: { type: 'string', enum: STATUSES.filter((x) => x !== 'chosen') },
        reason: { type: 'string' },
        note: { type: 'string' },
        details: { type: 'string', description: 'Added to the existing details.' },
        summary: { type: 'string' },
      },
      required: ['plan'],
    },
  },
  {
    name: 'plan_edit',
    description: 'Correct a plan\'s text when it is wrong or out of date: rename it, or replace its summary, details, or the reason it was set aside. Use this when the user asks to fix how a plan is written down.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id or name.' },
        name: { type: 'string', description: 'New name.' },
        summary: { type: 'string', description: 'Replaces the summary.' },
        details: { type: 'string', description: 'Replaces the details.' },
        reason: { type: 'string', description: 'Replaces why it was set aside (failed, dropped or tried plans).' },
      },
      required: ['plan'],
    },
  },
  {
    name: 'plan_tree',
    description: 'Show the plan tree: every approach, its variations, status, and why it was set aside.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plan_show',
    description: 'Full record for one plan: path, details, variations, files changed while current, code checkpoints, history.',
    inputSchema: { type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'] },
  },
  {
    name: 'plan_restore',
    description: 'Bring the code back to a plan\'s git checkpoint. Without confirm it only shows which files would change. ' +
      'Ask the user before confirming. Current files are saved first, and undo: true reverses the last restore. HEAD and the branch are not moved.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string' },
        point: { type: 'string', enum: ['start', 'end'], description: 'start: code when the plan began; end: code when it was left (default end, else start).' },
        history: { type: 'string', description: 'Instead of a plan: a commit id from plan_history, or "start" for the code as it was when tracking began.' },
        confirm: { type: 'boolean' },
        undo: { type: 'boolean', description: 'Go back to the code as it was before the last restore.' },
      },
    },
  },
  {
    name: 'plan_history',
    description: 'What happened in this project before tracking started: goal, work done, decisions, what is in progress and next ' +
      '(from HANDOVER.md, README and TODO) and the git commits, with where tracking began. Read it before planning in a project that was already under way. ' +
      'catch_up: true reads the git history and those files again.',
    inputSchema: { type: 'object', properties: { catch_up: { type: 'boolean' } } },
  },
  {
    name: 'plan_handover',
    description: 'Write HANDOVER.md (if the project has none) or refresh the block stale-context keeps in it. After writing a new one, ' +
      'improve its Goal, Done so far, Decisions, In progress and Next steps sections in plain markdown that any agent can follow, and leave the marked block alone.',
    inputSchema: { type: 'object', properties: {} },
  },
];

/** Plan tools work on the project folder. */
function planDir(cwd) {
  return process.env.CLAUDE_PROJECT_DIR || cwd;
}

/** Run fn on the plan tree; a one-time notice comes first if it had to be restarted. */
function plans(cwd, fn) {
  return withPlans(planDir(cwd), (data) => {
    const note = recoveredNote(data);
    return note + fn(data);
  });
}

function pickSession(cwd) {
  const id = process.env.STALE_CONTEXT_SESSION;
  if (id) return { id, cwd };
  const st = latestSession(cwd);
  return st ? { id: st.sessionId, cwd: st.cwd || cwd } : null;
}

function withSession(cwd, fn) {
  const s = pickSession(cwd);
  if (!s) return 'No session found yet. Files are tracked once you read them with the hooks installed.';
  const cfg = loadConfig(s.cwd);
  return withLock(s.id, () => {
    const state = loadState(s.id, s.cwd);
    const out = fn(state, cfg);
    saveState(state);
    return out;
  });
}

/** Run one tool. Returns text. Throws on bad input. */
export function callTool(name, args = {}, cwd = process.cwd()) {
  switch (name) {
    case 'stale_status':
      return withSession(cwd, (state, cfg) => {
        const rows = statusReport(state, cfg);
        const web = (state.web || []).slice(0, 10).map((w) => `  ${w.url}  (${fmtDate(w.at)} UTC${w.count > 1 ? `, ${w.count} times` : ''})`);
        const webPart = web.length ? ['Read from the web (pages are not watched for changes):', ...web] : [];
        if (!rows.length) return ['No files tracked yet in this session.', ...webPart].join('\n');
        const stale = rows.filter((r) => r.status !== 'current').length;
        const log = staleSummary(state, { keep: 1 });
        const went = (p) => {
          const s = log[p];
          return s ? `, went stale ${s.count === 1 ? 'once' : `${s.count} times`}, last ${fmtDate(s.last)} UTC` : '';
        };
        return [`${rows.length} file(s) tracked, ${stale} not current:`,
          ...rows.map((r) => `  ${r.status.padEnd(14)} ${r.path}  (seen: ${r.seen}${went(r.path)})`), ...webPart].join('\n');
      });
    case 'stale_check':
      return withSession(cwd, (state, cfg) => checkAndReport(state, cfg) || 'Every file you read is still current.');
    case 'stale_diff':
      if (!args.path) throw new Error('path is required');
      return withSession(cwd, (state, cfg) => fullDiff(state, resolvePath(state, args.path), cfg).text);
    case 'stale_stats':
      return withSession(cwd, (state) => {
        const s = statsReport(state);
        return [
          `Files tracked: ${s.filesTracked}`,
          `Changed files reported: ${s.filesReported} (formatting only: ${s.whitespaceOnly}, outside what was read: ${s.outsideRange}, deleted: ${s.deleted}, moved: ${s.moved})`,
          `Git branch switches noticed: ${s.branchSwitches}`,
          `Edits stopped on stale files: ${s.editsBlocked}`,
          `Repeat reads stopped: ${s.readsBlocked}`,
          `Context resets (clear or summary): ${s.resets}`,
          `Note size: about ${s.noteTokens} tokens; full re-reads would have been about ${s.fullRereadTokensAvoided} tokens`,
          `Estimated tokens saved: about ${s.estimatedTokensSaved}`,
        ].join('\n');
      });
    case 'stale_forget':
      if (!args.path) throw new Error('path is required');
      return withSession(cwd, (state) => {
        const abs = resolvePath(state, args.path);
        if (!state.files[abs]) return `${relPath(state, abs)} was not being tracked.`;
        delete state.files[abs];
        return `Stopped tracking ${relPath(state, abs)}.`;
      });
    case 'plan_add':
      return plans(cwd, (data) => {
        const { node, briefing } = addPlan(data, {
          name: args.name, summary: args.summary, details: args.details, under: args.under,
          borrowedFrom: args.borrowed_from || [], choose: !!args.choose,
        });
        return briefing || `Added plan #${node.id} "${node.name}"${node.parent ? ` under #${node.parent}` : ''}.\n\n${treeText(data)}`;
      });
    case 'plan_choose':
      if (!args.plan) throw new Error('plan is required');
      return plans(cwd, (data) => choosePlan(data, args.plan, { leaveAs: args.leave_as || 'tried', reason: args.reason || '' }));
    case 'plan_update':
      if (!args.plan) throw new Error('plan is required');
      return plans(cwd, (data) => {
        const n = updatePlan(data, args.plan, args);
        return `Updated #${n.id} "${n.name}".\n\n${treeText(data)}`;
      });
    case 'plan_edit':
      if (!args.plan) throw new Error('plan is required');
      return plans(cwd, (data) => {
        const { node, changed } = editPlan(data, args.plan, args);
        return changed.length ? `Corrected #${node.id} "${node.name}": ${changed.join(', ')}.\n\n${treeText(data)}` : `Nothing to change on #${node.id} "${node.name}".`;
      });
    case 'plan_tree':
      return plans(cwd, (data) => treeText(data));
    case 'plan_show':
      if (!args.plan) throw new Error('plan is required');
      return plans(cwd, (data) => showText(data, args.plan));
    case 'plan_restore':
      if (args.history && !args.undo) {
        return plans(cwd, (data) => restoreHistory(data, args.history, { confirm: !!args.confirm }));
      }
      if (!args.plan && !args.undo) throw new Error('plan is required (or history, or undo: true)');
      return plans(cwd, (data) => restorePlan(data, args.plan, { point: args.point, confirm: !!args.confirm, undo: !!args.undo }));
    case 'plan_history': {
      const dir = planDir(cwd);
      const cfg = loadConfig(dir);
      return plans(cwd, (data) => {
        const head = args.catch_up || !(data.history && data.history.baseline)
          ? catchUpText(catchUp(data, dir, { commits: cfg.historyCommits }), dir) + '\n\n' : '';
        return head + historyText(data, dir);
      });
    }
    case 'plan_handover': {
      const dir = planDir(cwd);
      return plans(cwd, (data) => handoverText(refreshHandover(data, dir, { create: true }), dir));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Handle one JSON-RPC message. Returns a response object or null. */
export function handleMessage(msg, cwd = process.cwd()) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (id === undefined || id === null) return null; // notification
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'stale-context', version: VERSION },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        const text = callTool(name, (params && params.arguments) || {}, cwd);
        return reply({ content: [{ type: 'text', text }] });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

export function runMcpServer() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const res = handleMessage(msg);
    if (res) process.stdout.write(JSON.stringify(res) + '\n');
  });
}
