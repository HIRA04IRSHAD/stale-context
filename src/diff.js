// Line diff (Myers O(ND)) plus helpers to turn it into compact unified hunks.

/** Split text into lines without the trailing newline characters. */
export function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Returns a list of ops: { t: '=', a, b } | { t: '-', a } | { t: '+', b }
 * where a / b are 0-based line indexes into oldLines / newLines.
 * Returns null if the edit distance is larger than maxD (caller falls back
 * to treating the changed middle as one block).
 */
export function diffLines(oldLines, newLines, { maxD = 2000, key = (s) => s } = {}) {
  const ka = oldLines.map(key);
  const kb = newLines.map(key);
  // Trim common prefix and suffix: cheap, and keeps Myers small.
  let pre = 0;
  while (pre < ka.length && pre < kb.length && ka[pre] === kb[pre]) pre++;
  let suf = 0;
  while (
    suf < ka.length - pre &&
    suf < kb.length - pre &&
    ka[ka.length - 1 - suf] === kb[kb.length - 1 - suf]
  ) suf++;

  const a = ka.slice(pre, ka.length - suf);
  const b = kb.slice(pre, kb.length - suf);
  let mid = myers(a, b, maxD);
  if (mid === null) {
    // Too different: delete the whole middle, insert the new middle.
    mid = [];
    for (let i = 0; i < a.length; i++) mid.push({ t: '-', a: i });
    for (let j = 0; j < b.length; j++) mid.push({ t: '+', b: j });
  }

  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ t: '=', a: i, b: i });
  for (const op of mid) {
    if (op.t === '=') ops.push({ t: '=', a: op.a + pre, b: op.b + pre });
    else if (op.t === '-') ops.push({ t: '-', a: op.a + pre });
    else ops.push({ t: '+', b: op.b + pre });
  }
  const oa = ka.length - suf;
  const ob = kb.length - suf;
  for (let i = 0; i < suf; i++) ops.push({ t: '=', a: oa + i, b: ob + i });
  return ops;
}

function myers(a, b, maxD) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  v[off + 1] = 0;
  const trace = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    if (d > maxD) return null;
    // Snapshot of v for k in [-(d+1), d+1] before this step.
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break outer; }
    }
  }
  // Backtrack.
  const rev = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const snap = trace[d];
    const get = (k) => snap[k + d + 1];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && get(k - 1) < get(k + 1))) prevK = k + 1;
    else prevK = k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ t: '=', a: x - 1, b: y - 1 });
      x--; y--;
    }
    if (d > 0) {
      if (x === prevX) rev.push({ t: '+', b: prevY });
      else rev.push({ t: '-', a: prevX });
    }
    x = prevX;
    y = prevY;
  }
  return rev.reverse();
}

/** True if the ops contain any change. */
export function hasChanges(ops) {
  return ops.some((o) => o.t !== '=');
}

/**
 * Group ops into hunks with `context` unchanged lines around each change.
 * Each hunk: { aStart, aLen, bStart, bLen, lines: [{t, text}] } (1-based starts).
 */
export function buildHunks(ops, oldLines, newLines, context = 2) {
  const changeIdx = [];
  ops.forEach((o, i) => { if (o.t !== '=') changeIdx.push(i); });
  if (changeIdx.length === 0) return [];

  // Merge change positions into ranges of op indexes including context.
  const ranges = [];
  for (const i of changeIdx) {
    const lo = Math.max(0, i - context);
    const hi = Math.min(ops.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else ranges.push([lo, hi]);
  }

  return ranges.map(([lo, hi]) => {
    const lines = [];
    let aStart = null;
    let bStart = null;
    let aLen = 0;
    let bLen = 0;
    // Position of the hunk in each file: find first a / b index at or after lo.
    for (let i = lo; i <= hi; i++) {
      const o = ops[i];
      if (o.t === '=') {
        lines.push({ t: ' ', text: newLines[o.b] });
        aLen++; bLen++;
      } else if (o.t === '-') {
        lines.push({ t: '-', text: oldLines[o.a] });
        aLen++;
      } else {
        lines.push({ t: '+', text: newLines[o.b] });
        bLen++;
      }
    }
    aStart = posInA(ops, lo);
    bStart = posInB(ops, lo);
    return { aStart, aLen, bStart, bLen, lines };
  });
}

// 1-based line number in the old file where op index i sits.
function posInA(ops, i) {
  for (let j = i; j < ops.length; j++) if (ops[j].t !== '+') return ops[j].a + 1;
  for (let j = i - 1; j >= 0; j--) if (ops[j].t !== '+') return ops[j].a + 2;
  return 1;
}
function posInB(ops, i) {
  for (let j = i; j < ops.length; j++) if (ops[j].t !== '-') return ops[j].b + 1;
  for (let j = i - 1; j >= 0; j--) if (ops[j].t !== '-') return ops[j].b + 2;
  return 1;
}

/** Format hunks as unified diff text. */
export function formatHunks(hunks) {
  const out = [];
  for (const h of hunks) {
    out.push(`@@ -${h.aStart},${h.aLen} +${h.bStart},${h.bLen} @@`);
    for (const l of h.lines) out.push(l.t + l.text);
  }
  return out;
}

/** Old line numbers (1-based) that were deleted or replaced. */
export function changedOldLines(ops) {
  const set = [];
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (o.t === '-') set.push(o.a + 1);
    else if (o.t === '+') {
      // An insertion "touches" the old line just before it.
      const before = posInA(ops, i) - 1;
      set.push(Math.max(1, before));
    }
  }
  return set;
}

/**
 * Map an inclusive 1-based line range in the old file to the new file.
 * Uses surviving (unchanged) lines as anchors; returns null if every line
 * of the range was removed.
 */
export function mapRange(ops, start, end) {
  let ns = null;
  let ne = null;
  for (const o of ops) {
    if (o.t !== '=') continue;
    const a = o.a + 1;
    if (a < start) continue;
    if (a > end) break;
    if (ns === null) ns = o.b + 1;
    ne = o.b + 1;
  }
  if (ns === null) return null;
  return [ns, ne];
}

/** 1-based new line numbers that were added. */
export function addedNewLines(ops) {
  const out = [];
  for (const o of ops) if (o.t === '+') out.push(o.b + 1);
  return out;
}

/** Count of added and removed lines. */
export function stats(ops) {
  let add = 0;
  let del = 0;
  for (const o of ops) { if (o.t === '+') add++; else if (o.t === '-') del++; }
  return { add, del };
}
