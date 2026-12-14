#!/usr/bin/env node
// Builds docs/sample-story.html: a project story with made-up demo data
// (speeding up a shop's product search), to show what the viewer looks like.
// Run: node scripts/sample-story.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-sample-'));
const proj = path.join(tmp, 'shop-search');
fs.mkdirSync(proj);
process.env.STALE_CONTEXT_HOME = path.join(tmp, 'home');
delete process.env.CLAUDE_PROJECT_DIR;

const { emptyTree, addPlan, choosePlan, updatePlan, addNote, savePlans } = await import('../src/plans.js');
const { pageHtml, viewData } = await import('../src/view.js');
const { sampleHistory } = await import('./sample-history.js');

// A clock that moves forward a few minutes per step, starting on a weekday morning.
let clock = Date.UTC(2026, 11, 9, 4, 10);
const realNow = Date.now;
Date.now = () => clock;
const tick = (min) => { clock += min * 60000; };
const noGit = { checkpoints: false };
const cp = (sha, branch = 'main') => ({ commit: sha, branch, at: clock });

const d = emptyTree(proj);
d.history = sampleHistory(clock);
addNote(d, { text: 'Goal: product search under 100 ms before the demo on Friday.' });
tick(1);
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
tick(2);
addNote(d, { plan: 'Redis cache', text: 'Asked IT about opening the Redis port. They said no for the school server.' });
tick(7);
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
tick(2);
addNote(d, { plan: 'LRU plus warm-up on start', text: 'Checked it myself: about 40 ms. Keep the warm-up list under 50 searches.' });
Date.now = realNow;
savePlans(proj, d);

const files = {
  session: { updatedAt: clock },
  rows: [
    { path: 'api/search.js', status: 'current', seen: 'the whole file', size: 4210 },
    { path: 'api/lru.js', status: 'current', seen: 'the whole file', size: 1890 },
    { path: 'scripts/top-searches.js', status: 'stale', seen: 'the whole file', size: 760 },
    { path: 'db/schema.sql', status: 'outside-range', seen: 'lines 1-80', size: 9300 },
    { path: 'api/cache.js', status: 'deleted', seen: 'the whole file', size: 1220 },
    { path: 'README.md', status: 'current', seen: 'lines 1-40', size: 3100 },
  ],
};
const data = viewData(proj, { files });
data.generatedAt = clock;
const out = path.join(here, '..', 'docs', 'sample-story.html');
fs.writeFileSync(out, pageHtml(data, 'story'));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`Wrote ${out}`);
