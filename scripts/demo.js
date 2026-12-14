#!/usr/bin/env node
// Live demo of the plan viewer with made-up data (speeding up a shop's product search).
// Run from the stale-context folder:  node scripts/demo.js
// It keeps its data in ./demo-data, opens the viewer on this computer only,
// and adds one more plan after 20 seconds so you can watch the page update.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'demo-data');
fs.rmSync(root, { recursive: true, force: true });
const proj = path.join(root, 'shop-search');
fs.mkdirSync(proj, { recursive: true });
process.env.STALE_CONTEXT_HOME = path.join(root, 'home');
delete process.env.CLAUDE_PROJECT_DIR;

const { emptyTree, addPlan, choosePlan, updatePlan, savePlans, loadPlans } = await import('../src/plans.js');
const { serveView } = await import('../src/view.js');
const { sampleHistory } = await import('./sample-history.js');

let clock = Date.now() - 2 * 3600000;
const realNow = Date.now;
Date.now = () => clock;
const tick = (min) => { clock += min * 60000; };
const noGit = { checkpoints: false };
const cp = (sha, branch = 'main') => ({ commit: sha, branch, at: clock });

const d = emptyTree(proj);
d.history = sampleHistory(Date.now() - 3600000);
addPlan(d, { name: 'Redis cache', summary: 'Cache search results in Redis for 10 minutes', details: 'Key: query + filters\nInvalidate on product update' });
tick(2);
addPlan(d, { name: 'Postgres full-text index', summary: 'GIN index on name and description', details: 'to_tsvector on name || description' });
tick(1);
addPlan(d, { name: 'Elasticsearch', summary: 'Separate search service' });
tick(3);
choosePlan(d, 'Redis cache', {}, noGit);
const redis = d.nodes.find((n) => n.name === 'Redis cache');
redis.checkpoints.start = cp('4f1c2a9e');
redis.files.push('api/search.js', 'api/cache.js', 'docker-compose.yml');
tick(18);
addPlan(d, { name: 'Redis with 5 min TTL', under: 'Redis cache', summary: 'Shorter expiry so prices stay fresh' });
tick(6);
updatePlan(d, 'Redis with 5 min TTL', { note: 'Same Redis server needed as the parent plan' });
tick(4);
updatePlan(d, 'Elasticsearch', { status: 'dropped', reason: 'Too heavy to run for a small shop' });
tick(9);
redis.checkpoints.end = cp('9b07d3e1');
choosePlan(d, 'Postgres full-text index', { leaveAs: 'failed', reason: 'The school server blocks the Redis port' }, noGit);
updatePlan(d, 'Redis with 5 min TTL', { status: 'dropped', reason: 'Needs Redis too' });
const pg = d.nodes.find((n) => n.name === 'Postgres full-text index');
pg.checkpoints.start = cp('9b07d3e1');
pg.files.push('db/migrations/004_search_index.sql', 'api/search.js');
tick(25);
addPlan(d, { name: 'In-memory LRU cache', summary: 'Keep the last 500 searches in memory', details: 'lru-cache, max 500, ttl 5 min\nKey design borrowed from the Redis plan', borrowedFrom: ['Redis cache'] });
tick(5);
pg.checkpoints.end = cp('c3d58f20');
choosePlan(d, 'In-memory LRU cache', { leaveAs: 'tried', reason: 'Faster, but long queries still take 1.2 s' }, noGit);
const lru = d.nodes.find((n) => n.name === 'In-memory LRU cache');
lru.checkpoints.start = cp('c3d58f20');
lru.files.push('api/search.js', 'api/lru.js', 'test/search.test.js');
tick(14);
addPlan(d, { name: 'LRU plus warm-up on start', under: 'In-memory LRU cache', summary: 'Fill the cache with the 50 most common searches at boot' });
tick(3);
lru.checkpoints.end = cp('e81a44b7');
choosePlan(d, 'LRU plus warm-up on start', { leaveAs: 'tried', reason: 'Works; first searches after a restart were slow' }, noGit);
const warm = d.nodes.find((n) => n.name === 'LRU plus warm-up on start');
warm.checkpoints.start = cp('e81a44b7');
warm.files.push('api/lru.js', 'scripts/top-searches.js');
tick(11);
updatePlan(d, 'LRU plus warm-up on start', { note: 'Search now 40 ms on average, all tests pass' });
savePlans(proj, d);

// A few files the "agent" read, then changed from outside, so the files
// table has a stale log to show. Uses the real tracker on real files.
const { newState, saveState } = await import('../src/store.js');
const { recordRead, checkAndReport } = await import('../src/tracker.js');
const { loadConfig } = await import('../src/config.js');
const cfg = loadConfig(proj);
const put = (rel, text) => { const p = path.join(proj, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const lines = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} line ${i + 1}`).join('\n') + '\n';
const st = newState('demo-session', proj);
const search = put('api/search.js', lines(40, 'search'));
const lruFile = put('api/lru.js', lines(20, 'lru'));
const top = put('scripts/top-searches.js', lines(12, 'top'));
put('README.md', '# Shop search\n');
for (const p of [search, lruFile, top, path.join(proj, 'README.md')]) recordRead(st, p, {}, cfg);
tick(9);
fs.writeFileSync(search, lines(40, 'search') + '// cache hit counter\n');
checkAndReport(st, cfg);
tick(14);
fs.writeFileSync(search, lines(38, 'search') + '// warm-up list\n');
checkAndReport(st, cfg);
tick(6);
fs.writeFileSync(top, lines(12, 'top').replace('line 3', 'line three'));
saveState(st);
Date.now = realNow;

const port = Number(process.argv[2]) || 0;
const { url } = await serveView(proj, { port });
console.log(`Demo plan viewer running at ${url}`);
console.log('Open it in your browser. In 20 seconds a new plan is added: press Refresh on the page to see it. Press Ctrl+C to stop.');
setTimeout(() => {
  const t = loadPlans(proj);
  addPlan(t, { name: 'Search suggestions as you type', under: 'LRU plus warm-up on start', summary: 'Reuse the warm cache to suggest searches' });
  savePlans(proj, t);
  console.log('Added a new plan: press Refresh on the page to see it.');
}, 20000);
