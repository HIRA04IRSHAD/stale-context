import fs from 'node:fs';
import path from 'node:path';

// Folders the search must not walk up into, from GIT_CEILING_DIRECTORIES,
// the same setting git itself honours (so we never pick a repo git would not).
function ceilings() {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return [];
  const norm = (p) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return raw.split(path.delimiter).filter(Boolean).map(norm);
}

/** Find the git directory for `start` by walking up. Handles worktrees (.git file). */
export function findGitDir(start) {
  let dir = path.resolve(start || '.');
  const stop = ceilings();
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  for (;;) {
    const dotgit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotgit);
      if (st.isDirectory()) return { root: dir, gitDir: dotgit };
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
        if (m) return { root: dir, gitDir: path.resolve(dir, m[1].trim()) };
      }
    } catch {
      // keep walking
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    // Like git: never walk up into a ceiling folder (or past it).
    if (stop.includes(key(up))) return null;
    dir = up;
  }
}

/** Current branch name, or "detached at <sha7>", or null if not a repo. */
export function currentHead(start) {
  const g = findGitDir(start);
  if (!g) return null;
  try {
    const head = fs.readFileSync(path.join(g.gitDir, 'HEAD'), 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (m) return { root: g.root, head: m[1] };
    return { root: g.root, head: `detached at ${head.slice(0, 7)}` };
  } catch {
    return null;
  }
}
