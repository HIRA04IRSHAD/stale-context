#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHookCli } from '../src/hook.js';
import { runMcpServer, callTool } from '../src/mcp.js';
import { serveView, writeStory } from '../src/view.js';
import { withPlans, addNote, editPlan } from '../src/plans.js';
import { newHandover } from '../src/handover.js';
import { hooksBlock, setupProject, removeFromProject, installSkill } from '../src/setup.js';
import { catchUpProject } from '../src/history.js';
import { writeViewerRecord, clearViewerRecord, runningViewer, ensureViewer } from '../src/autoview.js';
import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const self = path.join(here, 'stale-context.js');
const [cmd, ...rest] = process.argv.slice(2);

const usage = `stale-context: keep a coding agent from working on outdated copies of files.

Commands:
  hook                 Claude Code hook handler (reads hook JSON on stdin)
  mcp                  Run the MCP server on stdio
  setup [--global]     Turn stale-context on for this project (hooks + MCP server)
  setup --remove       Turn it off again (plan trees and notes are kept)
  catchup              Record where tracking starts, and read git history, HANDOVER.md,
                       README and TODO into the project history (safe to run again)
  history              Show the project history (work done before tracking started)
  handover [--print]   Write HANDOVER.md if there is none, else refresh its stale-context
                       block; --print shows it instead of writing
  install-skill        Install the /stale-context skill for Claude Code
  init                 Print the settings.json hooks block and the MCP add command
  status               Files read in the latest session, whether each is current, and how often each went stale
  check                Check now and print the note the agent would get
  diff <path>          Full diff for one file
  stats                Tokens saved and other counts
  forget <path>        Stop tracking a file
  plans                Show the plan tree for this folder
  plan <name|id>       Show one plan in full
  view [--port N]      Open the plan viewer: prints a link on this computer only
  view --background    Start it in the background with no window, or show where it runs
  view --stop          Stop this project's background viewer
  export [file]        Save the project story (tree, replay, details) as one HTML file
  note [--plan P] <text>  Add your own note to the project, or to plan P (name or id)
  plan-edit <plan> [--name N] [--summary S] [--details D] [--reason R]
                       Correct a plan's text (each given part replaces the old text)`;

switch (cmd) {
  case 'hook':
    await runHookCli();
    break;
  case 'mcp':
    runMcpServer();
    break;
  case 'init':
    console.log('1) Add this to .claude/settings.json (project) or ~/.claude/settings.json (all projects),');
    console.log('   merging with any hooks you already have:\n');
    console.log(JSON.stringify(hooksBlock(self), null, 2));
    console.log('\n2) Add the MCP server (optional, gives the agent the stale_* tools):\n');
    console.log(`   claude mcp add stale-context -- node "${self}" mcp`);
    break;
  case 'setup': {
    const global = rest.includes('--global');
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    try {
      if (rest.includes('--remove')) {
        const { changed } = removeFromProject(dir, { global });
        console.log(changed.length ? `Turned stale-context off. Changed:\n  ${changed.join('\n  ')}` : 'stale-context was not set up here. Nothing changed.');
        console.log('Plan trees and notes are kept.');
      } else {
        const r = setupProject(dir, { bin: self, global });
        console.log(r.changed.length ? `stale-context is on${global ? ' for all projects' : ` for ${dir}`}. Changed:\n  ${r.changed.join('\n  ')}` : 'stale-context was already set up here. Nothing changed.');
        if (global) console.log(`For the stale_* and plan_* tools in every project, also run:\n  claude mcp add --scope user stale-context -- node "${self}" mcp`);
        try {
          console.log('\n' + catchUpProject(dir));
        } catch (err) {
          console.log(`\nCould not read the project history yet (${err.message.split('\n')[0]}). Run \`stale-context catchup\` later.`);
        }
        console.log('\nStart a new Claude Code session (or restart it) so the hooks load.');
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    break;
  }
  case 'install-skill': {
    const file = installSkill({ bin: self, asCommand: rest.includes('--as-command') });
    console.log(`Installed the /stale-context ${rest.includes('--as-command') ? 'command' : 'skill'} at ${file}`);
    console.log('In Claude Code, type /stale-context (start a new session if it does not show yet).');
    break;
  }
  case 'status':
  case 'check':
  case 'stats':
    console.log(callTool(`stale_${cmd}`));
    break;
  case 'diff':
  case 'forget':
    if (!rest[0]) { console.error(`Usage: stale-context ${cmd} <path>`); process.exit(1); }
    console.log(callTool(`stale_${cmd}`, { path: rest[0] }));
    break;
  case 'plans':
    console.log(callTool('plan_tree'));
    break;
  case 'catchup':
  case 'catch-up':
    console.log(catchUpProject(process.env.CLAUDE_PROJECT_DIR || process.cwd()));
    break;
  case 'history':
    console.log(callTool('plan_history'));
    break;
  case 'handover':
    if (rest.includes('--print')) {
      const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
      console.log(withPlans(dir, (d) => newHandover(d, dir)));
    } else {
      console.log(callTool('plan_handover'));
    }
    break;
  case 'plan':
    if (!rest[0]) { console.error('Usage: stale-context plan <name|id>'); process.exit(1); }
    console.log(callTool('plan_show', { plan: rest.join(' ') }));
    break;
  case 'view': {
    const i = rest.indexOf('--port');
    const port = i >= 0 ? Number(rest[i + 1]) : 0;
    if (i >= 0 && !(Number.isInteger(port) && port >= 0 && port < 65536)) { console.error('Usage: stale-context view [--port N] [--background | --stop]'); process.exit(1); }
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    if (rest.includes('--serve-background')) {
      // The background viewer itself, started by `view --background` (see src/autoview.js).
      if (runningViewer(dir)) process.exit(0);
      let srv;
      try {
        srv = await serveView(dir, { port });
      } catch {
        // Its usual port is taken: by this project's viewer that another
        // session just started, or by something else.
        await new Promise((r) => setTimeout(r, 600));
        if (runningViewer(dir)) process.exit(0);
        srv = await serveView(dir, { port: 0 });
      }
      writeViewerRecord(dir, srv.port);
      const stop = () => { clearViewerRecord(dir); process.exit(0); };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      process.on('SIGHUP', stop);
      const idle = Math.max(1, Number(loadConfig(dir).viewerIdleMinutes) || 120) * 60000;
      setInterval(() => { if (Date.now() - srv.server.lastSeen > idle) stop(); }, Math.min(idle, 60000)).unref?.();
      break;
    }
    if (rest.includes('--stop')) {
      const v = runningViewer(dir);
      if (!v) { console.log('No background viewer is running for this project.'); break; }
      try { process.kill(v.pid, 'SIGTERM'); } catch { /* gone already */ }
      for (let k = 0; k < 30 && runningViewer(dir); k++) await new Promise((r) => setTimeout(r, 100));
      console.log(runningViewer(dir) ? `Asked the viewer at ${v.url} to stop, but it is still running (process ${v.pid}).` : `Stopped the viewer at ${v.url}.`);
      break;
    }
    if (rest.includes('--background')) {
      const v = ensureViewer(dir, { viewerPort: port }, { waitMs: 3000 });
      if (!v) { console.error('The viewer did not start. Try `stale-context view` to see why.'); process.exit(1); }
      console.log(`${v.started ? 'Plan viewer started' : 'Plan viewer already running'} at ${v.url}`);
      break;
    }
    const { url } = await serveView(dir, { port });
    console.log(`Plan viewer running at ${url}`);
    console.log('Open it in your browser. It only answers this computer. Press Refresh on the page to see the latest. Press Ctrl+C to stop.');
    break;
  }
  case 'export': {
    const out = writeStory(process.cwd(), rest[0]);
    console.log(`Saved the project story to ${out}`);
    break;
  }
  case 'note': {
    const i = rest.indexOf('--plan');
    const plan = i >= 0 ? rest[i + 1] : null;
    const text = (i >= 0 ? rest.filter((_, k) => k !== i && k !== i + 1) : rest).join(' ');
    if (!text.trim() || (i >= 0 && !plan)) { console.error('Usage: stale-context note [--plan <name|id>] <text>'); process.exit(1); }
    try {
      const n = withPlans(process.env.CLAUDE_PROJECT_DIR || process.cwd(), (d) => addNote(d, { plan, text }));
      console.log(`Saved note #${n.id}${n.plan != null ? ` on plan #${n.plan}` : ' on the project'}.`);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    break;
  }
  case 'plan-edit':
  case 'rename': {
    // stale-context plan-edit 3 --name "Queue with retries" --summary "..."
    // stale-context rename 3 New name
    const opts = {};
    let plan = null;
    const words = [];
    if (cmd === 'rename') {
      plan = rest[0];
      opts.name = rest.slice(1).join(' ');
    } else {
      for (let k = 0; k < rest.length; k++) {
        const m = /^--(name|summary|details|reason)$/.exec(rest[k]);
        if (m) { opts[m[1]] = rest[k + 1] ?? ''; k++; } else words.push(rest[k]);
      }
      plan = words.join(' ');
    }
    if (!plan || !Object.keys(opts).length || (cmd === 'rename' && !opts.name.trim())) {
      console.error('Usage: stale-context plan-edit <name|id> [--name N] [--summary S] [--details D] [--reason R]\n       stale-context rename <name|id> <new name>');
      process.exit(1);
    }
    try {
      const { node, changed } = withPlans(process.env.CLAUDE_PROJECT_DIR || process.cwd(), (d) => editPlan(d, plan, opts));
      console.log(changed.length ? `Corrected #${node.id} "${node.name}": ${changed.join(', ')}.` : `Nothing to change on #${node.id} "${node.name}".`);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    break;
  }
  default:
    console.log(usage);
}
