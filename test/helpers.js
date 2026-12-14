import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep tests from finding a git repo above the temp folder (for example a home
// folder that is itself a repo): neither git nor findGitDir looks at or above it.
process.env.GIT_CEILING_DIRECTORIES = os.tmpdir();
// Tests do not start background viewers unless a test turns this back on.
process.env.STALE_CONTEXT_AUTOVIEW = '0';

/**
 * Whether this computer lets us make symlinks. Windows only allows it with
 * Developer Mode on or as administrator; elsewhere it is always true.
 */
export const canSymlink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-link-'));
  try {
    fs.writeFileSync(path.join(dir, 't'), '');
    fs.symlinkSync('t', path.join(dir, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

export const NO_SYMLINKS = 'this computer does not allow creating symlinks (on Windows, turn on Developer Mode or run as administrator)';

/** Fresh temp home + project folder. Sets STALE_CONTEXT_HOME. */
export function sandbox(config) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  process.env.STALE_CONTEXT_HOME = home;
  if (config) fs.writeFileSync(path.join(proj, '.stale-context.json'), JSON.stringify(config));
  const file = (rel, text) => {
    const p = path.join(proj, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (text !== undefined) {
      fs.writeFileSync(p, text);
      // Make sure mtime moves even on coarse clocks.
      const t = new Date(Date.now() + Math.floor(Math.random() * 100000));
      fs.utimesSync(p, t, t);
    }
    return p;
  };
  return { base, home, proj, file };
}

export function lines(n, fn = (i) => `line ${i}`) {
  return Array.from({ length: n }, (_, i) => fn(i + 1)).join('\n') + '\n';
}
