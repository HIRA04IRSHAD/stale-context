// Made-up "files the agent read" rows for the sample story, with a record of
// when each file went stale. Used by scripts/sample-story.js.
const min = 60000;

function ev(at, type, how, added, removed, to) {
  const e = { at, type, how };
  if (added != null) { e.added = added; e.removed = removed; }
  if (to) e.to = to;
  return e;
}

function log(events) {
  const sorted = events.slice().sort((a, b) => b.at - a.at);
  return { count: sorted.length, last: sorted.length ? sorted[0].at : null, events: sorted };
}

export function sampleFiles(clock) {
  const t = (m) => clock - m * min;
  const never = { count: 0, last: null, events: [] };
  const rows = [
    { path: 'api/search.js', status: 'current', seen: 'the whole file', size: 4210,
      stale: log([ev(t(95), 'modified', 'warned', 6, 2), ev(t(52), 'modified', 'reread', 1, 1), ev(t(18), 'modified', 'edit-stopped', 3, 0)]) },
    { path: 'api/lru.js', status: 'current', seen: 'the whole file', size: 1890, stale: never },
    { path: 'scripts/top-searches.js', status: 'stale', seen: 'the whole file', size: 760,
      stale: log([ev(t(40), 'whitespace', 'warned', 2, 2)]) },
    { path: 'db/schema.sql', status: 'outside-range', seen: 'lines 1-80', size: 9300,
      stale: log([ev(t(70), 'outside-range', 'warned', 12, 0)]) },
    { path: 'api/cache.js', status: 'deleted', seen: 'the whole file', size: 1220, stale: never },
    { path: 'README.md', status: 'current', seen: 'lines 1-40', size: 3100, stale: never },
    { path: 'config/search.json', status: 'unwatched', seen: '', size: null,
      stale: log([ev(t(110), 'moved', 'warned', null, null, 'config/search.prod.json')]) },
  ];
  const staleTotal = rows.reduce((n, r) => n + r.stale.count, 0);
  return { session: { updatedAt: clock }, rows, staleTotal };
}
