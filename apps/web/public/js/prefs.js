/* Add Dots PDF — Preferences
   --------------------------
   One place for the app's settings, as Acrobat's Edit › Preferences and
   Word's File › Options have it: Menu › Preferences… (Ctrl+,). A list of
   sections down the left, each one's settings on the right; a change takes
   effect at once, everywhere, and is kept on this device.

     General       interface language (js/i18n.js), measurement units
     Appearance    light, dark or the system's interface, accent colour,
                   reading theme, canvas colour
     Page display  two pages side by side, cover page, pasteboard, marks on
                   thumbnails
     Editing       rulers, grid, snap to grid, snap to objects
     Text          the font and size new text starts in

   Most of these were set elsewhere already (the Properties panel, the View
   ribbon) and still are; this dialog drives the same switches, on the
   document in view, so the two always agree. Reset puts every one back.

   The accent colour, the system interface and the text defaults are this
   file's own, kept in localStorage and put in place in every window (each
   document tab is a frame of its own, js/tabs.js). */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[prefs] core bridge missing'); return; }
  const L = window.ADDDOTS_I18N || null;

  const K = {
    accent: 'adddots.accent',
    uiMode: 'adddots.uiMode',
    font: 'adddots.textFont',
    size: 'adddots.textSize'
  };
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function put(k, v) {
    try { if (v == null || v === '') localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* this window only */ }
  }
  const esc = function (t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  /* ---------------- the accent colour ---------------- */

  const ACCENTS = [
    ['', 'Violet', '#7B5CFF'],
    ['#2F6FED', 'Blue'],
    ['#0E8A9A', 'Teal'],
    ['#2E9E4F', 'Green'],
    ['#E8710A', 'Orange'],
    ['#D93025', 'Red'],
    ['#C2185B', 'Pink'],
    ['#5F6368', 'Graphite']
  ];
  function applyAccent() {
    const v = get(K.accent);
    const ok = v && /^#[0-9A-Fa-f]{6}$/.test(v) ? v : '';
    const root = document.documentElement.style;
    if (ok) {
      root.setProperty('--accent', ok);
      root.setProperty('--btn', ok);
    } else {
      root.removeProperty('--accent');
      root.removeProperty('--btn');
    }
  }
  applyAccent();

  /* ---------------- light, dark or the system's ---------------- */

  const dark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function uiMode() { const m = get(K.uiMode); return m === 'dark' || m === 'system' ? m : m === 'light' ? 'light' : null; }
  /* through core's own switch (btnUi), which keeps the choice and tells the
     other windows */
  function applyUi() {
    const m = uiMode();
    if (!m) return;
    const want = m === 'system' ? (dark && dark.matches ? 'dark' : 'light') : m;
    if (document.body.dataset.ui === want) return;
    const b = document.getElementById('btnUi');
    if (b) b.click(); else document.body.dataset.ui = want;
  }
  if (dark) {
    const follow = function () { if (uiMode() === 'system') applyUi(); };
    if (dark.addEventListener) dark.addEventListener('change', follow); else if (dark.addListener) dark.addListener(follow);
  }

  /* ---------------- what new text starts in ---------------- */

  function applyText() {
    const S = X.S, $ = X.$;
    if (!S || !$) return;
    const f = get(K.font), z = parseFloat(get(K.size));
    const sel = $('txFont');
    if (f && sel && [].some.call(sel.options, function (o) { return o.value === f; })) { S.font = f; sel.value = f; }
    if (z > 0 && z < 400) { S.size = z; if ($('txSize')) $('txSize').value = String(z); }
  }

  X.on('ready', function () {
    applyUi();
    applyText();
  });
  window.addEventListener('storage', function (e) {
    if (e.key === K.accent) applyAccent();
    if (e.key === K.uiMode) applyUi();
    if (e.key === K.font || e.key === K.size) applyText();
  });

  /* ---------------- the document in view ---------------- */

  /* this window, or the active tab's frame (as the top bar finds it) */
  function docWin() {
    try {
      const a = X.tabs && X.tabs.list ? X.tabs.list().filter(function (t) { return t.active; })[0] : null;
      if (a && a.id) {
        const f = X.tabs.frame(a.id);
        if (f && f.contentWindow && f.contentWindow.ADDPDF) return f.contentWindow;
      }
    } catch (e) { /* the frame is still loading */ }
    return window;
  }
  function A() { return docWin().ADDPDF || X; }
  function btn(id) { return docWin().document.getElementById(id); }
  function isOn(id) { const b = btn(id); return !!(b && (b.classList.contains('on') || b.getAttribute('aria-pressed') === 'true')); }
  function press(id) { const b = btn(id); if (b && !b.disabled) b.click(); }

  /* ---------------- the dialog ---------------- */

  const SECTIONS = [
    ['general', 'General', '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'],
    ['look', 'Appearance', '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>'],
    ['pages', 'Page display', '<rect x="3" y="5" width="8" height="14" rx="1"/><rect x="13" y="5" width="8" height="14" rx="1"/>'],
    ['edit', 'Editing', '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'],
    ['text', 'Text', '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>']
  ];
  const svg = function (d) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
  };
  const sw = function (id, label, note) {
    return '<label class="pfrow pfsw"><span class="pftxt"><b>' + esc(label) + '</b>' + (note ? '<small>' + esc(note) + '</small>' : '') +
      '</span><span class="ppsw"><input type="checkbox" role="switch" id="' + id + '"><i aria-hidden="true"></i></span></label>';
  };
  const field = function (label, control, note) {
    return '<div class="pfrow"><span class="pftxt"><b>' + esc(label) + '</b>' + (note ? '<small>' + esc(note) + '</small>' : '') + '</span>' + control + '</div>';
  };
  const choice = function (name, opts) {
    return '<div class="pfseg" role="radiogroup">' + opts.map(function (o) {
      return '<label><input type="radio" name="' + name + '" value="' + o[0] + '"><span>' + (o[2] ? svg(o[2]) : '') + esc(o[1]) + '</span></label>';
    }).join('') + '</div>';
  };

  function body() {
    const langs = L ? L.langs : [{ code: 'en', name: 'English', english: 'English' }];
    const GF = window.ADDDOTS_FONTS;
    const units = (A().rulers && A().rulers.units ? A().rulers.units() : [{ id: 'mm', name: 'Millimetres' }]);
    return '' +
      '<section data-sec="general"><h3>General</h3>' +
        field('Language', '<select class="wdsel pfsel" id="prLang" aria-label="Language">' +
          '<option value="system">System default</option>' +
          langs.map(function (l) {
            return '<option value="' + l.code + '">' + esc(l.name + (l.name !== l.english ? ' — ' + l.english : '')) + '</option>';
          }).join('') + '</select>',
          'The menus, buttons and messages. Your documents are never changed.') +
        field('Units', '<select class="wdsel pfsel" id="prUnits">' + units.map(function (u) {
          return '<option value="' + u.id + '">' + esc(u.name) + '</option>';
        }).join('') + '</select>', 'For the rulers, sizes, positions and the Move dialog.') +
      '</section>' +
      '<section data-sec="look"><h3>Appearance</h3>' +
        '<div class="pfblock"><b>Interface theme</b>' + choice('prUi', [
          ['light', 'Light', '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'],
          ['dark', 'Dark', '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'],
          ['system', 'Use system setting', '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>']
        ]) + '</div>' +
        '<div class="pfblock"><b>Accent colour</b><div class="pfaccents" role="radiogroup" aria-label="Accent colour">' +
          ACCENTS.map(function (a) {
            return '<button type="button" role="radio" data-accent="' + a[0] + '" title="' + esc(a[1]) + '" aria-label="' + esc(a[1]) +
              '" style="--sw:' + (a[0] || a[2]) + '"></button>';
          }).join('') + '</div></div>' +
        '<div class="pfblock"><b>Reading theme</b><small>How the pages look while you read; the file itself is not changed.</small>' + choice('prTheme', [
          ['paper', 'Paper'], ['sepia', 'Sepia'], ['dark', 'Night']
        ]) + '</div>' +
        '<div class="pfblock"><b>Canvas colour</b><small>Round the pages, on screen only.</small>' + choice('prCanvas', [
          ['', 'Default'], ['white', 'White'], ['light', 'Light'], ['dark', 'Dark']
        ]) + '</div>' +
      '</section>' +
      '<section data-sec="pages"><h3>Page display</h3>' +
        sw('prSpread', 'Two pages side by side', 'As a printed book is read.') +
        sw('prCover', 'Cover page on its own', 'With two pages side by side: page 1 alone, then pairs.') +
        sw('prBoard', 'Pasteboard', 'Room round each page to keep objects on.') +
        sw('prThumbMarks', 'Marks on thumbnails', 'Show your drawings and notes in the page thumbnails.') +
      '</section>' +
      '<section data-sec="edit"><h3>Editing</h3>' +
        sw('prRulers', 'Rulers', 'Along the top and left of the pages (Ctrl+R).') +
        sw('prGrid', 'Grid', 'Gridlines over the pages (Ctrl+\').') +
        sw('prGridSnap', 'Snap to grid', 'Drawing and moving keep to the gridlines.') +
        sw('prSnap', 'Snap to objects', 'Anchors, ends, middles, crossings, edges and guides (F3).') +
        field('Grid spacing', '<button type="button" class="wdbtn" id="prGridSet">Grid spacing…</button>') +
      '</section>' +
      '<section data-sec="text"><h3>Text</h3>' +
        field('Font for new text', '<select class="wdsel pfsel" id="prFont" aria-label="Font for new text">' +
          (GF ? GF.options() : '<option value="helv">Helvetica</option><option value="times">Times</option><option value="cour">Courier</option>') +
          '</select>', 'Any font can hold text in any language: Malayalam, Hindi, Chinese…') +
        field('Size for new text', '<span class="pfunit"><input class="wdin" id="prSize" inputmode="decimal" aria-label="Size for new text"><em>pt</em></span>') +
      '</section>';
  }

  let open = null;
  function close() {
    if (!open) return;
    const o = open;
    open = null;
    o.wrap.remove();
    document.removeEventListener('keydown', o.key, true);
    if (o.was && o.was.focus) try { o.was.focus(); } catch (e) { /* gone */ }
  }

  function paint(box) {
    const a = A();
    const q = function (id) { return box.querySelector('#' + id); };
    q('prLang').value = L ? L.choice() : 'en';
    if (a.rulers && a.rulers.unit) q('prUnits').value = a.rulers.unit();
    const ui = uiMode() || (document.body.dataset.ui === 'dark' ? 'dark' : 'light');
    box.querySelectorAll('input[name="prUi"]').forEach(function (r) { r.checked = r.value === ui; });
    const ac = get(K.accent) || '';
    box.querySelectorAll('[data-accent]').forEach(function (b) {
      const on = b.dataset.accent === ac;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const th = docWin().document.body.dataset.theme || 'paper';
    box.querySelectorAll('input[name="prTheme"]').forEach(function (r) { r.checked = r.value === th; });
    const cv = docWin().document.body.dataset.canvas || '';
    box.querySelectorAll('input[name="prCanvas"]').forEach(function (r) { r.checked = r.value === cv; });
    const S = a.S || {};
    q('prSpread').checked = !!S.spread;
    q('prCover').checked = !!S.cover;
    q('prCover').disabled = !S.spread;
    q('prBoard').checked = !!S.board;
    q('prThumbMarks').checked = S.thumbMarks !== false;
    q('prRulers').checked = !!(a.rulers && a.rulers.on());
    q('prGrid').checked = !!(a.grid && a.grid.shown());
    q('prGridSnap').checked = !!(a.grid && a.grid.snapping());
    const snap = btn('snapOn');
    q('prSnap').checked = !!(snap && (snap.classList.contains('on') || snap.getAttribute('aria-pressed') === 'true'));
    q('prSnap').disabled = !snap;
    q('prFont').value = S.font || get(K.font) || 'helv';
    q('prSize').value = String(S.size || get(K.size) || 11);
  }

  function change(box, e) {
    const t = e.target, a = A(), dw = docWin();
    const id = t.id, name = t.name;
    if (id === 'prLang' && L) L.set(t.value);
    else if (id === 'prUnits' && a.rulers) a.rulers.setUnit(t.value);
    else if (name === 'prUi') {
      put(K.uiMode, t.value);
      applyUi();
      if (dw !== window && dw.ADDPDF) { /* the tab follows through the shared setting */ }
    } else if (name === 'prTheme') {
      /* core cycles Paper → Sepia → Night with its button; round to the one wanted */
      for (let i = 0; i < 3 && dw.document.body.dataset.theme !== t.value; i++) press('btnTheme');
    } else if (name === 'prCanvas') {
      const b = dw.document.querySelector('[data-canvas="' + t.value + '"]');
      if (b) b.click();
      else {
        put('adpdf.canvas', t.value);
        if (t.value) dw.document.body.dataset.canvas = t.value; else delete dw.document.body.dataset.canvas;
      }
    } else if (id === 'prSpread') { if (a.setSpread) a.setSpread(t.checked); else press('btnSpread'); }
    else if (id === 'prCover') { if (a.setCover) a.setCover(t.checked); else press('btnCover'); }
    else if (id === 'prBoard') { if (!!(a.S && a.S.board) !== t.checked) press('btnBoard'); }
    else if (id === 'prThumbMarks' && a.setThumbMarks) a.setThumbMarks(t.checked);
    else if (id === 'prRulers' && a.rulers) a.rulers.toggle(t.checked);
    else if (id === 'prGrid' && a.grid) a.grid.show(t.checked);
    else if (id === 'prGridSnap' && a.grid) a.grid.setSnap(t.checked);
    else if (id === 'prSnap') {
      const b = btn('snapOn');
      if (b && (b.classList.contains('on') || b.getAttribute('aria-pressed') === 'true') !== t.checked) b.click();
    } else if (id === 'prFont') { put(K.font, t.value); applyText(); if (dw !== window && dw.ADDPDF) applyTextIn(dw); }
    else if (id === 'prSize') {
      const v = parseFloat(String(t.value).replace(',', '.'));
      if (v > 0 && v < 400) { put(K.size, String(v)); applyText(); if (dw !== window && dw.ADDPDF) applyTextIn(dw); }
    }
    setTimeout(function () { if (open) paint(box); }, 60);
  }
  /* a tab's frame takes the text defaults at once too (the storage event
     reaches it as well; this is for the tab in view, without waiting) */
  function applyTextIn(w) {
    try {
      const S = w.ADDPDF.S, sel = w.document.getElementById('txFont'), sz = w.document.getElementById('txSize');
      const f = get(K.font), z = parseFloat(get(K.size));
      if (f && sel) { S.font = f; sel.value = f; }
      if (z > 0 && z < 400) { S.size = z; if (sz) sz.value = String(z); }
    } catch (e) { /* the frame is busy */ }
  }

  function reset() {
    close();
    const ask = X.dialog ? X.dialog({
      title: 'Reset all preferences',
      body: '<p class="wdmsg">Put every preference back as it was when the app was new? Your documents are not affected.</p>',
      ok: 'Reset'
    }) : Promise.resolve(window.confirm('Reset all preferences?'));
    Promise.resolve(ask).then(function (yes) {
      if (!yes) return;
      ['adddots.lang', K.accent, K.uiMode, K.font, K.size, 'adpdf-ui', 'adpdf-reading', 'adpdf.canvas', 'adpdf.spread', 'adpdf.cover',
        'adpdf.thumbMarks', 'adpdf.rulers', 'adpdf.rulerUnit', 'adpdf.grid', 'adpdf.gridSnap', 'adpdf.gridStep', 'adpdf.nudge'
      ].forEach(function (k) { put(k, null); });
      location.reload();
    });
  }

  function show(at) {
    if (open) { if (at) pick(open.box, at); return; }
    const wrap = document.createElement('div');
    wrap.className = 'wdwrap';
    wrap.innerHTML =
      '<div class="wdbox pfbox" role="dialog" aria-modal="true" aria-labelledby="pfTitle">' +
        '<div class="wdhead"><h2 class="wdtitle" id="pfTitle">Preferences</h2>' +
        '<button type="button" class="wdx" aria-label="Close">' +
        '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
        '<div class="pfmain">' +
          '<nav class="pfnav" role="tablist" aria-orientation="vertical" aria-label="Sections">' + SECTIONS.map(function (s) {
            return '<button type="button" role="tab" data-go="' + s[0] + '">' + svg(s[2]) + '<span>' + esc(s[1]) + '</span></button>';
          }).join('') + '</nav>' +
          '<div class="pfpane">' + body() + '</div>' +
        '</div>' +
        '<div class="pffoot"><button type="button" class="wdbtn" id="prReset">Reset all preferences</button>' +
        '<button type="button" class="wdbtn wdok" id="prDone">Done</button></div>' +
      '</div>';
    const box = wrap.firstChild;
    document.body.appendChild(wrap);
    const key = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    open = { wrap: wrap, box: box, key: key, was: document.activeElement };
    document.addEventListener('keydown', key, true);
    wrap.addEventListener('pointerdown', function (e) { if (e.target === wrap) close(); });
    box.querySelector('.wdx').addEventListener('click', close);
    box.querySelector('#prDone').addEventListener('click', close);
    box.querySelector('#prReset').addEventListener('click', reset);
    box.querySelector('#prGridSet').addEventListener('click', function () {
      const a = A();
      close();
      if (a.grid && a.grid.settings) a.grid.settings();
    });
    box.querySelector('.pfnav').addEventListener('click', function (e) {
      const b = e.target.closest('[data-go]');
      if (b) pick(box, b.dataset.go);
    });
    box.querySelector('.pfnav').addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const tabs = [].slice.call(box.querySelectorAll('[data-go]'));
      const i = tabs.indexOf(document.activeElement);
      const n = tabs[(i + (e.key === 'ArrowDown' ? 1 : tabs.length - 1)) % tabs.length];
      pick(box, n.dataset.go);
      n.focus();
    });
    box.querySelector('.pfaccents').addEventListener('click', function (e) {
      const b = e.target.closest('[data-accent]');
      if (!b) return;
      put(K.accent, b.dataset.accent);
      applyAccent();
      paint(box);
    });
    box.addEventListener('change', function (e) { change(box, e); });
    paint(box);
    pick(box, at || 'general');
    const first = box.querySelector('.pfnav [aria-selected="true"]');
    if (first) first.focus();
  }
  function pick(box, sec) {
    box.querySelectorAll('[data-go]').forEach(function (b) {
      const on = b.dataset.go === sec;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    box.querySelectorAll('.pfpane section').forEach(function (s) { s.hidden = s.dataset.sec !== sec; });
  }

  /* opened in the window the top bar is in (a tab's frame asks its parent) */
  function openPrefs(at) {
    try {
      if (window.top !== window && window.top.ADDPDF && window.top.ADDPDF.prefs) { window.top.ADDPDF.prefs.open(at); return; }
    } catch (e) { /* not ours: here, then */ }
    show(at);
  }
  X.prefs = { open: openPrefs, close: close };

  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === ',') {
      e.preventDefault();
      openPrefs();
    }
  });
})();
