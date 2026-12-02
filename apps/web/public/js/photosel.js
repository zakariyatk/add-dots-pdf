/* Add Dots PDF — Photo selection tools
   -----------------------------------
   Photoshop's selection tools for pictures, on the bar of tools beside the
   page (#quickRail, js/toolpanel.js), after Move:

     Photo Select   a click picks a photo, Shift or Ctrl+click adds one or
                    takes it out, a box dragged over the page picks every
                    photo it touches; only photos are picked, whatever else
                    is on the page. A picked photo drags, and its grips
                    size and turn it, as any mark's do.
     Photo Move     as Photoshop's Move tool: a drag anywhere moves the
                    photos picked; a press on another photo picks it.

   While either is in hand, a block of buttons under them acts on the photos
   picked: Deselect (Ctrl+D), Invert (Ctrl+Shift+I), Select All (Ctrl+A),
   Cut (Ctrl+X), Copy (Ctrl+C), Paste (Ctrl+V) and Delete (Del).

   Nothing here is a second selection: both are the Select tool underneath
   (core.js), as Move and Rotate are, with core's pickFilter set so only a
   picture (an image mark, js/insert.js) is picked. So the selection is
   core's S.sel / S.multi on one page at a time, with its frame and grips,
   its drag (beginDrag), its pasteboard round the page (a photo can be put,
   and picked, off the page; what lies wholly off it is left out of the
   saved PDF, engine save.ts markPlace), its copy, cut and paste, the
   Layers panel and undo. Deselect, Invert and Select All are undo steps of
   their own (core's snapshot with the selection); the Photo section of the
   Properties panel (js/photo.js) follows whatever is picked. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[photosel] core bridge missing'); return; }

  const isPhoto = function (s) { return !!s && s.t === 'image' && !s.locked && !s.hide; };

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    const rail = $('quickRail');

    /* ---------------- the mode ---------------- */

    let mode = null;          /* null, 'select' or 'move' */

    function photosOn(it) {
      return it.shapes.map(function (s, i) { return isPhoto(s) ? i : -1; }).filter(function (i) { return i >= 0; });
    }
    /* the selection as it is: its page and the indexes picked */
    function picked() {
      if (!S.sel || !S.sel.it) return { it: null, idx: [] };
      return { it: S.sel.it, idx: X.selList() };
    }
    function after() {
      X.redrawAll();
      if (S.sel) X.syncMarkPop(); else if (X.hideMarkPop) X.hideMarkPop(); else X.syncMarkPop();
      paint();
    }

    function setMode(m) {
      if (m === mode) return;
      if (m) {
        /* keep what is picked across the change to Select (setTool drops it),
           and of that only the photos */
        const keep = picked();
        settingTool = true;
        if (S.tool !== 'select') X.setTool('select');
        settingTool = false;
        mode = m;
        X.emit('modetool', 'photo');           /* Rotate, Gradient… go down */
        document.body.classList.remove('move-mode');
        if (keep.it) {
          const only = keep.idx.filter(function (i) { return isPhoto(keep.it.shapes[i]); });
          if (only.length) X.setGroup(keep.it, only); else { S.sel = null; S.multi = null; }
        }
        X.pickFilter = isPhoto;
      } else {
        mode = null;
        X.pickFilter = null;
      }
      document.body.classList.toggle('photo-mode', !!mode);
      document.body.classList.toggle('photomove-mode', mode === 'move');
      after();
    }
    let settingTool = false;
    /* any other tool, or Move, Rotate or the like, puts it down */
    X.on('tool', function () { if (mode && !settingTool) setMode(null); });
    X.on('modetool', function (which) { if (mode && which !== 'photo') setMode(null); });
    if (window.MutationObserver) {
      new MutationObserver(function () {
        if (mode && document.body.classList.contains('move-mode')) setMode(null);
      }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    X.photoSel = { mode: function () { return mode; }, set: setMode };

    /* ---------------- what the buttons do ---------------- */

    /* Deselect, Invert and Select All change only what is picked: one undo
       step each, which takes the selection back */
    function pickStep(it, idx) {
      X.snapshot(true);
      if (it && idx.length) X.setGroup(it, idx); else { S.sel = null; S.multi = null; }
      after();
    }
    const ACT = {
      deselect: function () {
        if (!S.sel) return;
        pickStep(null, []);
      },
      all: function () {
        const it = S.items[S.current - 1];
        if (!it) return;
        const idx = photosOn(it);
        if (!idx.length) { X.toast('No photos on this page'); return; }
        pickStep(it, idx);
      },
      invert: function () {
        const p = picked();
        const it = p.it || S.items[S.current - 1];
        if (!it) return;
        const idx = photosOn(it).filter(function (i) { return p.idx.indexOf(i) < 0; });
        if (!idx.length && !p.idx.length) { X.toast('No photos on this page'); return; }
        pickStep(it, idx);
      },
      cut: function () { if (S.sel && X.copySelected(true)) { X.toast('Cut'); after(); } },
      copy: function () { if (S.sel && X.copySelected(false)) X.toast(X.selList().length > 1 ? X.selList().length + ' photos copied' : 'Photo copied'); },
      paste: function () {
        if (X.pasteMarks()) {
          /* the copies are picked; Photo mode stays (paste puts Select up) */
          if (!mode) setMode('select');
          after();
        } else X.toast('Copy or cut a photo first');
      },
      del: function () { if (S.sel && X.deleteSelected()) after(); }
    };

    /* ---------------- on the bar ---------------- */

    const svg = function (d) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + d + '</svg>'; };
    const ICON = {
      sel: '<rect x="3" y="5" width="15" height="12" rx="1.5" stroke-dasharray="2.6 2"/><circle cx="8" cy="9.5" r="1.4"/><path d="M5 15l3.5-3.5 2.5 2.5 2-2 3 3"/><path d="M15 13l6 2.4-2.6 1 -1 2.6z" fill="currentColor"/>',
      move: '<rect x="4" y="4" width="11" height="9" rx="1.2"/><path d="M6.5 11l2.2-2.2 1.8 1.8 1.4-1.4 1.6 1.6"/><path d="M18 14v7M14.5 17.5h7M16.6 15.4L18 14l1.4 1.4M16.6 19.6L18 21l1.4-1.4M15.9 16.1l-1.4 1.4 1.4 1.4M20.1 16.1l1.4 1.4-1.4 1.4"/>',
      deselect: '<rect x="4" y="4" width="16" height="16" rx="1.5" stroke-dasharray="2.6 2"/><path d="M9 9l6 6M15 9l-6 6"/>',
      invert: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5"/><rect x="8" y="8" width="8" height="8" stroke-dasharray="2.2 1.8"/><path d="M3.5 3.5L8 8M20.5 20.5L16 16" opacity=".55"/>',
      all: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5" stroke-dasharray="2.6 2"/><rect x="7" y="7" width="4" height="4"/><rect x="13" y="7" width="4" height="4"/><rect x="7" y="13" width="4" height="4"/><rect x="13" y="13" width="4" height="4"/>',
      cut: '<circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/><path d="M8.5 16L18 4M15.5 16L6 4"/>',
      copy: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
      paste: '<rect x="5" y="5" width="14" height="16" rx="1.5"/><path d="M9 5V3.5h6V5"/><path d="M9 11h6M9 15h4"/>',
      del: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v6M14 11v6"/>'
    };
    function button(id, title, icon) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn'; b.id = id;
      b.title = title; b.setAttribute('aria-label', title);
      b.innerHTML = svg(icon);
      return b;
    }
    const bSel = button('qtPhotoSel', 'Photo Select: click a photo, Shift or Ctrl+click for more, drag a box to pick every photo in it', ICON.sel);
    const bMove = button('qtPhotoMove', 'Photo Move: drag anywhere to move the photos picked', ICON.move);
    bSel.dataset.label = 'Photo Select'; bMove.dataset.label = 'Photo Move';
    bSel.addEventListener('click', function () { setMode(mode === 'select' ? null : 'select'); });
    bMove.addEventListener('click', function () { setMode(mode === 'move' ? null : 'move'); });

    const acts = document.createElement('div');
    acts.className = 'phacts'; acts.id = 'qtPhotoActs';
    acts.setAttribute('role', 'group'); acts.setAttribute('aria-label', 'Photo selection');
    acts.hidden = true;
    [['deselect', 'Deselect (Ctrl+D)'], ['invert', 'Invert selection: every other photo on the page (Ctrl+Shift+I)'],
      ['all', 'Select all photos on the page (Ctrl+A)'], ['cut', 'Cut (Ctrl+X)'], ['copy', 'Copy (Ctrl+C)'],
      ['paste', 'Paste (Ctrl+V)'], ['del', 'Delete (Del)']].forEach(function (a) {
      const b = button('qtPh_' + a[0], a[1], ICON[a[0]]);
      b.dataset.act = a[0];
      b.addEventListener('click', function () { ACT[a[0]](); });
      acts.appendChild(b);
    });

    /* ---- the same, on the Photo tab (js/toolbar.js), listed with names ---- */
    const ribSel = [], ribActs = [];
    function ribBtn(host, id, label, title, icon, fn) {
      if (!host) return null;
      const b = button(id, title, icon);
      b.dataset.label = label;
      b.addEventListener('click', fn);
      host.appendChild(b);
      return b;
    }
    if ($('panPhoto')) {
      /* a picture from this computer, placed with a click (js/insert.js) */
      ribBtn($('grpPhotoAdd'), 'tPhotoAdd', 'Add photo', 'Add a photo from this computer, then click where it goes',
        '<rect x="3" y="5" width="15" height="12" rx="1.5"/><circle cx="7.5" cy="9.5" r="1.4"/><path d="M4 16l4-4 3 3 2-2 5 5"/><path d="M20 3v6M17 6h6"/>',
        function () { const fi = $('insImgIn'); if (fi) fi.click(); });
      ribSel.push(ribBtn($('grpPhotoSel'), 'tPhotoSel', 'Photo Select', bSel.title, ICON.sel, function () { setMode(mode === 'select' ? null : 'select'); }));
      ribSel.push(ribBtn($('grpPhotoSel'), 'tPhotoMove', 'Photo Move', bMove.title, ICON.move, function () { setMode(mode === 'move' ? null : 'move'); }));
      [['deselect', 'Deselect'], ['invert', 'Invert selection'], ['all', 'Select all photos'], ['cut', 'Cut'],
        ['copy', 'Copy'], ['paste', 'Paste'], ['del', 'Delete']].forEach(function (a) {
        const src = acts.querySelector('[data-act="' + a[0] + '"]');
        const b = ribBtn($('grpPhotoActs'), 'tPh_' + a[0], a[1], src ? src.title : a[1], ICON[a[0]], function () { ACT[a[0]](); });
        if (b) { b.dataset.act = a[0]; ribActs.push(b); }
      });
      /* the Photo tab opened: Photo Select in hand, as a photo workspace */
      $('ribPhoto').addEventListener('click', function () {
        if (!mode && (S.tool === 'select' || S.tool === 'pan') && S.items.length) setMode('select');
      });
    }

    function paint() {
      bSel.classList.toggle('on', mode === 'select');
      bSel.setAttribute('aria-pressed', mode === 'select' ? 'true' : 'false');
      bMove.classList.toggle('on', mode === 'move');
      bMove.setAttribute('aria-pressed', mode === 'move' ? 'true' : 'false');
      if (ribSel[0]) ribSel[0].classList.toggle('on', mode === 'select');
      if (ribSel[1]) ribSel[1].classList.toggle('on', mode === 'move');
      ribActs.forEach(function (b) {
        b.disabled = ['deselect', 'cut', 'copy', 'del'].indexOf(b.dataset.act) >= 0 && !S.sel;
      });
      acts.hidden = !mode;
      const any = !!S.sel;
      /* (on a phone there is no bar: the block is never on the page) */
      ['deselect', 'cut', 'copy', 'del'].forEach(function (k) {
        const b = acts.querySelector('[data-act="' + k + '"]');
        if (b) b.disabled = !any;
      });
      if (X.paintMove) X.paintMove();
    }

    /* on the bar after Move, and in the bar's own order (js/toolgroups.js) */
    if (rail) {
      const after0 = $('qtEditMove') || $('qtVxDirect') || $('qtSelect');
      const list = [bSel, bMove, acts];
      let at = after0 ? after0.nextSibling : rail.firstChild;
      list.forEach(function (el) { rail.insertBefore(el, at); });
      if (X.toolGroups && X.toolGroups.registry) {
        const reg = X.toolGroups.registry;
        const k = reg.findIndex(function (e) { return e.rail === (after0 && after0.id); });
        reg.splice(k >= 0 ? k + 1 : reg.length, 0, { rail: 'qtPhotoSel' }, { rail: 'qtPhotoMove' }, { rail: 'qtPhotoActs' });
      }
      if (X.toolbar && X.toolbar.snapIcons) X.toolbar.snapIcons();
    }

    /* ---------------- the page ---------------- */

    /* the photo under a point, under whatever else is drawn over it: a
       photo with a note or a line on it is still picked by a click */
    function photoAt(x, y) {
      const els = document.elementsFromPoint(x, y);
      for (let k = 0; k < els.length; k++) {
        const el = els[k];
        const anno = el.closest && el.closest('.anno');
        if (!anno) continue;
        const it = S.items.filter(function (i) { return i.anno === anno; })[0];
        if (!it) continue;
        let g = el;
        while (g && g.parentNode !== anno) g = g.parentNode;
        if (!g) continue;
        const kids = X.markKids(anno), i = kids.indexOf(g);
        if (i >= 0 && isPhoto(it.shapes[i])) return { it: it, i: i };
      }
      return null;
    }
    const stage = $('stage');
    stage.addEventListener('pointerdown', function (e) {
      if (!mode || S.tool !== 'select' || e.button !== 0 || S.editing) return;
      const t = e.target;
      /* core took this press already (Shift or Ctrl+click on a photo, which
         redraws the page and takes the element pressed out of it) */
      if (e.defaultPrevented || !t.isConnected) return;
      if (t.closest && t.closest('.kn, .rotz, input, textarea, select, button, a, .texted')) return;
      const anno = t.closest && t.closest('.anno');
      /* on a photo itself: core picks it and drags it */
      if (anno) {
        const kids = X.markKids(anno);
        let g = t;
        while (g && g.parentNode !== anno) g = g.parentNode;
        const it = S.items.filter(function (i) { return i.anno === anno; })[0];
        const i = g ? kids.indexOf(g) : -1;
        if (it && i >= 0 && isPhoto(it.shapes[i])) return;
      }
      /* on another mark with a photo under it: that photo */
      const hit = photoAt(e.clientX, e.clientY);
      if (hit) {
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          const p = picked();
          const list = p.it === hit.it ? p.idx : [];
          e.preventDefault(); e.stopPropagation();
          X.setGroup(hit.it, list.indexOf(hit.i) >= 0 ? list.filter(function (i) { return i !== hit.i; }) : list.concat([hit.i]));
          after();
          return;
        }
        X.beginDrag(hit.it, hit.i, e, 'move');
        return;
      }
      /* Photo Move: a drag anywhere moves what is picked */
      if (mode === 'move' && S.sel && S.sel.it && S.sel.it.anno && !(e.shiftKey || e.ctrlKey || e.metaKey)) {
        X.beginDrag(S.sel.it, S.sel.i, e, 'move');
      }
    }, true);

    /* ---------------- keys ---------------- */

    window.addEventListener('keydown', function (e) {
      if (!mode || S.editing || !S.items.length) return;
      if (e.target.matches && e.target.matches('input,textarea,select,[contenteditable],[contenteditable] *')) return;
      const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      let act = null;
      if (mod && !e.altKey) {
        if (k === 'd' && !e.shiftKey) act = 'deselect';
        else if (k === 'a' && !e.shiftKey) act = 'all';
        else if (k === 'i' && e.shiftKey) act = 'invert';
        else if (k === 'x' && !e.shiftKey && S.sel) act = 'cut';
      } else if (!mod && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace') && S.sel) act = 'del';
      else if (e.key === 'Escape' && !e.shiftKey) {
        /* Esc lets go of what is picked, then puts the tool down */
        e.preventDefault(); e.stopImmediatePropagation();
        if (S.sel) ACT.deselect(); else setMode(null);
        return;
      }
      if (!act) return;
      e.preventDefault(); e.stopImmediatePropagation();
      ACT[act]();
    }, true);

    /* the buttons follow the selection however it changes */
    document.addEventListener('pointerup', function () { if (mode) setTimeout(paint, 0); });
    document.addEventListener('keyup', function () { if (mode) setTimeout(paint, 0); });
    X.on('markpop', function () { if (mode) paint(); });
    paint();
  });
})();
