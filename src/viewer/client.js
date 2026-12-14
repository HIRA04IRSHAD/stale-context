// Plan viewer, runs in the browser. All text from the plan data goes into
// the page with textContent, never as HTML.
(function () {
  'use strict';
  var MODE = window.VIEW_MODE || 'story';
  var TOKEN = window.VIEW_TOKEN || null;
  var CAN_EDIT = MODE === 'live' && !!TOKEN;
  var data = JSON.parse(document.getElementById('view-data').textContent);
  if (!data.notes) data.notes = [];
  var step = data.events.length; // replay position: how many events are applied
  var atEnd = true;
  var selected = null;
  var playing = null;
  var live = true;        // false once Refresh finds the viewer stopped
  var refreshing = false; // a Refresh is on its way
  var refreshMsg = '';    // what the last Refresh found, shown for a moment
  var refreshTimer = null;
  var lastJson = null;
  var drafts = {};       // unsaved note text, by form key
  var editing = null;    // id of the note being edited
  var planEdit = null;   // id of the plan whose text is being corrected
  var confirmDel = null; // id of the note waiting for "Delete?"
  var noteError = '';
  var busy = false;
  var histPick = null;   // short id of the commit picked in the history bar
  var openFile = null;   // path whose stale log is open in the files table
  var helpOpen = true;
  var opened = {};       // long texts in the details panel opened with "Show more"
  try { helpOpen = window.localStorage.getItem('stale-context-help') !== 'hidden'; } catch (e) { /* storage off */ }
  // Light or dark: your choice is remembered; until you pick, it follows the computer.
  var theme = null;
  try { theme = window.localStorage.getItem('stale-context-theme'); } catch (e) { /* storage off */ }
  if (theme !== 'light' && theme !== 'dark') theme = null;
  function systemDark() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch (e) { return false; }
  }
  function shownTheme() { return theme || (systemDark() ? 'dark' : 'light'); }
  function applyTheme() {
    var root = document.documentElement;
    if (!root) return;
    if (theme) root.setAttribute('data-theme', theme); else root.removeAttribute('data-theme');
    root.setAttribute('data-look', shownTheme());
  }
  function setTheme(t) {
    theme = t;
    try { window.localStorage.setItem('stale-context-theme', t); } catch (e) { /* storage off */ }
    applyTheme();
    render();
  }
  applyTheme();
  try {
    var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    var follow = function () { if (!theme) { applyTheme(); render(); } };
    if (mq && mq.addEventListener) mq.addEventListener('change', follow);
    else if (mq && mq.addListener) mq.addListener(follow);
  } catch (e) { /* no media queries */ }
  var SVGNS = 'http://www.w3.org/2000/svg';

  var STATUSES = ['chosen', 'proposed', 'tried', 'failed', 'dropped'];
  var WORDS = { chosen: 'Current', failed: 'Failed', dropped: 'Dropped', proposed: 'Proposed', tried: 'Tried' };
  var MEANS = {
    chosen: 'The approach the agent is using right now.',
    proposed: 'Suggested, but not tried yet.',
    tried: 'Tried for a while, then the agent moved on.',
    failed: 'Tried, and it did not work.',
    dropped: 'Set aside without being tried.',
  };
  var W = 220, H = 70, GX = 24, GY = 56, PAD = 24, TOP = 52;
  var ICONS = {
    play: 'M4 2.5v11l9.5-5.5z',
    pause: 'M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z',
    end: 'M3 2.5v11l8-5.5zM11.5 2.5h2v11h-2z',
    download: 'M7 1.5h2v7.1l2.6-2.6 1.4 1.4L8 12.4 3 7.4l1.4-1.4L7 8.6zM2 13h12v2H2z',
    home: 'M8 1.6 1.4 7.2l.9 1L3 7.6V14.5h3.8v-4h2.4v4H13V7.6l.7.6.9-1z',
    tree: 'M4 1.2a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4zm0 9.2a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4zm8-4.6a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4zM3.3 5.4h1.4v5.2H3.3zM4.7 7.3h5.2v1.4H4.7z',
    check: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm3.3 4.5 1 1-5.2 5.6-3.4-3.3 1-1 2.4 2.3z',
    layers: 'M8 1.8 1 5.4l7 3.6 7-3.6zM2.7 8.1 1 9l7 3.6L15 9l-1.7-.9L8 10.8z',
    file: 'M3.5 1h6l3 3v11h-9zM5.5 8h5v1.2h-5zm0 2.5h5v1.2h-5z',
    note: 'M2.5 2h11v9l-3 3h-8zM4.5 5h7v1.2h-7zm0 2.5h7v1.2h-7zm0 2.5h4v1.2h-4z',
    clock: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm-.7 3h1.4v3.7l2.6 1.6-.7 1.2-3.3-2z',
    sun: 'M8 4.4a3.6 3.6 0 1 1 0 7.2 3.6 3.6 0 0 1 0-7.2zM7.3 0h1.4v2.4H7.3zm0 13.6h1.4V16H7.3zM0 7.3h2.4v1.4H0zm13.6 0H16v1.4h-2.4zM2 3l1-1 1.7 1.7-1 1zm9.3 9.3 1-1L14 13l-1 1zM2 13l1.7-1.7 1 1L3 14zm9.3-9.3L13 2l1 1-1.7 1.7z',
    moon: 'M6.4 1.2a6.9 6.9 0 1 0 8.4 8.4A5.6 5.6 0 0 1 6.4 1.2z',
    refresh: 'M8 2a6 6 0 0 1 5.6 3.9l1.3-.7v4.2l-3.7-2 1.2-.6A4.6 4.6 0 1 0 12.6 9h1.4A6 6 0 1 1 8 2z',
    arrow: 'M8.6 3.4 13.2 8l-4.6 4.6-1-1L10.5 8.7H2.8V7.3h7.7L7.6 4.4z',
    flag: 'M3 1h1.5v14H3zM5.5 2h8l-2 3 2 3h-8z',
    help: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm.9 11.2H7.1v-1.7h1.8zm1.6-5.6c-.3.5-.8.9-1.3 1.2-.4.3-.5.5-.5 1v.3H7.1v-.4c0-.8.3-1.3 1-1.8.5-.3.8-.6.8-1.1 0-.5-.4-.8-.9-.8-.6 0-1 .4-1 1H5.2C5.3 3.9 6.4 3 8 3c1.6 0 2.8.9 2.8 2.3 0 .5-.1.9-.3 1.3z',
  };

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'cls') e.className = attrs[k];
      else if (k === 'value') e.value = attrs[k];
      else if (k.indexOf('on') === 0) e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function svg(tag, attrs, kids) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs || {}) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'cls') e.setAttribute('class', attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }
  function icon(name) {
    return svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, [svg('path', { d: ICONS[name], 'fill-rule': 'evenodd' })]);
  }
  function fmt(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function clock(ms) {
    if (!ms) return 'now';
    return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function byId(id) {
    for (var i = 0; i < data.nodes.length; i++) if (data.nodes[i].id === id) return data.nodes[i];
    return null;
  }
  function label(n) { return '#' + n.id + ' ' + n.name; }
  function clip(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  // Up to two lines of a plan name, broken at a space where possible.
  function wrap2(s, n) {
    if (s.length <= n) return [s];
    var cut = s.lastIndexOf(' ', n);
    if (cut < n / 2) cut = n;
    return [s.slice(0, cut).trim(), clip(s.slice(cut).trim(), n)];
  }
  function statusPill(status) { return el('span', { cls: 'status st-' + status, text: WORDS[status] || status, title: MEANS[status] || '' }); }
  function pick(id) { selected = id; render(); }
  function hint(text) { return el('p', { cls: 'hint', text: text }); }
  function hintBar(text) { return el('p', { cls: 'hint bar', text: text }); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function notesOn(planId) { return data.notes.filter(function (x) { return x.plan === planId; }); }

  // ----- state of the tree after `k` events (for the replay) -----
  function stateAt(k) {
    var st = { visible: {}, status: {}, current: null, fresh: null };
    for (var i = 0; i < k && i < data.events.length; i++) {
      var e = data.events[i];
      if (e.event === 'proposed') { st.visible[e.id] = true; st.status[e.id] = 'proposed'; }
      else if (e.event === 'chosen') { st.visible[e.id] = true; st.status[e.id] = 'chosen'; st.current = e.id; }
      else if (WORDS[e.event]) {
        st.visible[e.id] = true; st.status[e.id] = e.event;
        if (st.current === e.id) st.current = null;
      }
      if (i === k - 1) st.fresh = e.id;
    }
    // Plans with no history (older trees): show them as they are now.
    data.nodes.forEach(function (n) {
      if (!n.history || !n.history.length) { st.visible[n.id] = true; st.status[n.id] = n.status; }
    });
    if (k >= data.events.length) {
      data.nodes.forEach(function (n) { st.visible[n.id] = true; st.status[n.id] = n.status; });
      st.current = data.current;
    }
    return st;
  }

  // ----- layout: a simple tidy tree, computed on the full tree so boxes do not jump -----
  function layout() {
    var kids = {}, roots = [], ids = {};
    data.nodes.forEach(function (n) { ids[n.id] = true; kids[n.id] = []; });
    data.nodes.forEach(function (n) {
      if (n.parent != null && ids[n.parent] && n.parent !== n.id) kids[n.parent].push(n);
      else roots.push(n);
    });
    var pos = {}, seen = {}, x = 0, maxDepth = 0;
    function place(n, depth) {
      if (seen[n.id]) return null;
      seen[n.id] = true;
      maxDepth = Math.max(maxDepth, depth);
      var cs = kids[n.id].map(function (c) { return place(c, depth + 1); }).filter(function (v) { return v != null; });
      var cx;
      if (!cs.length) { cx = x; x += 1; } else { cx = (cs[0] + cs[cs.length - 1]) / 2; }
      pos[n.id] = { x: cx, depth: depth };
      return cx;
    }
    roots.forEach(function (r) { place(r, 0); });
    // Anything left (a loop in a hand-edited file) goes at the end.
    data.nodes.forEach(function (n) { if (!seen[n.id]) { pos[n.id] = { x: x, depth: 0 }; x += 1; seen[n.id] = true; } });
    var out = {};
    Object.keys(pos).forEach(function (id) {
      out[id] = { x: PAD + pos[id].x * (W + GX), y: TOP + pos[id].depth * (H + GY) };
    });
    return { pos: out, width: PAD * 2 + Math.max(1, x) * (W + GX) - GX, height: TOP + PAD + (maxDepth + 1) * (H + GY) - GY };
  }

  function drawTree(st) {
    var wrap = el('div', { cls: 'tree-wrap' });
    if (!data.nodes.length) {
      wrap.appendChild(el('div', { cls: 'empty', text: 'No approaches recorded yet. They appear here as soon as the agent logs one with plan_add.' }));
      return wrap;
    }
    var L = layout();
    var s = svg('svg', { width: L.width, height: L.height, viewBox: '0 0 ' + L.width + ' ' + L.height, role: 'img', 'aria-label': 'Plan tree' });
    s.appendChild(svg('defs', {}, [
      svg('linearGradient', { id: 'flaggrad', x1: '0', y1: '0', x2: '1', y2: '0' }, [
        svg('stop', { offset: '0', cls: 'g1' }), svg('stop', { offset: '1', cls: 'g2' }),
      ]),
      svg('marker', { id: 'arr', viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' }, [
        svg('path', { cls: 'arrowhead', d: 'M0 0 L10 5 L0 10 z' }),
      ]),
    ]));
    var edges = svg('g');
    data.nodes.forEach(function (n) {
      if (!st.visible[n.id] || n.parent == null || !st.visible[n.parent]) return;
      var a = L.pos[n.parent], b = L.pos[n.id];
      if (!a || !b) return;
      var x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + W / 2, y2 = b.y, my = (y1 + y2) / 2;
      edges.appendChild(svg('path', { cls: 'edge', d: 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + my + ' ' + x2 + ' ' + my + ' ' + x2 + ' ' + y2 }));
    });
    data.nodes.forEach(function (n) {
      if (!st.visible[n.id]) return;
      n.borrowedFrom.forEach(function (b) {
        if (!st.visible[b] || !L.pos[b]) return;
        var a = L.pos[b], c = L.pos[n.id];
        // From the top of the source box to the top of the borrowing box,
        // arching over the boxes in between.
        var right = c.x >= a.x ? 1 : -1;
        var x1 = a.x + W / 2 + right * 40, y1 = a.y, x2 = c.x + W / 2 - right * 40, y2 = c.y;
        var cy = Math.max(2, Math.min(y1, y2) - 30 - Math.abs(x2 - x1) / 10);
        edges.appendChild(svg('path', { cls: 'borrow', 'marker-end': 'url(#arr)', d: 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + cy + ' ' + x2 + ' ' + cy + ' ' + x2 + ' ' + (y2 - 3) }));
      });
    });
    s.appendChild(edges);
    data.nodes.forEach(function (n) {
      if (!st.visible[n.id]) return;
      var p = L.pos[n.id];
      var status = st.status[n.id] || n.status;
      var cur = st.current === n.id;
      var cls = 'node' + (cur ? ' current' : '') + (selected === n.id ? ' selected' : '') + (st.fresh === n.id && !atEnd ? ' fresh' : '');
      var g = svg('g', { cls: cls, tabindex: '0', role: 'button', transform: 'translate(' + p.x + ' ' + p.y + ')' });
      g.appendChild(svg('title', { text: label(n) + '. ' + (MEANS[status] || status) + (n.summary ? ' ' + n.summary : '') + ' Click for details.' }));
      var lift = svg('g', { cls: 'lift' });
      lift.appendChild(svg('rect', { cls: 'card', width: W, height: H, rx: 14 }));
      lift.appendChild(svg('rect', { cls: 'outline', x: 0.5, y: 0.5, width: W - 1, height: H - 1, rx: 14 }));
      lift.appendChild(svg('rect', { cls: 't-' + status, x: 12, y: 14, width: 26, height: 26, rx: 8 }));
      lift.appendChild(svg('circle', { cls: 's-' + status, cx: 25, cy: 27, r: 4.5 }));
      var lines = wrap2(n.name, 22);
      lines.forEach(function (line, li) {
        lift.appendChild(svg('text', { cls: 'name', x: 48, y: (lines.length === 1 ? 32 : 24) + li * 16, text: line }));
      });
      var count = notesOn(n.id).length;
      lift.appendChild(svg('text', { cls: 'meta', x: 48, y: 59, text: (WORDS[status] || status) + (count ? '  ·  ' + plural(count, 'note', 'notes') : '') }));
      lift.appendChild(svg('text', { cls: 'nid', x: W - 14, y: 59, 'text-anchor': 'end', text: '#' + n.id }));
      g.appendChild(lift);
      if (cur) {
        g.appendChild(svg('g', { cls: 'flag', transform: 'translate(' + (W - 96) + ' -9)' }, [
          svg('rect', { width: 84, height: 18, rx: 9, fill: 'url(#flaggrad)' }),
          svg('text', { x: 42, y: 12.5, 'text-anchor': 'middle', text: 'IN USE NOW' }),
        ]));
      }
      g.addEventListener('click', function () { pick(n.id); });
      g.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(n.id); } });
      s.appendChild(g);
    });
    // A tree a little wider than the card is scaled to fit; a big one scrolls.
    if (L.width < 1150) { s.style.maxWidth = '100%'; s.style.height = 'auto'; }
    wrap.appendChild(s);
    return wrap;
  }

  function sentence(e) {
    var n = e.id != null ? byId(e.id) : null;
    var name = n ? label(n) : '#' + e.id;
    var why = e.note ? ': ' + e.note : '';
    switch (e.event) {
      case 'proposed': {
        var p = n && n.parent != null ? byId(n.parent) : null;
        return 'The agent suggested ' + name + (p ? ', building on ' + label(p) : '');
      }
      case 'chosen': return 'The agent started using ' + name + (e.note ? ' (' + e.note + ')' : '');
      case 'failed': return name + ' did not work' + why;
      case 'dropped': return 'The agent set aside ' + name + why;
      case 'tried': return 'The agent tried ' + name + ' and moved on' + why;
      case 'note': return 'The agent noted on ' + name + why;
      case 'user-note': return 'You noted ' + (e.id != null ? 'on ' + name : 'about the project') + why;
      case 'edited': return 'The text of ' + name + ' was corrected' + why;
      default: return e.event + ' ' + name + why;
    }
  }

  // ----- notes (yours) -----
  function api(body, done, where) {
    if (!CAN_EDIT || busy) return;
    busy = true; noteError = '';
    fetch(where || '/api/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-stale-context-token': TOKEN },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'That was not saved.'); return j; });
    }).then(function (j) {
      busy = false;
      if (done) done();
      setData(j.data);
      render();
    }).catch(function (err) {
      busy = false;
      noteError = err && err.message ? err.message : 'That was not saved.';
      render();
    });
  }
  function saveNew(key, plan) {
    var text = (drafts[key] || '').trim();
    if (!text) { noteError = 'Type a note first.'; render(); return; }
    api({ action: 'add', plan: plan, text: text }, function () { delete drafts[key]; });
  }
  function noteBox(key, placeholder, onSave) {
    var ta = el('textarea', { cls: 'note-input', rows: '3', 'data-key': key, placeholder: placeholder, 'aria-label': placeholder, maxlength: '2000', value: drafts[key] || '' });
    ta.addEventListener('input', function () { drafts[key] = ta.value; });
    ta.addEventListener('keydown', function (ev) { if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); onSave(); } });
    return ta;
  }
  function saveRow(onSave, text) {
    return el('div', { cls: 'note-actions' }, [
      el('span', { cls: 'hint', text: text }),
      el('button', { cls: 'btn primary small', type: 'button', text: busy ? 'Saving…' : 'Save note', onclick: onSave }),
    ]);
  }
  function noteForm(key, plan, placeholder) {
    if (!CAN_EDIT) return null;
    var save = function () { saveNew(key, plan); };
    return el('div', { cls: 'note-form' }, [noteBox(key, placeholder, save), saveRow(save, 'Ctrl+Enter saves.')]);
  }
  function noteItem(n, showWhere) {
    var head = el('div', { cls: 'note-head' });
    if (showWhere) {
      var p = n.plan != null ? byId(n.plan) : null;
      if (p) head.appendChild(el('button', { cls: 'where linky', type: 'button', text: label(p), title: 'Show this approach', onclick: function () { pick(p.id); } }));
      else head.appendChild(el('span', { cls: 'where', text: n.plan != null ? '#' + n.plan + ' (removed)' : 'Whole project' }));
    }
    head.appendChild(el('span', { cls: 'when', text: fmt(n.at) + (n.editedAt ? ' (edited)' : '') }));
    if (CAN_EDIT && editing !== n.id) {
      head.appendChild(el('span', { cls: 'note-tools' }, [
        el('button', { cls: 'textbtn', type: 'button', text: 'Edit', onclick: function () { editing = n.id; confirmDel = null; drafts['edit:' + n.id] = n.text; noteError = ''; render(); } }),
        el('button', { cls: 'textbtn danger', type: 'button', text: 'Delete', onclick: function () { confirmDel = n.id; editing = null; render(); } }),
      ]));
    }
    var kids = [head];
    if (editing === n.id) {
      var key = 'edit:' + n.id;
      var save = function () {
        var text = (drafts[key] || '').trim();
        if (!text) { noteError = 'A note needs some text. Use Delete to remove it.'; render(); return; }
        api({ action: 'edit', id: n.id, text: text }, function () { delete drafts[key]; editing = null; });
      };
      kids.push(noteBox(key, 'Edit your note', save));
      kids.push(el('div', { cls: 'note-actions' }, [
        el('span', {}),
        el('button', { cls: 'btn small', type: 'button', text: 'Cancel', onclick: function () { editing = null; delete drafts[key]; render(); } }),
        el('button', { cls: 'btn primary small', type: 'button', text: 'Save', onclick: save }),
      ]));
    } else {
      kids.push(el('p', { cls: 'note-text', text: n.text }));
    }
    if (confirmDel === n.id) {
      kids.push(el('div', { cls: 'confirm' }, [
        el('span', { text: 'Delete this note? This cannot be undone.' }),
        el('button', { cls: 'btn small', type: 'button', text: 'Keep it', onclick: function () { confirmDel = null; render(); } }),
        el('button', { cls: 'btn danger small', type: 'button', text: 'Delete', onclick: function () { api({ action: 'delete', id: n.id }, function () { confirmDel = null; }); } }),
      ]));
    }
    return el('li', { cls: 'note' }, kids);
  }
  function errorLine() { return noteError ? el('p', { cls: 'note-error', role: 'alert', text: noteError }) : null; }

  // ----- header, help and summary -----
  function logo() {
    return svg('svg', { cls: 'logo', viewBox: '0 0 26 26', 'aria-hidden': 'true' }, [
      svg('defs', {}, [svg('linearGradient', { id: 'logograd', x1: '0', y1: '0', x2: '1', y2: '1' }, [
        svg('stop', { offset: '0', cls: 'g1' }), svg('stop', { offset: '1', cls: 'g2' }),
      ])]),
      svg('rect', { width: 26, height: 26, rx: 8, fill: 'url(#logograd)' }),
      svg('path', { cls: 'mark-line', d: 'M8 8v10M8 13h10', 'stroke-width': 1.6 }),
      svg('circle', { cls: 'mark', cx: 8, cy: 8, r: 2.6 }),
      svg('circle', { cls: 'mark', cx: 8, cy: 18, r: 2.6 }),
      svg('circle', { cls: 'mark', cx: 18, cy: 13, r: 2.6 }),
    ]);
  }
  function themeSwitch() {
    var now = shownTheme();
    function opt(t, ic, word) {
      return el('button', { cls: 'seg' + (now === t ? ' on' : ''), type: 'button', 'aria-pressed': now === t ? 'true' : 'false', title: word + ' look', onclick: function () { setTheme(t); } }, [icon(ic), el('span', { text: word })]);
    }
    return el('div', { cls: 'segs', role: 'group', 'aria-label': 'Light or dark look' }, [opt('light', 'sun', 'Light'), opt('dark', 'moon', 'Dark')]);
  }
  function topbar() {
    var actions = el('div', { cls: 'top-actions' }, [
      themeSwitch(),
      el('button', { cls: 'btn ghost' + (helpOpen ? ' on' : ''), type: 'button', 'aria-pressed': helpOpen ? 'true' : 'false', title: helpOpen ? 'Hide the quick guide' : 'Show a quick guide to this page', onclick: function () { setHelp(!helpOpen); } }, [icon('help'), 'Help']),
    ]);
    if (MODE === 'live') {
      actions.appendChild(el('span', { cls: 'chip ' + (live ? 'fresh' : 'off'), 'aria-live': 'polite',
        title: live ? 'This page shows the plan tree as it was at this time. It never checks by itself: press Refresh to see the latest.' : 'The viewer has stopped. Start it again with /stale-context view, then reload this page.' },
        [el('span', { cls: 'dot' }), live ? (refreshMsg || 'As of ' + clock(data.generatedAt)) : 'Viewer stopped']));
      var rb = { cls: 'btn ghost refresh' + (refreshing ? ' busy' : ''), type: 'button',
        title: 'Load the latest plan tree, notes and files. The page only updates when you press this or reload it.', onclick: refresh };
      if (refreshing) rb.disabled = 'disabled';
      actions.appendChild(el('button', rb, [icon('refresh'), refreshing ? 'Refreshing' : 'Refresh']));
      actions.appendChild(el('a', { cls: 'btn primary', href: '/export', title: 'Download everything here, notes included, as one HTML file you can share' }, [icon('download'), 'Export story']));
    } else {
      actions.appendChild(el('span', { cls: 'chip snap', title: 'A saved copy. It does not update.' }, [el('span', { cls: 'dot' }), 'Saved copy, ' + fmt(data.generatedAt)]));
    }
    return el('header', { cls: 'topbar' }, [
      el('div', { cls: 'brand' }, [logo(), el('span', { cls: 'brand-name', text: 'stale-context' })]),
      actions,
    ]);
  }
  function pageHead() {
    return el('section', { cls: 'page-head', id: 'top' }, [
      el('div', { cls: 'eyebrow', text: 'Plan viewer' }),
      el('h1', { text: data.project }),
      el('p', { cls: 'lede', text: 'Every approach your coding agent considered for this project, and where things stand now.' }),
    ]);
  }
  function setHelp(open) {
    helpOpen = open;
    try { window.localStorage.setItem('stale-context-help', open ? 'shown' : 'hidden'); } catch (e) { /* storage off */ }
    render();
  }
  function helpCard() {
    if (!helpOpen) return null;
    var items = [
      ['What this shows', 'Every approach your coding agent considered for this project, and which one it is using now.' +
        (MODE === 'live' ? ' The page never updates by itself: press Refresh at the top to see the latest.' : '')],
      ['Reading the tree', 'Each card is one approach. A line down means "built on top of". A dashed blue arrow means "borrowed an idea from". The colour shows how it went.'],
      ['Click a card', 'See why the agent picked it or moved on, which files it changed, and add your own notes.'],
      ['Replay', 'Press play or drag the slider under the tree to watch the plans grow step by step. The end button brings you back to now.'],
      ['Before tracking', 'The history bar shows how the project got here: its goal, what was done and the git commits before stale-context started watching.'],
      ['Went stale', 'In the files table, each file keeps a record of every time it changed under the agent, even after the agent re-read it. Click the count to see when.'],
    ];
    return el('section', { cls: 'help panel' }, [
      el('div', { cls: 'help-title' }, [el('h2', { text: 'New here? A quick guide' })]),
      el('div', { cls: 'help-grid' }, items.map(function (it, i) {
        return el('div', { cls: 'help-item' }, [el('span', { cls: 'help-n', text: String(i + 1) }), el('div', {}, [el('b', { text: it[0] }), el('p', { text: it[1] })])]);
      })),
      el('div', { cls: 'help-foot' }, [el('button', { cls: 'btn small', type: 'button', text: 'Got it, hide this', onclick: function () { setHelp(false); } })]),
    ]);
  }

  function overview(st) {
    var count = { chosen: 0, proposed: 0, tried: 0, failed: 0, dropped: 0 }, total = 0;
    data.nodes.forEach(function (n) {
      if (!st.visible[n.id]) return;
      total++;
      var s = st.status[n.id] || n.status;
      if (count[s] != null) count[s]++;
    });
    var cur = st.current != null ? byId(st.current) : null;
    var left = count.tried + count.failed + count.dropped;
    var rows = ((data.files && data.files.rows) || []).filter(watched);
    var changed = rows.filter(outOfDate).length;
    var staleTotal = (data.files && data.files.staleTotal) || 0;
    function tile(ic, tone, k, v, sub, vcls) {
      return el('div', { cls: 'stat' }, [
        el('span', { cls: 'stat-icon ' + tone }, [icon(ic)]),
        el('div', { cls: 'stat-body' }, [
          el('div', { cls: 'k', text: k }),
          el('div', { cls: 'v' + (vcls ? ' ' + vcls : ''), title: v, text: v }),
          el('div', { cls: 'sub', text: sub }),
        ]),
      ]);
    }
    var leftBits = [];
    if (count.failed) leftBits.push(count.failed + ' failed');
    if (count.tried) leftBits.push(count.tried + ' tried');
    if (count.dropped) leftBits.push(count.dropped + ' dropped');

    // The approach in use, on a soft gradient card, with a bar of how the rest went.
    var bar = el('div', { cls: 'mix', role: 'img', 'aria-label': STATUSES.map(function (s) { return count[s] + ' ' + WORDS[s].toLowerCase(); }).join(', ') });
    STATUSES.forEach(function (s) {
      if (count[s]) bar.appendChild(el('span', { cls: 'mix-' + s, style: 'flex-grow:' + count[s], title: count[s] + ' ' + WORDS[s].toLowerCase() + ': ' + MEANS[s] }));
    });
    var hero = el('section', { cls: 'hero' }, [
      el('span', { cls: 'orb', 'aria-hidden': 'true' }),
      el('div', { cls: 'hero-k', text: 'In use now' }),
      el('div', { cls: 'hero-v', text: cur ? cur.name : 'No approach picked yet' }),
      el('p', { cls: 'hero-sub', text: cur ? (cur.summary || 'The approach the agent is following right now.') : 'Once the agent picks an approach, it shows here.' }),
      el('div', { cls: 'hero-foot' }, [
        cur ? el('a', { cls: 'btn light', href: '#tree', onclick: function () { pick(cur.id); } }, ['See details', el('span', { cls: 'go' }, [icon('arrow')])]) : null,
        total ? bar : null,
      ]),
    ]);
    var tiles = el('div', { cls: 'stats' }, [
      tile('tree', 'peach', 'Approaches considered', String(total), count.proposed ? count.proposed + ' still waiting to be tried' : 'None waiting to be tried'),
      tile('layers', 'sand', 'Moved on from', String(left), left ? leftBits.join(', ') : 'Nothing set aside yet'),
      tile('file', changed ? 'rose' : 'sage', 'Files out of date', rows.length ? String(changed) : 'None tracked', rows.length
        ? 'Changed after the agent read them, of ' + plural(rows.length, 'file', 'files') + ' read' + (staleTotal ? '. Went stale ' + times(staleTotal) + ' in all' : '')
        : 'Appears once the agent reads files', changed ? 'warn' : ''),
      tile('note', 'amber', 'Your notes', String(data.notes.length), data.notes.length ? 'Saved with the plan tree' : (CAN_EDIT ? 'Add one on any approach' : 'None in this copy')),
    ]);
    return el('div', { cls: 'overview' }, [hero, tiles]);
  }


  // ----- the history bar: how the project got here before tracking began -----
  function listCard(ic, tone, title, items, empty, more) {
    var body = items.length
      ? el('ul', { cls: 'hist-list' }, items.slice(0, 4).map(function (t) { return el('li', { text: t }); }))
      : el('p', { cls: 'muted', text: empty });
    return el('div', { cls: 'hist-card' }, [
      el('div', { cls: 'hist-card-head' }, [el('span', { cls: 'stat-icon small ' + tone }, [icon(ic)]), el('b', { text: title }),
        items.length > 4 ? el('span', { cls: 'count', text: '+' + (items.length - 4) + ' more' }) : null]),
      body,
      more || null,
    ]);
  }
  function drawHistory() {
    var h = data.history;
    var box = el('section', { cls: 'panel history', id: 'before' }, [
      el('div', { cls: 'panel-head' }, [
        el('div', {}, [el('div', { cls: 'eyebrow', text: 'Before tracking' }), el('h2', { text: 'How the project got here' })]),
        h && h.startedAt ? el('span', { cls: 'count', text: 'Tracking started ' + fmt(h.startedAt) }) : null,
      ]),
    ]);
    if (!h) {
      box.appendChild(el('div', { cls: 'pad' }, [
        el('p', { cls: 'muted', text: 'No history yet. If this project was started before stale-context, its earlier work can show here.' }),
        el('p', { cls: 'muted' }, ['In Claude Code, type ', el('span', { cls: 'code', text: '/stale-context catchup' }),
          ' to read the git history, README and TODO. No HANDOVER.md? ', el('span', { cls: 'code', text: '/stale-context handover' }), ' writes one first.']),
      ]));
      return box;
    }
    var s = h.summary;
    var src = s.sources.length ? 'From ' + s.sources.join(', ') + (h.commits.length ? ' and the git history.' : '.') : (h.commits.length ? 'From the git history.' : '');
    box.appendChild(hintBar('What happened before stale-context started watching. ' + src));
    var ahead = s.inProgress.map(function (t) { return 'Now: ' + t; }).concat(s.next);
    var goal = el('div', { cls: 'hist-card goal' }, [
      el('div', { cls: 'hist-card-head' }, [el('span', { cls: 'stat-icon small peach' }, [icon('flag')]), el('b', { text: s.title || 'Goal' })]),
      el('p', { cls: s.goal ? '' : 'muted', text: s.goal || 'No goal written down yet. Add one to HANDOVER.md or README.md.' }),
      s.decisions.length ? el('p', { cls: 'hist-dec', text: plural(s.decisions.length, 'decision', 'decisions') + ' recorded: ' + clip(s.decisions[0], 120) }) : null,
    ]);
    box.appendChild(el('div', { cls: 'hist-cards' }, [
      goal,
      listCard('check', 'sage', 'Done before tracking', s.done, h.commits.some(function (c) { return c.before; }) ? 'See the commits below.' : 'Nothing written down yet.'),
      listCard('arrow', 'sand', 'In progress and next', ahead, 'Nothing written down yet.'),
    ]));

    // Commits, oldest to newest, with a marker where tracking started.
    if (h.commits.length) {
      var before = h.commits.filter(function (c) { return c.before; });
      var pickC = null;
      h.commits.forEach(function (c) { if (c.sha === histPick) pickC = c; });
      if (!pickC) pickC = before.length ? before[before.length - 1] : h.commits[h.commits.length - 1];
      var strip = el('div', { cls: 'hist-strip', role: 'list' });
      var marked = false;
      var marker = function () {
        return el('div', { cls: 'hist-start', role: 'listitem', title: 'stale-context started watching here' + (h.checkpoint ? ' (code saved as copy ' + h.checkpoint.commit + ', kept apart from your branches)' : '') }, [
          el('span', { cls: 'hist-flag' }, [icon('flag')]), el('span', { text: 'Tracking started here' })]);
      };
      h.commits.forEach(function (c) {
        if (!c.before && !marked) { strip.appendChild(marker()); marked = true; }
        strip.appendChild(el('button', {
          cls: 'hist-dot' + (c.before ? '' : ' after') + (c.merged ? ' merged' : '') + (c === pickC ? ' on' : ''), type: 'button', role: 'listitem',
          title: c.sha + '  ' + c.subject + (c.merged ? '  (made before tracking, merged in later)' : ''), 'aria-label': 'Commit ' + c.sha + ': ' + c.subject,
          onclick: function () { histPick = c.sha; render(); },
        }));
      });
      if (!marked) strip.appendChild(marker());
      var stat = [];
      if (pickC.files) stat.push(plural(pickC.files, 'file', 'files') + ' changed');
      if (pickC.ins || pickC.del) stat.push('+' + pickC.ins + ' / -' + pickC.del + ' lines');
      box.appendChild(el('div', { cls: 'hist-commits' }, [
        el('div', { cls: 'hist-commits-head' }, [el('h3', { text: 'Commits' }),
          el('span', { cls: 'count', text: commitCount(h.commits, before) })]),
        el('div', { cls: 'scroll-x' }, [strip]),
        el('div', { cls: 'hist-pick' }, [
          el('div', { cls: 'hist-pick-top' }, [el('span', { cls: 'code', text: pickC.sha }), el('b', { text: pickC.subject || '(no message)' })]),
          el('div', { cls: 'when', text: fmt(pickC.at) + (stat.length ? ' · ' + stat.join(', ') : '') + (pickC.merged ? ' · made before tracking, merged in later' : pickC.before ? '' : ' · made after tracking started') }),
          hint('To bring the code back to this point, ask your agent: "go back to commit ' + pickC.sha + '". It shows what would change and asks you first. Your current files are saved, so it can be undone.'),
        ]),
      ]));
    } else if (h.checkpoint) {
      box.appendChild(el('p', { cls: 'pad muted', text: 'No git commits before tracking. The code as it was when tracking started is saved as copy ' + h.checkpoint.commit + ', kept apart from your branches.' }));
    }
    if (h.since) {
      var line = h.since.count
        ? plural(h.since.count, 'file has', 'files have') + ' changed since tracking started (' + h.since.changed + ' edited, ' + h.since.added + ' new, ' + h.since.removed + ' removed)' + (h.since.list.length ? ': ' + h.since.list.slice(0, 4).map(function (x) { return x.path; }).join(', ') + (h.since.count > 4 ? ', ...' : '') : '')
        : 'No files have changed since tracking started.';
      box.appendChild(el('p', { cls: 'hist-since', text: line }));
    }
    return box;
  }

  // ----- the inspector on the right -----
  function cpRow(name, cp) {
    var v;
    if (!cp) v = el('dd', { cls: 'muted', text: 'Not saved' });
    else if (cp.error) v = el('dd', { cls: 'muted', text: 'Not saved (' + cp.error + ')' });
    else v = el('dd', { title: 'A copy of the code that stale-context keeps apart. It is not a commit on any branch.' }, ['Saved copy ', el('span', { cls: 'code', text: cp.commit }), el('div', { cls: 'when', text: 'Taken ' + fmt(cp.at) + ' while on ' + (cp.branch || 'a detached HEAD') + '. Kept apart, not on any branch.' })]);
    return [el('dt', { text: name }), v];
  }
  function section(title, why, kids) {
    return el('div', { cls: 'section' }, [el('h3', { text: title }), why ? hint(why) : null].concat(kids));
  }
  function planLink(n) {
    return el('li', {}, [el('button', { cls: 'linky row', type: 'button', onclick: function () { pick(n.id); } }, [statusPill(n.status), ' ' + label(n)])]);
  }

  // Correct a plan's own text. Each box starts with the text as it is now;
  // only the parts you change are sent.
  function planForm(n) {
    var setAside = n.status === 'failed' || n.status === 'dropped' || n.status === 'tried';
    var field = function (k, label, multi, max) {
      var key = 'plan:' + n.id + ':' + k;
      var input = multi
        ? el('textarea', { cls: 'note-input', rows: k === 'details' ? '6' : '3', 'data-key': key, maxlength: String(max), value: drafts[key] || '' })
        : el('input', { cls: 'note-input one-line', type: 'text', 'data-key': key, maxlength: String(max), value: drafts[key] || '' });
      input.addEventListener('input', function () { drafts[key] = input.value; });
      input.addEventListener('keydown', function (ev) { if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); save(); } });
      return el('label', { cls: 'field' }, [el('span', { text: label }), input]);
    };
    var clear = function () { ['name', 'summary', 'details', 'reason'].forEach(function (k) { delete drafts['plan:' + n.id + ':' + k]; }); planEdit = null; };
    var save = function () {
      var body = { action: 'edit', plan: n.id };
      var any = false;
      ['name', 'summary', 'details', 'reason'].forEach(function (k) {
        if (k === 'reason' && !setAside) return;
        var v = drafts['plan:' + n.id + ':' + k];
        if (v == null) return;
        if (v.trim() !== (n[k] || '').trim()) { body[k] = v; any = true; }
      });
      if (!any) { clear(); render(); return; }
      if (body.name != null && !body.name.trim()) { noteError = 'An approach needs a name.'; render(); return; }
      api(body, clear, '/api/plan');
    };
    return el('div', { cls: 'plan-form' }, [
      field('name', 'Name', false, 120),
      field('summary', 'Summary', true, 2000),
      field('details', 'How it works', true, 20000),
      setAside ? field('reason', 'Why it was set aside', true, 2000) : null,
      el('div', { cls: 'note-actions' }, [
        el('span', { cls: 'hint', text: 'The agent sees the corrected text. Ctrl+Enter saves.' }),
        el('button', { cls: 'btn small', type: 'button', text: 'Cancel', onclick: function () { clear(); noteError = ''; render(); } }),
        el('button', { cls: 'btn primary small', type: 'button', text: busy ? 'Saving…' : 'Save', onclick: save }),
      ]),
    ]);
  }

  // Long text in the details panel shows its first few lines; "Show more" opens the rest.
  function longText(key, cls, text) {
    var lines = String(text).split('\n').length;
    var long = text.length > 300 || lines > 5;
    if (!long) return [el('div', { cls: cls, text: text })];
    var open = !!opened[key];
    return [
      el('div', { cls: cls + (open ? '' : ' clamped'), text: text }),
      el('button', { cls: 'textbtn more', type: 'button', text: open ? 'Show less' : 'Show more', 'aria-expanded': open ? 'true' : 'false',
        onclick: function () { if (open) delete opened[key]; else opened[key] = true; render(); } }),
    ];
  }

  function drawPanel(st) {
    var box = el('aside', { cls: 'panel inspector' });
    var n = selected != null ? byId(selected) : null;
    if (!n) n = byId(st.current) || data.nodes[data.nodes.length - 1] || null;
    if (!n) {
      box.appendChild(section('Details', null, [el('p', { cls: 'muted', text: 'Click an approach in the tree to see its details and add notes.' })]));
      return box;
    }
    box.setAttribute('data-plan', String(n.id));
    var status = st.status[n.id] || n.status;
    var fixBtn = CAN_EDIT && planEdit !== n.id
      ? el('button', { cls: 'textbtn fix-text', type: 'button', text: 'Correct the text', title: 'Fix this approach\'s name, summary, how it works, or why it was set aside',
        onclick: function () { planEdit = n.id; noteError = ''; ['name', 'summary', 'details', 'reason'].forEach(function (k) { drafts['plan:' + n.id + ':' + k] = n[k] || ''; }); render(); } })
      : null;
    box.appendChild(el('div', { cls: 'section' }, [
      el('div', { cls: 'status-row' }, [statusPill(status), el('span', { cls: 'nid', text: '#' + n.id }), st.current === n.id ? el('span', { cls: 'here', text: 'In use now' }) : null, fixBtn]),
      planEdit === n.id ? planForm(n) : el('div', { cls: 'title', text: n.name }),
      planEdit !== n.id && n.summary ? el('p', { cls: 'summary', text: n.summary }) : null,
      planEdit === n.id ? errorLine() : null,
      hint(MEANS[status] || ''),
    ]));

    var parent = n.parent != null ? byId(n.parent) : null;
    var kv = el('dl', { cls: 'kv' }, [
      el('dt', { text: 'Built on' }), el('dd', { text: parent ? label(parent) : 'Nothing, it is a starting idea' }),
      el('dt', { text: 'First suggested' }), el('dd', { text: fmt(n.createdAt) || 'Unknown' }),
    ]);
    if (n.borrowedFrom.length) {
      kv.appendChild(el('dt', { text: 'Borrows ideas from' }));
      kv.appendChild(el('dd', { text: n.borrowedFrom.map(function (b) { var s = byId(b); return s ? label(s) : '#' + b; }).join(', ') }));
    }
    box.appendChild(section('Overview', null, [kv]));

    var mine = notesOn(n.id);
    box.appendChild(section('Your notes', CAN_EDIT ? (mine.length ? null : 'Write down anything you want to remember about this approach.') : (mine.length ? null : 'No notes in this copy.'), [
      mine.length ? el('ul', { cls: 'notes' }, mine.map(function (x) { return noteItem(x, false); })) : null,
      noteForm('add:plan:' + n.id, n.id, 'Add a note about this approach'),
      planEdit === n.id ? null : errorLine(),
    ]));

    if (n.reason && status !== 'chosen' && status !== 'proposed') box.appendChild(section('Why the agent moved on', null, longText('reason:' + n.id, 'callout', n.reason)));
    if (n.details) box.appendChild(section('How it works', null, longText('details:' + n.id, 'details', n.details)));
    var kids = data.nodes.filter(function (c) { return c.parent === n.id; });
    if (kids.length) box.appendChild(section('Built on top of this', 'Approaches that started from this one. Click one to open it.', [el('ul', {}, kids.map(planLink))]));
    box.appendChild(section('Files the agent changed', 'While this approach was in use.', [n.files.length
      ? el('ul', {}, n.files.map(function (f) { return el('li', { cls: 'mono', text: f }); }))
      : el('p', { cls: 'muted', text: 'None recorded.' })]));
    box.appendChild(section('Saved copies of the code', 'Taken from git when the agent started and stopped using this approach, so the code can be put back to either point later.',
      [el('dl', { cls: 'kv' }, cpRow('When it started', n.checkpoints.start).concat(cpRow('When it was left', n.checkpoints.end)))]));
    box.appendChild(section('What happened', null, [el('ul', { cls: 'hist' }, n.history.map(function (h) {
      return el('li', {}, [el('span', { cls: 'ev-name', text: h.event === 'chosen' ? 'Started using it' : h.event === 'note' ? 'Agent note' : h.event === 'edited' ? 'Text corrected' : h.event }), h.note ? el('span', { cls: 'muted', text: ': ' + h.note }) : null, el('span', { cls: 'when', text: fmt(h.at) })]);
    }))]));
    return box;
  }

  // ----- replay controls -----
  function drawReplay() {
    var max = data.events.length;
    var box = el('div', { cls: 'replay' });
    var play = el('button', { cls: 'btn icon', type: 'button', title: playing ? 'Pause' : 'Replay from the start', 'aria-label': playing ? 'Pause' : 'Replay' }, [icon(playing ? 'pause' : 'play')]);
    play.addEventListener('click', function () {
      if (playing) { stop(); render(); return; }
      if (step >= max) step = 0;
      atEnd = false;
      playing = setInterval(function () {
        step++;
        if (step >= max) { step = max; atEnd = true; stop(); }
        render();
      }, 900);
      render();
    });
    var slider = el('input', { type: 'range', min: '0', max: String(max), value: String(step), 'aria-label': 'Replay step' });
    slider.addEventListener('input', function () { stop(); step = Number(slider.value); atEnd = step >= max; render(); });
    var now = el('button', { cls: 'btn icon', type: 'button', title: 'Back to now', 'aria-label': 'Back to now' }, [icon('end')]);
    now.addEventListener('click', backToNow);
    box.appendChild(el('span', { cls: 'replay-label', text: 'Replay history' }));
    box.appendChild(play);
    box.appendChild(slider);
    box.appendChild(el('span', { cls: 'pos', text: 'step ' + step + ' / ' + max }));
    box.appendChild(now);
    var e = data.events[step - 1];
    var txt = !max ? [el('span', { text: 'Nothing to replay yet.' })]
      : step === 0 ? [el('span', { text: 'Before the first approach was suggested.' })]
      : [el('b', { text: (step >= max ? 'Latest step: ' : 'Step ' + step + ': ') }), sentence(e), e.at ? el('span', { cls: 'when', text: '  ' + fmt(e.at) }) : null];
    return [box, el('div', { cls: 'step', 'aria-live': 'polite' }, txt)];
  }
  function backToNow() { stop(); step = data.events.length; atEnd = true; render(); }
  function stop() { if (playing) { clearInterval(playing); playing = null; } }
  function pastBanner() {
    var max = data.events.length;
    if (step >= max) return null;
    var e = data.events[step - 1];
    return el('div', { cls: 'past', role: 'status' }, [
      el('b', { text: playing ? 'Replaying.' : 'You are looking at the past.' }),
      el('span', { text: ' The tree shows how things stood at step ' + step + ' of ' + max + (e && e.at ? ' (' + fmt(e.at) + ')' : '') + '.' }),
      el('button', { cls: 'btn small', type: 'button', text: 'Back to now', onclick: backToNow }),
    ]);
  }

  // ----- timeline, notes list and files -----
  function drawTimeline() {
    var box = el('section', { cls: 'panel timeline', id: 'history' }, [
      el('div', { cls: 'panel-head' }, [el('h2', { text: 'How it was built' }), el('span', { cls: 'count', text: plural(data.events.length, 'step', 'steps') + ', oldest first' })]),
      hintBar('Click a step to see the tree as it was then.'),
    ]);
    if (!data.events.length) { box.appendChild(el('p', { cls: 'pad muted', text: 'The story fills in as approaches are suggested and picked.' })); return box; }
    var ol = el('ol');
    data.events.forEach(function (e, i) {
      var cls = 'ev ' + (i < step ? 'past-ev' : 'future') + (i === step - 1 ? ' at' : '');
      var li = el('li', { cls: cls, tabindex: '0' }, [
        el('span', { cls: 'n', text: String(i + 1) }),
        el('span', { cls: 'txt' }, [el('span', { cls: 'dot ' + e.event }), sentence(e)]),
        el('span', { cls: 'when', text: fmt(e.at) }),
      ]);
      var go = function () { stop(); step = i + 1; atEnd = step >= data.events.length; if (e.id != null) selected = e.id; render(); };
      li.addEventListener('click', go);
      li.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
      ol.appendChild(li);
    });
    box.appendChild(el('div', { cls: 'scroll' }, [ol]));
    return box;
  }

  function drawNotes() {
    var list = data.notes.slice().reverse();
    var box = el('section', { cls: 'panel notes-panel', id: 'notes' }, [
      el('div', { cls: 'panel-head' }, [el('h2', { text: 'Your notes' }),
        el('span', { cls: 'count', text: list.length ? plural(list.length, 'note', 'notes') + ', newest first' : '' })]),
      hintBar(CAN_EDIT
        ? 'Record decisions, reminders or anything to check later. Notes are saved on this computer, and the agent sees them at the start of its next session.'
        : 'Notes written in the live viewer.'),
    ]);
    var body = el('div', { cls: 'pad' });
    if (CAN_EDIT) {
      var sel = el('select', { cls: 'about', 'aria-label': 'What the note is about' }, [el('option', { value: '', text: 'The whole project' })].concat(
        data.nodes.map(function (n) { return el('option', { value: String(n.id), text: label(n) }); })));
      sel.value = drafts.about || '';
      sel.addEventListener('change', function () { drafts.about = sel.value; });
      var save = function () { saveNew('add:project', drafts.about ? Number(drafts.about) : null); };
      body.appendChild(el('div', { cls: 'note-form' }, [
        el('label', { cls: 'about-row' }, [el('span', { cls: 'muted', text: 'About' }), sel]),
        noteBox('add:project', 'Write a note: a decision, a reminder, something to check later', save),
        saveRow(save, 'Ctrl+Enter saves.'),
      ]));
      var err = errorLine();
      if (err) body.appendChild(err);
    } else if (!list.length) {
      body.appendChild(el('p', { cls: 'muted', text: 'No notes in this copy.' }));
    }
    if (list.length) body.appendChild(el('ul', { cls: 'notes' }, list.map(function (x) { return noteItem(x, true); })));
    box.appendChild(el('div', { cls: 'scroll tall' }, [body]));
    return box;
  }

  // ----- the files table, with each file's record of going stale -----
  function watched(r) { return r.status !== 'unwatched'; }
  function outOfDate(r) { return r.status !== 'current' && r.status !== 'unwatched'; }
  // A file with no entries in the stale log. The log only covers the time
  // since it began, so say that, not "never".
  function noStale(since) {
    var why = since ? 'The stale log began ' + fmt(since) + '. Anything before that was not recorded.' : 'Nothing recorded yet.';
    return el('span', { cls: 'muted none-yet', title: why }, [
      el('span', { text: 'None logged' }),
      el('span', { cls: 'last', text: since ? 'Not tracked before ' + fmt(since) : 'Not tracked yet' })]);
  }

  // "12 before tracking, 3 made since", plus older commits that a merge brought in.
  function commitCount(all, before) {
    var merged = before.filter(function (c) { return c.merged; }).length;
    var since = all.length - before.length;
    return before.length + ' before tracking' + (merged ? ' (' + merged + ' merged in later)' : '') + (since ? ', ' + since + ' made since' : '');
  }

  function times(n) { return n === 1 ? 'once' : n === 2 ? 'twice' : n + ' times'; }
  var STALE_WHAT = {
    modified: 'Edited', whitespace: 'Only spacing changed', 'outside-range': 'Edited outside the part it read',
    deleted: 'Deleted', moved: 'Moved', binary: 'Changed (not a text file)', large: 'Changed (too big to compare)',
  };
  var STALE_HOW = {
    warned: 'The agent was warned.',
    'edit-stopped': 'An edit on the old copy was stopped.',
    reread: 'The agent re-read it before a warning went out.',
  };
  var STATUS_WORD = { stale: 'changed', current: 'up to date', unwatched: 'not watched now', 'outside-range': 'changed elsewhere', whitespace: 'spacing only' };
  function staleLine(e) {
    var what = STALE_WHAT[e.type] || 'Changed';
    if (e.type === 'moved' && e.to) what += ' to ' + e.to;
    if (e.added != null && (e.added || e.removed)) what += ' (' + (e.added ? '+' + e.added : '') + (e.added && e.removed ? ', ' : '') + (e.removed ? '-' + e.removed : '') + ' lines)';
    return el('li', {}, [el('span', { cls: 'when', text: fmt(e.at) }), el('span', { text: what + '. ' + (STALE_HOW[e.how] || 'The agent was told.') })]);
  }
  function drawFiles() {
    var f = data.files || { rows: [] };
    var now = f.rows.filter(watched);
    var changed = now.filter(outOfDate).length;
    var total = f.staleTotal || 0;
    var bits = [];
    if (now.length) bits.push(plural(now.length, 'file', 'files') + ' in its latest session, ' + changed + ' out of date');
    if (total) bits.push('went stale ' + times(total) + ' in all');
    var box = el('section', { cls: 'panel files', id: 'files' }, [
      el('div', { cls: 'panel-head' }, [el('h2', { text: 'Files the agent read' }),
        el('span', { cls: 'count', text: bits.join('; ') })]),
      hintBar('"Changed" means the file was edited after the agent read it, so the agent\'s copy is out of date. stale-context warns the agent before it relies on that copy. "Went stale" keeps a record of each time, even after the agent re-reads the file.'),
    ]);
    var web = webList(f.web || []);
    if (!f.rows.length) {
      box.appendChild(el('p', { cls: 'pad muted', text: 'No files tracked yet. They appear once the agent reads files with the hooks turned on.' }));
      if (web) box.appendChild(web);
      return box;
    }
    var body = el('tbody', {});
    f.rows.forEach(function (r) {
      var s = r.stale || { count: 0, events: [] };
      var open = openFile === r.path && s.count > 0;
      var staleCell = s.count
        ? el('button', { cls: 'stale-n' + (open ? ' on' : ''), type: 'button', 'aria-expanded': open ? 'true' : 'false',
          title: open ? 'Hide when it went stale' : 'Show when it went stale',
          onclick: function () { openFile = open ? null : r.path; render(); } }, [
          el('span', { cls: 'n', text: times(s.count) }), el('span', { cls: 'last', text: 'last ' + fmt(s.last) })])
        : noStale(f.logSince);
      body.appendChild(el('tr', { cls: open ? 'open' : '' }, [
        el('td', {}, [el('span', { cls: 'badge ' + r.status, text: STATUS_WORD[r.status] || r.status })]),
        el('td', { cls: 'path mono', text: r.path }),
        el('td', { cls: 'stale-cell' }, [staleCell]),
        el('td', { cls: 'when', text: r.seen || '' }),
      ]));
      if (open) {
        var shown = s.events || [];
        body.appendChild(el('tr', { cls: 'stale-detail' }, [el('td', { colspan: '4' }, [
          el('ul', { cls: 'stale-list' }, shown.map(staleLine)),
          s.count > shown.length ? el('p', { cls: 'muted small', text: 'Showing the latest ' + shown.length + ' of ' + s.count + '.' }) : null,
        ])]));
      }
    });
    box.appendChild(el('div', { cls: 'scroll' }, [el('table', {}, [
      el('thead', {}, [el('tr', {}, [el('th', { text: 'Status' }), el('th', { text: 'File' }), el('th', { text: 'Went stale' }), el('th', { text: 'What it read' })])]),
      body,
    ])]));
    if (web) box.appendChild(web);
    return box;
  }

  // Pages read with WebFetch. Shown as text, not links: they are only a record.
  function webList(list) {
    if (!list.length) return null;
    return el('div', { cls: 'web-reads' }, [
      el('h3', { text: 'Read from the web' }),
      el('p', { cls: 'muted small', text: 'Pages the agent read. A page can change without stale-context knowing, so these are a record only, not watched.' }),
      el('ul', {}, list.map(function (w) {
        return el('li', {}, [el('span', { cls: 'mono url', text: w.url }),
          el('span', { cls: 'when', text: fmt(w.at) + (w.count > 1 ? ' · ' + times(w.count) : '') })]);
      })),
    ]);
  }

  function legend() {
    var l = el('div', { cls: 'legend' });
    STATUSES.forEach(function (s) { l.appendChild(el('span', { title: MEANS[s] }, [el('span', { cls: 'sw ' + s }), WORDS[s]])); });
    l.appendChild(el('span', { title: 'The approach at the arrow borrowed an idea from the one where the line starts.' }, [el('span', { cls: 'dash' }), 'Borrowed an idea']));
    return l;
  }

  function render() {
    var scrollTree = document.querySelector('.tree-wrap');
    var keep = scrollTree ? [scrollTree.scrollLeft, scrollTree.scrollTop] : null;
    var lists = Array.prototype.map.call(document.querySelectorAll('.scroll'), function (s) { return s.scrollTop; });
    var oldPanel = document.querySelector('.inspector');
    var panelKeep = oldPanel ? [oldPanel.getAttribute('data-plan'), oldPanel.scrollTop] : null;
    // Keep typing undisturbed when the page redraws.
    var active = document.activeElement;
    var focusKey = active && active.getAttribute ? active.getAttribute('data-key') : null;
    var sel = focusKey ? [active.selectionStart, active.selectionEnd] : null;
    var st = stateAt(step);
    var app = document.getElementById('app');
    var treePanel = el('section', { cls: 'panel', id: 'tree' }, [
      el('div', { cls: 'panel-head' }, [el('h2', { text: 'Approaches the agent considered' }), legend()]),
      hintBar('Each card is one approach. Lines go down to the approaches built on it. Hover a colour to see what it means, and click a card for details and notes.'),
      pastBanner(),
      drawTree(st),
    ].concat(drawReplay()));
    var page = el('div', { cls: 'page' }, [
      topbar(),
      el('main', { cls: 'wrap' }, [
        pageHead(),
        helpCard(),
        overview(st),
        drawHistory(),
        el('div', { cls: 'layout' }, [treePanel, drawPanel(st)]),
        el('div', { cls: 'lower' }, [drawNotes(), drawTimeline()]),
        el('div', { cls: 'lower one' }, [drawFiles()]),
        el('footer', { text: MODE === 'live'
          ? 'This page only answers this computer. Your notes are saved with the plan tree on this computer.'
          : 'A saved copy of the plan viewer from stale-context. It does not update, and notes cannot be changed here.' }),
      ]),
    ]);
    app.replaceChildren(page);
    var t = document.querySelector('.tree-wrap');
    if (t && keep) { t.scrollLeft = keep[0]; t.scrollTop = keep[1]; }
    Array.prototype.forEach.call(document.querySelectorAll('.scroll'), function (s, i) { if (lists[i] != null) s.scrollTop = lists[i]; });
    var newPanel = document.querySelector('.inspector');
    if (newPanel && panelKeep && newPanel.getAttribute('data-plan') === panelKeep[0]) newPanel.scrollTop = panelKeep[1];
    if (focusKey && /^[a-z0-9:]+$/.test(focusKey)) {
      var back = document.querySelector('[data-key="' + focusKey + '"]');
      if (back) { back.focus(); try { back.setSelectionRange(sel[0], sel[1]); } catch (e) { /* not a text box */ } }
    }
  }

  function setData(d) {
    data = d;
    if (!data.notes) data.notes = [];
    lastJson = JSON.stringify([d.nodes, d.current, d.events, d.files, d.notes, d.history]);
    if (atEnd && !playing) step = data.events.length;
    else step = Math.min(step, data.events.length);
    if (editing != null && !data.notes.some(function (x) { return x.id === editing; })) editing = null;
  }

  // The page updates only when you ask: press Refresh (or reload the page).
  // Nothing here checks the server on a timer.
  function refresh() {
    if (MODE !== 'live' || refreshing) return;
    refreshing = true; refreshMsg = '';
    render();
    fetch('/data.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('bad');
      return r.json();
    }).then(function (d) {
      if (!d.notes) d.notes = [];
      var key = JSON.stringify([d.nodes, d.current, d.events, d.files, d.notes, d.history]);
      var same = key === lastJson;
      refreshing = false; live = true;
      setData(d);
      refreshMsg = same ? 'Nothing new, ' + clock(d.generatedAt) : 'Updated ' + clock(d.generatedAt);
      render();
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(function () { refreshTimer = null; refreshMsg = ''; render(); }, 4000);
    }).catch(function () {
      refreshing = false; live = false;
      render();
    });
  }

  render();
  if (MODE === 'live') {
    lastJson = JSON.stringify([data.nodes, data.current, data.events, data.files, data.notes, data.history]);
  }
})();
