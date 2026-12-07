/* Add Dots PDF — the Pen on the Photo tab: paths made selections, as Photoshop's
   ------------------------------------------------------------------------
   On the Photo tab the Pen (js/pen.js) draws work paths, as Photoshop's Pen
   in Path mode does: anchor points and Bézier handles, click for a corner,
   drag for a smooth point, click the first point to close. The path is a
   'pen' mark with wp set: kept with the document and undone like any other
   mark, edited by the same Pen, Add, Delete and Convert Anchor Point and
   Direct Selection as every Pen path, but never painted (engine
   painters/pen.ts), not picked by Select and not in Layers.

     Path Selection (A)       a whole path: click it, Shift adds, drag a box;
                              drag moves, Alt drags a copy, Delete removes
     Direct Selection (A, Shift+A goes between the two): its points and handles
     Ctrl+Enter               the path made a selection of the photo under it
                              (Make Selection), with marching ants:
                              Shift adds to the selection, Alt takes away,
                              Shift+Alt keeps where they cross
     Make Selection…          the same with Photoshop's choices: feather
                              radius, anti-aliased, and the operation

   The selection is js/pxsel.js's (X.pxSel.fromPaths): the photo's own
   pixels, so Delete, Cut, Copy, Paste, Ctrl+drag to move the pixels,
   Inverse (Ctrl+Shift+I), Deselect (Ctrl+D), Feather, Fill, Layer via Copy
   and the rest are the ones the selection tools have, and so is undo. The
   path stays as it was: it hides (as Photoshop deselects it) until a path
   tool is used on the page again. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[photopath] core bridge missing'); return; }

  const KEEP = 'adpdf.photopath';
  const PATH_TOOLS = { pen: 1, pathsel: 1, vdirect: 1, vconv: 1, vadd: 1, vdel: 1 };

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    if (!X.penEdit || !X.pxSel || !X.pxSel.fromPaths) { console.error('[photopath] js/pen.js or js/pxsel.js missing'); return; }

    const opt = { feather: 0, aa: true };
    try { Object.assign(opt, JSON.parse(localStorage.getItem(KEEP) || '{}')); } catch (e) { /* the defaults */ }
    const keepOpt = function () { try { localStorage.setItem(KEEP, JSON.stringify(opt)); } catch (e) { /* this session only */ } };

    const photoWs = function () { return document.body.classList.contains('photo-ws'); };
    const typing = function (t) {
      return !!(t && (t.isContentEditable || (t.matches && t.matches('input,textarea,select,[contenteditable],[contenteditable] *'))));
    };
    const isWork = function (s) { return !!s && s.t === 'pen' && !!s.wp && !s.hide && !s.locked && !!s.pts && s.pts.length >= 4; };

    /* ---------------- which paths ---------------- */

    /** The paths Make Selection takes: the one being drawn (ended where it
        is), else the work paths in hand, else every work path on the page in
        view, as Photoshop takes the whole Work Path. */
    function pathsToUse() {
      if (X.penEdit.drawing()) X.penEdit.finishDrawing();
      const h = X.penEdit.inHand();
      if (h) return { it: h.it, idx: h.idx.filter(function (i) { return isWork(h.it.shapes[i]); }) };
      const it = S.items[S.current - 1];
      if (!it) return null;
      const idx = [];
      it.shapes.forEach(function (s, i) { if (isWork(s)) idx.push(i); });
      return { it: it, idx: idx };
    }

    /* ---------------- Make Selection ---------------- */

    function makeSelection(how, o) {
      o = o || {};
      const use = pathsToUse();
      if (!use || !use.idx.length) {
        X.toast('Draw a path over a photo with the Pen (P) first; Ctrl+Enter then makes it a selection');
        return Promise.resolve(false);
      }
      const it = use.it;
      const paths = use.idx.map(function (i) { const s = it.shapes[i]; return { it: it, pts: s.pts, open: !!s.open }; });
      const feather = o.feather != null ? o.feather : opt.feather;
      const aa = o.aa != null ? o.aa : opt.aa;
      return X.pxSel.fromPaths(paths, { how: how || 'new', feather: feather, aa: aa }).then(function (n) {
        if (n == null) { X.toast('The path is not over a photo: draw it on the photo whose pixels it should select'); return false; }
        /* the path let go and hidden, as Photoshop deselects it: the ants show */
        X.penEdit.clear();
        document.body.classList.add('wpaths-off');
        X.drawShapes(it);
        if (!n) X.toast(how === 'sub' || how === 'int' ? 'Nothing is left selected' : 'The path selects none of the photo’s pixels');
        else X.toast(n.toLocaleString() + ' pixels selected' + (feather > 0 ? ', feathered ' + feather + ' px' : ''));
        paint();
        return true;
      }).catch(function (err) {
        console.error('[photopath]', err);
        X.toast('The path could not be made a selection');
        return false;
      });
    }

    /* Photoshop's Make Selection dialog: Feather Radius, Anti-aliased, and
       the operation (those on a selection only when there is one) */
    function makeSelectionDialog() {
      const has = X.pxSel.has();
      const radio = function (v, label, on, off) {
        return '<label class="ppop"><input type="radio" name="ppHow" value="' + v + '"' + (on ? ' checked' : '') + (off ? ' disabled' : '') + '> ' + label + '</label>';
      };
      return X.dialog({
        title: 'Make Selection',
        ok: 'OK',
        width: 380,
        body:
          '<fieldset class="ppfs"><legend>Rendering</legend>' +
            '<label class="ppfield">Feather Radius <input type="number" class="wdin" id="ppFea" min="0" max="250" step="0.5" value="' + (+opt.feather || 0) + '"> pixels</label>' +
            '<label class="ppfield"><input type="checkbox" id="ppAa"' + (opt.aa ? ' checked' : '') + '> Anti-aliased</label>' +
          '</fieldset>' +
          '<fieldset class="ppfs"><legend>Operation</legend>' +
            radio('new', 'New Selection', true, false) +
            radio('add', 'Add to Selection', false, !has) +
            radio('sub', 'Subtract from Selection', false, !has) +
            radio('int', 'Intersect with Selection', false, !has) +
          '</fieldset>',
        value: function (box) {
          const f = +box.querySelector('#ppFea').value;
          if (!(f >= 0 && f <= 250)) return { error: 'Feather radius: 0 to 250 pixels', field: '#ppFea' };
          const how = (box.querySelector('input[name=ppHow]:checked') || {}).value || 'new';
          return { feather: f, aa: box.querySelector('#ppAa').checked, how: how };
        }
      }).then(function (v) {
        if (!v) return;
        opt.feather = v.feather; opt.aa = v.aa; keepOpt(); paint();
        return makeSelection(v.how, v);
      });
    }

    function deletePaths() {
      const h = X.penEdit.inHand();
      if (!h) { X.toast('Select a path with Path Selection (A) first'); return; }
      X.penEdit.selectPaths(h.it, h.idx);
      X.penEdit.deleteSelected();
      X.toast(h.idx.length > 1 ? h.idx.length + ' paths deleted' : 'Path deleted');
      paint();
    }

    /* ---------------- the bar under the ribbon, with a path tool ---------------- */

    const bar = document.createElement('div');
    bar.className = 'txctl anno-ctl ppbar'; bar.id = 'ppBar'; bar.hidden = true;
    bar.innerHTML =
      '<span class="anno-lbl">Make:</span>' +
      '<button type="button" class="btn ppb" data-pp="make" title="Make the path a selection of the photo’s pixels (Ctrl+Enter; Shift adds, Alt takes away)">Selection</button>' +
      '<button type="button" class="btn ppb" data-pp="dialog" title="Make Selection: feather radius, anti-aliasing and how it joins the selection there is">Selection…</button>' +
      '<label class="pxopt" title="New selections from a path are feathered over this many of the photo’s pixels"><span class="anno-lbl">Feather</span>' +
        '<input type="number" id="ppFeather" min="0" max="250" step="0.5" aria-label="Feather, in pixels"><span class="anno-lbl">px</span></label>' +
      '<label class="pxopt" title="A smooth edge: the pixels the path crosses partly selected"><input type="checkbox" id="ppAnti"> Anti-alias</label>' +
      '<span class="sep"></span>' +
      '<button type="button" class="btn ppb" data-pp="delete" title="Delete the paths selected (Delete, with Path Selection)">Delete path</button>' +
      '<span class="anno-lbl" id="ppCount"></span>';
    const modeBar = $('modeBar');
    if (modeBar) modeBar.insertBefore(bar, $('pinShowList') || null);
    bar.addEventListener('click', function (e) {
      const b = e.target.closest('[data-pp]');
      if (!b || b.disabled) return;
      run(b.dataset.pp);
    });
    $('ppFeather').addEventListener('change', function () {
      opt.feather = Math.max(0, Math.min(250, Math.round((+this.value || 0) * 2) / 2)); this.value = opt.feather; keepOpt();
    });
    $('ppFeather').addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') this.blur(); });
    $('ppAnti').addEventListener('change', function () { opt.aa = this.checked; keepOpt(); });

    function run(a) {
      if (a === 'make') makeSelection('new');
      else if (a === 'dialog') makeSelectionDialog();
      else if (a === 'delete') deletePaths();
    }
    function workCount() {
      const it = S.items[S.current - 1];
      return it ? it.shapes.filter(isWork).length : 0;
    }
    function paint() {
      const on = photoWs() && !!PATH_TOOLS[S.tool];
      bar.hidden = !on;
      ribActs.forEach(function (b) { b.disabled = b.dataset.pp === 'delete' ? !X.penEdit.inHand() : !workCount(); });
      if (!on) return;
      if (document.activeElement !== $('ppFeather')) $('ppFeather').value = opt.feather;
      $('ppAnti').checked = !!opt.aa;
      const n = workCount();
      $('ppCount').textContent = n ? (n === 1 ? '1 path on this page' : n + ' paths on this page') : '';
      bar.querySelector('[data-pp="delete"]').disabled = !X.penEdit.inHand();
      bar.querySelectorAll('[data-pp="make"],[data-pp="dialog"]').forEach(function (b) { b.disabled = !n && !X.penEdit.drawing(); });
    }

    /* ---------------- on the Photo tab, and the bar of tools ---------------- */

    const svg = function (d) { return '<svg viewBox="0 0 24 24">' + d + '</svg>'; };
    const iconOf = function (id) { const b = $(id), g = b && b.querySelector('svg'); return g ? g.outerHTML : ''; };
    const ICON = {
      pathsel: svg('<path d="M6 3.5l12.5 8-5.6 1.4-3.2 5.6z" fill="currentColor"/>'),
      vdirect: svg('<path d="M6 3.5l12.5 8-5.6 1.4-3.2 5.6z"/>'),
      make: '<path d="M4 18C6 8 14 4 20 6" stroke-dasharray="2.6 2"/><circle cx="4" cy="18" r="1.6" fill="currentColor"/><circle cx="20" cy="6" r="1.6" fill="currentColor"/>',
      dialog: '<rect x="3.5" y="4.5" width="17" height="15" rx="1.5" stroke-dasharray="2.6 2"/><path d="M8 10h8M8 14h5"/>',
      delete: '<path d="M4 18C6 8 14 4 20 6"/><path d="M14 14l6 6M20 14l-6 6"/>'
    };
    const TOOL_DEF = [
      ['pen', 'tPen', 'Pen', 'P', null],
      ['vadd', 'tVxAdd', 'Add Anchor Point', '', null],
      ['vdel', 'tVxDel', 'Delete Anchor Point', '', null],
      ['vconv', 'tVxConv', 'Convert Point', 'Shift+C', null],
      ['pathsel', null, 'Path Selection', 'A', ICON.pathsel],
      ['vdirect', 'tVxDirect', 'Direct Selection', 'Shift+A', ICON.vdirect]
    ];
    const HINT = {
      pen: 'Click for a corner, drag for a curve; click the first point to close the path. <b>Ctrl+Enter</b> makes it a selection of the photo.',
      vadd: 'Click a path to add an anchor point there.',
      vdel: 'Click an anchor point to take it out of its path.',
      vconv: 'Click a point to make it a corner; drag from it to pull smooth handles out; drag a handle to move it alone.',
      vdirect: 'Click or box points of a path to select them; drag points, handles or a curve to reshape it.'
    };
    const ribActs = [];
    const grp = document.createElement('div');
    grp.className = 'grp'; grp.id = 'grpPhotoPath';
    grp.setAttribute('role', 'group'); grp.setAttribute('aria-label', 'Paths');
    grp.dataset.head = 'Paths';
    const panPhoto = $('panPhoto');
    if (panPhoto) {
      const after = $('grpPixActs');
      if (after && after.parentNode === panPhoto) after.insertAdjacentElement('afterend', grp); else panPhoto.appendChild(grp);
      TOOL_DEF.forEach(function (d) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn'; b.id = 'tPh_' + d[0];
        /* core lights it with the tool, and finds the tool on this tab, so
           picking it keeps the Photo tab (and its bar of tools) open */
        b.dataset.toolBtn = d[0];
        b.dataset.label = d[2];
        b.title = d[2] + ' Tool' + (d[3] ? ' (' + d[3] + ')' : '') + (HINT[d[0]] ? ': ' + HINT[d[0]].replace(/<[^>]+>/g, '') : '');
        b.setAttribute('aria-label', d[2] + ' Tool');
        b.innerHTML = d[4] || iconOf(d[1]) || ICON.vdirect;
        b.addEventListener('click', function () { X.setTool(S.tool === d[0] ? 'select' : d[0]); });
        grp.appendChild(b);
      });
      [['make', 'Make Selection (Ctrl+Enter)', 'Path to selection'], ['dialog', 'Make Selection… feather, anti-aliasing, operation', 'Make Selection…'],
        ['delete', 'Delete the paths selected', 'Delete path']].forEach(function (a) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn'; b.id = 'tPhA_' + a[0];
        b.dataset.pp = a[0]; b.dataset.label = a[2];
        b.title = a[1]; b.setAttribute('aria-label', a[1]);
        b.innerHTML = svg(ICON[a[0]]);
        b.addEventListener('click', function () { run(a[0]); });
        grp.appendChild(b);
        ribActs.push(b);
      });
    }
    X.toolBtn.pathsel = 'tPh_pathsel';

    /* the rail beside the page: Path Selection and Direct Selection in one
       flyout after the Pen's, as Photoshop's toolbar has them; shown on the
       Photo tab's bar only (js/pxsel.js) */
    if (X.toolGroups) {
      const use = function (t) { return function () { if (S.tool !== t) X.setTool(t); }; };
      X.toolGroups.add({ id: 'pxpath', name: 'Path selection tools', tools: [
        { tool: 'pathsel', btn: 'tPh_pathsel', name: 'Path Selection Tool', key: 'A', icon: ICON.pathsel, run: use('pathsel') },
        { tool: 'vdirect', btn: 'tPh_vdirect', name: 'Direct Selection Tool', key: 'Shift+A', icon: ICON.vdirect, run: use('vdirect') }
      ] }, 'qtText');
    }

    /* the hints: on the Photo tab the Pen's says what its path is for */
    const penHint = X.hints.pen;
    try {
      Object.defineProperty(X.hints, 'pen', {
        configurable: true, enumerable: true,
        get: function () { return photoWs() ? HINT.pen : penHint; },
        set: function () { /* kept */ }
      });
    } catch (e) { /* the Pen's own */ }

    /* ---------------- keys: Ctrl+Enter ---------------- */

    window.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
      if (!photoWs() || typing(e.target) || S.editing || !S.items.length) return;
      /* a dialog up keeps its own keys (the Print dialog stays in the page, hidden) */
      if ([].some.call(document.querySelectorAll('.wdwrap, [role="dialog"]'), function (w) { return w.getClientRects().length > 0; })) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const how = e.shiftKey && e.altKey ? 'int' : e.shiftKey ? 'add' : e.altKey ? 'sub' : 'new';
      makeSelection(how);
    }, true);

    /* ---------------- the paths' hairline ---------------- */

    /* shown while a path tool is in hand on the Photo tab (css: .wpath);
       hidden once made a selection, until a path tool is used again */
    function syncShow() {
      document.body.classList.toggle('path-tool', !!PATH_TOOLS[S.tool] && photoWs());
    }
    document.addEventListener('pointerdown', function (e) {
      if (!PATH_TOOLS[S.tool] || !photoWs()) return;
      if (e.target && e.target.closest && e.target.closest('.anno, .pgwrap, .page, #stage') && !(e.ctrlKey || e.metaKey)) {
        document.body.classList.remove('wpaths-off');
      }
    }, true);
    X.on('tool', function (t) {
      if (PATH_TOOLS[t] && t !== 'pen') document.body.classList.remove('wpaths-off');
      syncShow();
      paint();
    });
    X.on('meta', paint);
    X.on('pages', function () { syncShow(); paint(); });
    if (panPhoto) new MutationObserver(function () { syncShow(); paint(); }).observe(panPhoto, { attributes: true, attributeFilter: ['hidden'] });
    document.addEventListener('pointerup', function () { if (photoWs() && PATH_TOOLS[S.tool]) setTimeout(paint, 0); }, true);

    X.photoPath = { makeSelection: makeSelection, dialog: makeSelectionDialog, opt: opt, paths: pathsToUse };
    syncShow();
    paint();
  });
})();
