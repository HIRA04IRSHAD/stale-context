// Run the plan viewer in the background when you ask for it
// (`stale-context view --background`, which /stale-context view uses), so the
// command returns and the page stays up. Nothing starts it by itself.
//
// One viewer per project. It runs as its own small background process on
// 127.0.0.1 with no window, keeps the same port for the project when it can
// (so a bookmark keeps working), writes where it is to
// viewers/<project>.json, and stops by itself after a while with nobody
// using the page.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homeDir } from './config.js';
import { projectKey, planRoot } from './plans.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'stale-context.js');

export function viewersDir() {
  return path.join(homeDir(), 'viewers');
}
export function viewerFile(dir) {
  return path.join(viewersDir(), projectKey(dir) + '.json');
}

/** A port for this project that stays the same from session to session. */
export function stablePort(dir) {
  return 41000 + (parseInt(projectKey(dir).slice(0, 6), 16) % 2000);
}

/** Is the process still there? (Signal 0 only checks; it stops nothing.) */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** The running viewer for this project, or null. Removes a record left by one that stopped. */
export function runningViewer(dir) {
  const f = viewerFile(dir);
  let rec;
  try { rec = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  const ok = rec && Number.isInteger(rec.port) && rec.port > 0 && rec.port < 65536 && alive(rec.pid);
  if (!ok) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } return null; }
  return { pid: rec.pid, port: rec.port, url: `http://127.0.0.1:${rec.port}/`, startedAt: rec.startedAt || null };
}

/** Called by the viewer process once it listens. */
export function writeViewerRecord(dir, port) {
  fs.mkdirSync(viewersDir(), { recursive: true });
  const f = viewerFile(dir);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, dir: planRoot(dir), startedAt: Date.now() }));
  fs.renameSync(tmp, f);
  return f;
}

/** Called by the viewer process as it stops: only removes its own record. */
export function clearViewerRecord(dir) {
  const f = viewerFile(dir);
  try {
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (rec.pid === process.pid) fs.rmSync(f, { force: true });
  } catch { /* gone already */ }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Make sure this project's viewer is running. Starts it in the background if
 * not, and waits a short moment (`waitMs`) for its address.
 * Returns { url, started } or null if it could not start.
 */
export function ensureViewer(dir, cfg, { waitMs = 1500 } = {}) {
  const now = runningViewer(dir);
  if (now) return { url: now.url, started: false };
  const args = [BIN, 'view', '--serve-background', '--port', String(Number(cfg.viewerPort) > 0 ? Number(cfg.viewerPort) : stablePort(dir))];
  try {
    const child = spawn(process.execPath, args, {
      cwd: planRoot(dir),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, CLAUDE_PROJECT_DIR: planRoot(dir) },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    return null;
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    sleep(50);
    const v = runningViewer(dir);
    if (v) return { url: v.url, started: true };
  }
  return null;
}
