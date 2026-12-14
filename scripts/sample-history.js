// Made-up project history for the sample story and the demo: a shop whose
// search work began before stale-context was added.
export function sampleHistory(startAt) {
  const day = 86400000;
  const c = (sha, daysBefore, subject, files, ins, del) => ({
    sha: sha.padEnd(40, '0'), at: startAt - daysBefore * day, subject, files, ins, del, before: daysBefore > 0,
  });
  return {
    baseline: { at: startAt, files: 84, truncated: false, git: true, checkpoint: { commit: '4f1c2a9e'.padEnd(40, '0'), ref: 'refs/stale-context/tracking-start', branch: 'main', at: startAt } },
    commits: [
      c('7d2e91ab', -0.01, 'Add search index migration', 2, 31, 4),
      c('4f1c2a9e', 0.2, 'Search endpoint returns paged results', 3, 88, 12),
      c('b81f0c44', 1.1, 'Product filters: price and category', 4, 140, 22),
      c('2ac9d713', 2.3, 'Basic product search with LIKE', 3, 64, 3),
      c('e05b7f26', 4.0, 'Checkout with test payments', 7, 410, 35),
      c('91c4aa08', 6.2, 'Cart stored in the session', 5, 190, 8),
      c('5f3d2e10', 8.5, 'Product list and detail pages', 9, 520, 0),
      c('0b7a6c55', 9.0, 'Project setup: Express, Postgres, tests', 14, 610, 0),
    ],
    summary: {
      title: 'Shop search',
      goal: 'A small online shop for hand-made cards. Search should feel instant: under 100 ms before the demo on Friday.',
      done: ['Product list and detail pages', 'Cart and checkout with test payments', 'Search with price and category filters'],
      decisions: ['Postgres stays the only database (school server)', 'No paid services'],
      inProgress: ['Making product search fast'],
      next: ['Speed up search to under 100 ms', 'Add search suggestions', 'Deploy to the school server'],
      sources: ['HANDOVER.md', 'README.md'],
    },
    caughtUpAt: startAt,
  };
}
