/* Add Dots PDF — actions on photos, on the Photo tab
   -------------------------------------------------
   The Photo tab (js/toolbar.js) lists, under "Selected photos", what is
   done with the photos picked with the ordinary Select tool (which picks,
   moves, sizes and turns a photo as it does any mark):

     Select all photos   every photo on the page in view, nothing else
     Invert selection    every other photo on that page
     Deselect, Cut, Copy, Paste, Delete

   Nothing here is a selection of its own: they set core's S.sel / S.multi
   (setGroup) and call core's own copy, paste and delete, so the frame and
   grips, the Layers panel, the Photo section in Properties (js/photo.js)
   and undo are core's. Select all, Invert and Deselect are undo steps of
   their own (core's snapshot with the selection). */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[photosel] core bridge missing'); return; }

  const isPhoto = function (s) { return !!s && s.t === 'image' && !s.locked && !s.hide; };

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    const host = $('grpPhotoActs');
    if (!host) return;

    function photosOn(it) {
      return it.shapes.map(function (s, i) { return isPhoto(s) ? i : -1; }).filter(function (i) { return i >= 0; });
    }
    function picked() {
      if (!S.sel || !S.sel.it) return { it: null, idx: [] };
      return { it: S.sel.it, idx: X.selList() };
    }
    /* the Select tool in hand (a pixel tool keeps no selection of marks) */
    function selectTool() { if (S.tool !== 'select') X.setTool('select'); }
    function after() {
      X.redrawAll();
      X.syncMarkPop();
      paint();
    }
    /* a step that changes only what is picked: one undo, which takes it back */
    function pickStep(it, idx) {
      X.snapshot(true);
      if (it && idx.length) X.setGroup(it, idx); else { S.sel = null; S.multi = null; }
      after();
    }
    const ACT = {
      deselect: function () { if (S.sel) pickStep(null, []); },
      all: function () {
        selectTool();
        const it = S.items[S.current - 1];
        if (!it) return;
        const idx = photosOn(it);
        if (!idx.length) { X.toast('No photos on this page'); return; }
        pickStep(it, idx);
      },
      invert: function () {
        const p = picked();
        selectTool();
        const it = p.it || S.items[S.current - 1];
        if (!it) return;
        const idx = photosOn(it).filter(function (i) { return p.idx.indexOf(i) < 0; });
        if (!idx.length && !p.idx.length) { X.toast('No photos on this page'); return; }
        pickStep(it, idx);
      },
      cut: function () { if (S.sel && X.copySelected(true)) { X.toast('Cut'); after(); } },
      copy: function () { if (S.sel && X.copySelected(false)) X.toast('Copied'); },
      paste: function () { if (X.pasteMarks()) after(); else X.toast('Copy or cut a photo first'); },
      del: function () { if (S.sel && X.deleteSelected()) after(); }
    };

    const svg = function (d) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + d + '</svg>'; };
    const ICON = {
      deselect: '<rect x="4" y="4" width="16" height="16" rx="1.5" stroke-dasharray="2.6 2"/><path d="M9 9l6 6M15 9l-6 6"/>',
      invert: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5"/><rect x="8" y="8" width="8" height="8" stroke-dasharray="2.2 1.8"/><path d="M3.5 3.5L8 8M20.5 20.5L16 16" opacity=".55"/>',
      all: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5" stroke-dasharray="2.6 2"/><rect x="7" y="7" width="4" height="4"/><rect x="13" y="7" width="4" height="4"/><rect x="7" y="13" width="4" height="4"/><rect x="13" y="13" width="4" height="4"/>',
      cut: '<circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/><path d="M8.5 16L18 4M15.5 16L6 4"/>',
      copy: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
      paste: '<rect x="5" y="5" width="14" height="16" rx="1.5"/><path d="M9 5V3.5h6V5"/><path d="M9 11h6M9 15h4"/>',
      del: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v6M14 11v6"/>',
      add: '<rect x="3" y="5" width="15" height="12" rx="1.5"/><circle cx="7.5" cy="9.5" r="1.4"/><path d="M4 16l4-4 3 3 2-2 5 5"/><path d="M20 3v6M17 6h6"/>'
    };
    function button(grp, id, label, title, icon, fn) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn'; b.id = id;
      b.dataset.label = label; b.title = title; b.setAttribute('aria-label', label);
      b.innerHTML = svg(icon);
      b.addEventListener('click', fn);
      grp.appendChild(b);
      return b;
    }
    /* a picture from this computer, placed with a click (js/insert.js) */
    if ($('grpPhotoAdd')) {
      button($('grpPhotoAdd'), 'tPhotoAdd', 'Add photo', 'Add a photo from this computer, then click where it goes', ICON.add,
        function () { const fi = $('insImgIn'); if (fi) fi.click(); });
    }
    const acts = [];
    [['deselect', 'Deselect', 'Let go of what is selected'],
      ['invert', 'Invert selection', 'Every other photo on the page'],
      ['all', 'Select all photos', 'Every photo on the page in view, nothing else'],
      ['cut', 'Cut', 'Cut (Ctrl+X)'], ['copy', 'Copy', 'Copy (Ctrl+C)'], ['paste', 'Paste', 'Paste (Ctrl+V)'],
      ['del', 'Delete', 'Delete (Del)']].forEach(function (a) {
      const b = button(host, 'tPh_' + a[0], a[1], a[2], ICON[a[0]], function () { ACT[a[0]](); });
      b.dataset.act = a[0];
      acts.push(b);
    });
    function paint() {
      acts.forEach(function (b) { b.disabled = ['deselect', 'cut', 'copy', 'del'].indexOf(b.dataset.act) >= 0 && !S.sel; });
    }
    X.on('markpop', paint);
    X.on('tool', paint);
    document.addEventListener('pointerup', function () { setTimeout(paint, 0); });
    document.addEventListener('keyup', function () { setTimeout(paint, 0); });
    X.photoActs = ACT;
    paint();
  });
})();
