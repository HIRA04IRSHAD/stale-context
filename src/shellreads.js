// Files an agent reads through a shell command (Bash or PowerShell), so they
// are watched like files read with the Read tool.
//
// This only looks at the command text. It is careful on purpose: a file
// counts as read only when its contents went to the agent (the last command
// of a pipeline, output not sent to a file), the name is plain (no $VAR,
// globs or command substitution), and the command is one that prints files.

import path from 'node:path';

const WHOLE = new Set(['cat', 'bat', 'batcat', 'nl', 'less', 'more', 'type', 'get-content', 'gc', 'tac']);
const SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'select-string', 'sls', 'findstr']);
const HEAD = new Set(['head']);
const TAIL = new Set(['tail']);
const CD = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);
// Words that run the next word as the command.
const WRAPPERS = new Set(['sudo', 'command', 'nohup', 'time', 'exec', 'env']);

// Options that take a value, per command (so the value is not a file name).
const VALUE_OPTS = {
  grep: ['-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file', '--max-count', '--context', '--after-context', '--before-context', '--include', '--exclude', '--exclude-dir', '--color', '--colour', '--label', '-d', '-D', '--directories', '--devices', '--binary-files'],
  rg: ['-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '--glob', '--iglob', '--type', '--type-not', '--regexp', '--file', '--max-count', '--context', '--after-context', '--before-context', '--color', '--colors', '-j', '--threads', '-M', '--max-columns', '--max-depth', '-E', '--encoding', '-r', '--replace', '--sort', '--sortr'],
  ag: ['-A', '-B', '-C', '-G', '-m', '--depth', '--file-search-regex', '--ignore'],
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '--lines', '--bytes', '-s', '--sleep-interval', '--pid'],
  bat: ['-l', '--language', '-r', '--line-range', '--style', '--theme', '-H', '--highlight-line', '--tabs', '--wrap', '--paging', '-m', '--map-syntax'],
  nl: ['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'],
  'get-content': ['-totalcount', '-head', '-first', '-tail', '-last', '-encoding', '-delimiter', '-readcount', '-stream', '-filter', '-include', '-exclude'],
  'select-string': ['-pattern', '-encoding', '-context', '-include', '-exclude'],
  findstr: [],
};
VALUE_OPTS.egrep = VALUE_OPTS.grep;
VALUE_OPTS.fgrep = VALUE_OPTS.grep;
VALUE_OPTS.batcat = VALUE_OPTS.bat;
VALUE_OPTS.gc = VALUE_OPTS['get-content'];
VALUE_OPTS.type = VALUE_OPTS['get-content'];
VALUE_OPTS.sls = VALUE_OPTS['select-string'];

/**
 * Split a command line into pipelines of simple commands, each a list of
 * words. `ps` turns off backslash escapes (PowerShell paths use \).
 * Returns null when the command is too tricky to read safely.
 */
export function splitCommand(cmd, { ps = false } = {}) {
  if (typeof cmd !== 'string' || cmd.length > 20000) return null;
  const pipelines = [];
  let pipeline = [];
  let words = [];
  let word = '';
  let has = false; // the current word has started (it may be "")
  let plain = true; // the current word has no $, glob or substitution
  let redirect = false; // this simple command sends its output to a file
  const endWord = () => {
    if (has) words.push(plain ? word : null);
    word = ''; has = false; plain = true;
  };
  const endCmd = () => {
    endWord();
    if (words.length) pipeline.push({ words, redirect });
    words = []; redirect = false;
  };
  const endPipeline = () => {
    endCmd();
    if (pipeline.length) pipelines.push(pipeline);
    pipeline = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return null;
      word += cmd.slice(i + 1, j); has = true; i = j;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        const c = cmd[j];
        if (c === '$' || c === '`') plain = false;
        if (c === '\\' && !ps && j + 1 < cmd.length && '$`"\\\n'.includes(cmd[j + 1])) { word += cmd[j + 1]; j++; continue; }
        word += c;
      }
      if (j >= cmd.length) return null;
      has = true; i = j;
    } else if (ch === '\\' && !ps) {
      if (i + 1 < cmd.length && cmd[i + 1] !== '\n') { word += cmd[i + 1]; has = true; }
      i++;
    } else if (ch === '`' && ps) {
      if (i + 1 < cmd.length) { word += cmd[i + 1]; has = true; }
      i++;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '\n' || ch === ';') {
      endPipeline();
    } else if (ch === '&') {
      if (cmd[i + 1] === '&') i++;
      else if (cmd[i + 1] === '>' || cmd[i - 1] === '>') { word += ch; has = true; continue; }
      endPipeline();
    } else if (ch === '|') {
      if (cmd[i + 1] === '|') { i++; endPipeline(); } else endCmd();
    } else if (ch === '>') {
      // 2>&1 and 2>/dev/null keep stdout with the agent; anything else
      // sends the output to a file.
      const fd = has && /^\d$/.test(word) ? word : null;
      let j = i + 1;
      if (cmd[j] === '>') j++;
      if (cmd[j] === '&') { j++; }
      while (cmd[j] === ' ') j++;
      let target = '';
      while (j < cmd.length && !' \t\n;|&'.includes(cmd[j])) target += cmd[j++];
      if (!(fd && fd !== '1')) redirect = true;
      word = ''; has = false; plain = true;
      i = j - 1;
    } else if (ch === '<') {
      // Input redirection: `cat < file` still prints the file.
      let j = i + 1;
      while (cmd[j] === ' ') j++;
      let target = '';
      while (j < cmd.length && !' \t\n;|&<>'.includes(cmd[j])) target += cmd[j++];
      endWord();
      if (target && !/[$*?[`(]/.test(target)) words.push('<', target);
      i = j - 1;
    } else if (ch === '$' || ch === '*' || ch === '?' || ch === '[' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      word += ch; has = true; plain = false;
    } else if (ch === '~' && !has) {
      word += ch; has = true; plain = false;
    } else {
      word += ch; has = true;
    }
  }
  endPipeline();
  return pipelines;
}

/** `head -n 20`, `head -20`, `-n20`, `--lines=20`: the line count, or null. */
function countOpt(words, name) {
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w == null) continue;
    let m;
    if ((m = /^-(\d+)$/.exec(w))) return Number(m[1]);
    if ((m = /^-n\+?(\d+)$/.exec(w)) || (m = /^--lines=\+?(\d+)$/.exec(w))) return Number(m[1]);
    if ((w === '-n' || w === '--lines') && /^\+?\d+$/.test(words[i + 1] || '')) return Number(String(words[i + 1]).replace('+', ''));
    if (name === 'get-content' && /^-(totalcount|head|first|tail|last)$/i.test(w) && /^\d+$/.test(words[i + 1] || '')) return Number(words[i + 1]);
  }
  return null;
}

/** File words of a command: not options, not option values, not the pattern. */
function fileWords(words, name) {
  const valueOpts = new Set((VALUE_OPTS[name] || []).map((o) => o.toLowerCase()));
  const ps = name === 'get-content' || name === 'gc' || name === 'type' || name === 'select-string' || name === 'sls';
  const out = [];
  let patternTaken = false;
  let explicitPattern = false;
  let ended = false;
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === null) { out.push(null); continue; }
    if (w === '<') { out.push(args[++i]); continue; }
    if (!ended && w === '--') { ended = true; continue; }
    if (!ended && ps && /^-(path|literalpath|lp|pspath)$/i.test(w)) { out.push(args[++i]); continue; }
    if (!ended && w.startsWith('-') && w.length > 1) {
      const lw = w.toLowerCase();
      if (/^-(e|f)$|^--(regexp|file)$|^-pattern$/i.test(w)) explicitPattern = true;
      if (lw.includes('=')) continue;
      if (valueOpts.has(lw)) i++;
      continue;
    }
    if (name === 'findstr' && w.startsWith('/')) continue;
    if (SEARCH.has(name) && !explicitPattern && !patternTaken) { patternTaken = true; continue; }
    out.push(w);
  }
  return out;
}

/**
 * The files a command prints for the agent: [{ path, how, limit?, tail? }].
 * `how` is 'shell' (printed whole or in part) or 'search' (matching lines).
 * Paths are absolute, resolved from `cwd` (and any `cd` earlier in the line).
 */
export function shellReads(cmd, { cwd, ps = false } = {}) {
  const pipelines = splitCommand(cmd, { ps });
  if (!pipelines || !cwd) return [];
  let here = cwd;
  const out = [];
  for (const pipeline of pipelines) {
    for (let k = 0; k < pipeline.length; k++) {
      const { words: raw, redirect } = pipeline[k];
      let words = raw;
      // Leading VAR=value and wrappers such as sudo.
      while (words.length && words[0] != null && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || WRAPPERS.has(words[0]))) words = words.slice(1);
      if (!words.length || words[0] == null) continue;
      const name = path.basename(words[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
      if (CD.has(name)) {
        const dest = words.slice(1).filter((w) => w !== null && !/^-/.test(w))[0];
        if (dest === undefined || words.slice(1).includes(null)) { here = null; break; }
        here = path.resolve(here, dest);
        continue;
      }
      const last = k === pipeline.length - 1;
      if (!last || redirect || !here) continue; // its output did not reach the agent
      let how = null;
      let extra = {};
      if (WHOLE.has(name)) {
        how = 'shell';
        if (name === 'get-content' || name === 'gc' || name === 'type') {
          const tailN = (() => {
            for (let i = 1; i < words.length; i++) if (words[i] && /^-(tail|last)$/i.test(words[i]) && /^\d+$/.test(words[i + 1] || '')) return Number(words[i + 1]);
            return null;
          })();
          const n = countOpt(words, 'get-content');
          if (tailN != null) extra = { tail: tailN };
          else if (n != null) extra = { limit: n };
        }
      } else if ((HEAD.has(name) || TAIL.has(name)) && words.some((w) => w && (/^-c/.test(w) || /^--bytes/.test(w)))) {
        continue; // bytes, not lines: too little to count as a read
      } else if (HEAD.has(name)) {
        how = 'shell'; extra = { limit: countOpt(words, name) ?? 10 };
      } else if (TAIL.has(name)) {
        // `tail -f` keeps running; `tail -n +5` prints from line 5.
        if (words.some((w) => w === '-f' || w === '-F' || w === '--follow')) continue;
        const from = words.findIndex((w) => w && (/^-n\+\d+$/.test(w) || /^--lines=\+\d+$/.test(w)));
        const plus = from >= 0 ? Number(/\d+/.exec(words[from])[0])
          : (() => { const i = words.findIndex((w) => w === '-n' || w === '--lines'); return i >= 0 && /^\+\d+$/.test(words[i + 1] || '') ? Number(words[i + 1].slice(1)) : null; })();
        how = 'shell'; extra = plus != null ? { offset: plus } : { tail: countOpt(words, name) ?? 10 };
      } else if (SEARCH.has(name)) {
        how = 'search';
      } else {
        continue;
      }
      for (const f of fileWords(words, name)) {
        if (f == null || f === '' || f === '-') continue;
        out.push({ path: path.resolve(here, f), how, ...extra });
      }
    }
    if (!here) break;
  }
  // One entry per file: the widest read wins.
  const seen = new Map();
  for (const r of out) {
    const prev = seen.get(r.path);
    if (!prev || (prev.limit != null || prev.tail != null || prev.offset != null)) seen.set(r.path, r);
  }
  return [...seen.values()];
}

/** A web address with its query and fragment dropped (they can hold keys). */
export function cleanUrl(u) {
  if (typeof u !== 'string') return null;
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return null;
    return (x.origin + x.pathname).slice(0, 300);
  } catch {
    return null;
  }
}
