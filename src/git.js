import fs from 'node:fs';
import path from 'node:path';

/** Find the git directory for `start` by walking up. Handles worktrees (.git file). */
export function findGitDir(start) {
  let dir = path.resolve(start || '.');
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
