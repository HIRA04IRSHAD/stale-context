// Code checkpoints for the plan tree, stored as git commits under
// refs/stale-context/. Taking one never touches the working tree, the index,
// HEAD or the branch: files are copied into a throwaway index.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findGitDir } from './git.js';

const IDENT = {
  GIT_AUTHOR_NAME: 'stale-context',
  GIT_AUTHOR_EMAIL: 'stale-context@localhost',
  GIT_COMMITTER_NAME: 'stale-context',
  GIT_COMMITTER_EMAIL: 'stale-context@localhost',
};

function git(root, args, { env = {}, input, buffer = false } = {}) {
  const out = execFileSync('git', args, {
    cwd: root,
    env: { ...process.env, ...env },
    input,
    timeout: 20000,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true, // no console window flashing up on Windows
  });
  return buffer ? out : out.toString('utf8').trim();
}

export function repoRoot(cwd) {
  const g = findGitDir(cwd);
  if (!g) return null;
  try {
    return git(g.root, ['rev-parse', '--show-toplevel']);
  } catch {
    return null;
  }
}

/** Snapshot every file git would see (tracked + untracked, minus ignored). */
export function takeCheckpoint(cwd, refName, message) {
  const root = repoRoot(cwd);
  if (!root) return null;
  const tmpIndex = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-ctx-idx-')), 'index');
  const env = { GIT_INDEX_FILE: tmpIndex, ...IDENT };
  try {
    let head = null;
    try { head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']); } catch { head = null; }
    // Start from a copy of the real index: git then only re-reads files
    // whose stat info changed, instead of hashing the whole project.
    let seeded = false;
    try {
      const real = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index']));
      fs.copyFileSync(real, tmpIndex);
      seeded = true;
    } catch { /* no index yet, or locked */ }
    if (!seeded && head) git(root, ['read-tree', head], { env });
    git(root, ['add', '-A', '--', '.'], { env });
    const tree = git(root, ['write-tree'], { env });
    const args = ['commit-tree', tree, '-m', message];
    if (head) args.splice(2, 0, '-p', head);
    const commit = git(root, args, { env });
    git(root, ['update-ref', `refs/stale-context/${refName}`, commit]);
    let branch = null;
    try { branch = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']); } catch { branch = null; }
    return { commit, ref: `refs/stale-context/${refName}`, head, branch, at: Date.now() };
  } finally {
    fs.rmSync(path.dirname(tmpIndex), { recursive: true, force: true });
  }
}

/**
 * Files that differ between two commits, with the target's mode and blob:
 * [{ status: 'A'|'M'|'D'|'T', path, mode, sha }].
 */
export function changesBetween(cwd, from, to) {
  const root = repoRoot(cwd);
  const raw = git(root, ['diff', '--raw', '--no-renames', '--no-abbrev', '-z', from, to]);
  const parts = raw.split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].replace(/^:/, '').split(' ');
    if (meta.length < 5) continue;
    out.push({ status: meta[4][0], path: parts[i + 1], mode: meta[1], sha: meta[3] });
  }
  return out;
}

function treePaths(root, commit) {
  const raw = git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit]);
  return new Set(raw.split('\0').filter(Boolean));
}

/** Read many blobs in one git process. Returns Map sha -> Buffer. */
function readBlobs(root, shas) {
  const out = new Map();
  const want = [...new Set(shas)];
  if (!want.length) return out;
  const buf = git(root, ['cat-file', '--batch'], { input: want.join('\n') + '\n', buffer: true });
  let pos = 0;
  for (const sha of want) {
    const nl = buf.indexOf(10, pos);
    const header = buf.subarray(pos, nl).toString('utf8').split(' ');
    if (header[1] === 'missing' || header.length < 3) throw new Error(`The checkpoint is missing a file (${sha.slice(0, 8)}).`);
    const size = Number(header[2]);
    out.set(sha, buf.subarray(nl + 1, nl + 1 + size));
    pos = nl + 1 + size + 1;
  }
  return out;
}

function lexists(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

function isEmptyDir(p) {
  try { return fs.readdirSync(p).length === 0; } catch { return false; }
}

/**
 * Work out what a restore must do before doing any of it: which files to
 * remove and write, which submodules to leave alone, and which files on disk
 * stand in the way but are not in the safety checkpoint (ignored files, or
 * folders that only hold ignored files). Those get moved to a backup folder,
 * never overwritten.
 */
function planRestore(root, changes, saved) {
  const deletes = changes.filter((c) => c.status === 'D').map((c) => c.path);
  const writes = [];
  const skipped = [];
  for (const c of changes) {
    if (c.status === 'D') continue;
    if (c.mode === '160000') skipped.push(c.path); // submodule: not ours to change
    else writes.push(c);
  }
  const deleting = new Set(deletes);
  const backup = new Set();
  const consider = (rel) => {
    const st = lexists(path.join(root, rel));
    if (!st) return;
    if (st.isDirectory()) {
      // A folder where a file must go. Fine if everything in it is saved
      // and being removed; otherwise keep the whole folder.
      const inside = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
          const r = path.posix.join(d, e.name);
          if (e.isDirectory()) walk(r);
          else inside.push(r);
        }
      };
      try { walk(rel); } catch { /* unreadable */ }
      if (inside.some((r) => !deleting.has(r))) backup.add(rel);
    } else if (!saved.has(rel)) {
      backup.add(rel);
    }
  };
  for (const w of writes) {
    consider(w.path);
    const segs = w.path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const anc = segs.slice(0, i).join('/');
      const st = lexists(path.join(root, anc));
      if (st && !st.isDirectory() && !deleting.has(anc)) consider(anc);
    }
  }
  // Do not back up something inside a folder that is backed up whole.
  const list = [...backup].sort();
  const top = list.filter((p) => !list.some((q) => q !== p && p.startsWith(q + '/')));
  return { deletes, writes, skipped, backup: top };
}

function gitDirOf(root) {
  return path.resolve(root, git(root, ['rev-parse', '--git-dir']));
}

function moveTo(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function pruneEmptyParents(root, rel) {
  let d = path.dirname(rel);
  while (d && d !== '.' && isEmptyDir(path.join(root, d))) {
    fs.rmdirSync(path.join(root, d));
    d = path.dirname(d);
  }
}

/**
 * Make the working tree match checkpoint `target`. First saves the current
 * files as a safety checkpoint (onSafety is told at once, so an undo is
 * possible even if the restore stops part way). Files on disk that the
 * safety checkpoint cannot hold (ignored files) are moved to a backup
 * folder instead of being overwritten. Leaves HEAD, the branch and the
 * index alone. With dryRun, only says what would change.
 */
export function restoreCheckpoint(cwd, target, { dryRun = true, safetyName, onSafety } = {}) {
  const root = repoRoot(cwd);
  if (!root) throw new Error('This project is not a git repository, so there is no code checkpoint to restore.');
  try { git(root, ['cat-file', '-e', `${target}^{commit}`]); } catch {
    throw new Error('That checkpoint is no longer in the repository.');
  }
  const safety = takeCheckpoint(root, safetyName || `safety-${Date.now()}`, 'stale-context safety checkpoint before restore');
  const changes = changesBetween(root, safety.commit, target);
  const plan = planRestore(root, changes, treePaths(root, safety.commit));
  if (dryRun) {
    // A dry run should not leave a safety ref behind.
    git(root, ['update-ref', '-d', safety.ref]);
    return { root, changes, plan, safety: null, backupDir: null };
  }
  if (onSafety) onSafety(safety);
  // Read everything first: if the checkpoint is damaged, nothing changes.
  const blobs = readBlobs(root, plan.writes.map((w) => w.sha));
  let backupDir = null;
  let done = 0;
  const plainLinks = [];
  try {
    if (plan.backup.length) {
      backupDir = path.join(gitDirOf(root), 'stale-context-backup', String(safety.at));
      for (const rel of plan.backup) moveTo(path.join(root, rel), path.join(backupDir, rel));
    }
    for (const rel of [...plan.deletes].sort((a, b) => b.length - a.length)) {
      fs.rmSync(path.join(root, rel), { force: true });
      pruneEmptyParents(root, rel);
      done++;
    }
    for (const w of plan.writes) {
      const abs = path.join(root, w.path);
      const segs = w.path.split('/');
      for (let i = 1; i < segs.length; i++) {
        const anc = path.join(root, ...segs.slice(0, i));
        const st = lexists(anc);
        if (st && !st.isDirectory()) fs.rmSync(anc, { force: true }); // saved in the safety checkpoint
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const st = lexists(abs);
      if (st && st.isDirectory()) fs.rmSync(abs, { recursive: true, force: true }); // only saved or deleted files left in it
      else if (st && (st.isSymbolicLink() || w.mode === '120000')) fs.rmSync(abs, { force: true });
      const data = blobs.get(w.sha);
      if (w.mode === '120000') {
        try {
          fs.symlinkSync(data.toString('utf8'), abs);
        } catch (err) {
          // Windows only allows symlinks with Developer Mode on or as
          // administrator. Do what git does there: a plain file holding the
          // link's target, rather than stopping the restore part way.
          if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(err.code)) throw err;
          fs.writeFileSync(abs, data);
          plainLinks.push(w.path);
        }
      } else {
        fs.writeFileSync(abs, data);
        fs.chmodSync(abs, w.mode === '100755' ? 0o755 : 0o644);
      }
      done++;
    }
  } catch (err) {
    const e = new Error(`The restore stopped after ${done} of ${plan.deletes.length + plan.writes.length} file changes ` +
      `(${String(err.message || err).split('\n')[0]}). Your files from before are saved in ${safety.ref}` +
      (backupDir ? `, and files git ignores were moved to ${backupDir}` : '') + '.');
    e.partial = true;
    throw e;
  }
  return { root, changes, plan, safety, backupDir, plainLinks };
}

/** After an undo, put files from a restore's backup folder back where they were, if that spot is free. */
export function returnBackups(root, backupDir) {
  const back = [];
  const left = [];
  if (!backupDir || !fs.existsSync(backupDir)) return { back, left };
  for (const e of fs.readdirSync(backupDir, { recursive: true, withFileTypes: true })) {
    if (e.isDirectory()) continue;
    const abs = path.join(e.parentPath || e.path, e.name);
    const rel = path.relative(backupDir, abs);
    const dest = path.join(root, rel);
    if (lexists(dest)) { left.push(rel); continue; }
    moveTo(abs, dest);
    back.push(rel);
  }
  if (!left.length) fs.rmSync(backupDir, { recursive: true, force: true });
  return { back, left };
}
