/* Add Dots PDF — Toolbar arrangement
   ----------------------------------
   Loads last, once every module has registered its buttons, and decides where
   they all live.

   Two jobs. It splits the tools across the Edit and Draw tabs — geometry on
   Draw, text and review marks on Edit — because seventeen in one row is too
   many to scan. And it keeps the phone working, where there is no ribbon at
   all: both tool groups go into the bottom dock, which scrolls rather than
   dividing the width until each button is twenty pixels wide.

   It also carries the Form, Document and Convert panels into the phone's more-sheet.
   Their ribbon tabs are hidden at that width, so without this they would be
   simply unreachable there. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[toolbar] core bridge missing'); return; }

  X.on('ready', function () {
    const $ = X.$;

    /* ---------------- the Draw tab ---------------- */

    /* Everything that draws a shape on the page. Ordered so the pair you
       reach for most sit first, and grouped by what they are for. */
    const DRAW_GROUPS = [
      { ids: ['tDrawPan', 'tDrawMove', 'tDrawSelect'] },
      /* Illustrator's Rectangle group (js/toolgroups.js has it as one button) */
      { ids: ['tRect', 'tRRect', 'tEllipse', 'tPolygon', 'tStar', 'tLine', 'tArc', 'tSpiral'] },
      { ids: ['tArrow', 'tPoly', 'tCloud'] },
      { ids: ['tText'] },
      { ids: ['tDim', 'tDimAl', 'tDimC', 'tDimB', 'tDimA', 'tDimR', 'tDimD', 'tDimArc', 'tDimO'] }
    ];

    /* The Tools tab, next to Draw: working on what is drawn, point by point,
       as Illustrator's Direct Selection and Add / Delete Anchor Point (js/vertex.js) */
    const TOOLS_GROUPS = [
      { ids: ['tToolsPan', 'tToolsMove', 'tToolsSelect'] },
      { ids: ['tVxDirect', 'tRotate', 'tGradient', 'tShapeBuilder'] },
      /* the Pen (js/pen.js) with its two anchor-point tools, as Illustrator groups them */
      { ids: ['tPen', 'tVxAdd', 'tVxDel', 'tVxConv'] }
    ];

    /* What is left on Edit: review marks, and the page tools. Text moved to
       Draw — it puts a shape on the page like everything else there. */
    const EDIT_GROUPS = [
      { ids: ['tEditPan', 'tEditMove', 'tSelect'] },
      /* the three you mark a page up with most, side by side */
      { ids: ['tHighlight', 'tHighlightDd', 'tHlArea', 'tHlAreaDd', 'tInk'] },
      { ids: ['tUnderline', 'tStrike'] },
      { ids: ['tNote', 'tStamp'] },
      { ids: ['tCrop', 'tPin'] }
    ];

    /* Build the tab and its panel, sitting immediately after Edit. */
    const tab = document.createElement('button');
    tab.className = 'tab'; tab.id = 'ribDraw'; tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', 'false');
    tab.setAttribute('aria-controls', 'panDraw');
    tab.textContent = 'Draw';
    $('ribEdit').insertAdjacentElement('afterend', tab);

    const panel = document.createElement('div');
    panel.className = 'rpan'; panel.id = 'panDraw'; panel.hidden = true;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'ribDraw');
    $('panEdit').insertAdjacentElement('afterend', panel);

    const drawTools = document.createElement('div');
    drawTools.className = 'grp'; drawTools.id = 'grpDraw';
    drawTools.setAttribute('role', 'group');
    drawTools.setAttribute('aria-label', 'Drawing tools');
    panel.appendChild(drawTools);

    X.addRibbonTab('ribDraw', 'panDraw');

    /* the Tools tab and its panel, right after Draw */
    const toolsTab = document.createElement('button');
    toolsTab.className = 'tab'; toolsTab.id = 'ribTools'; toolsTab.type = 'button';
    toolsTab.setAttribute('role', 'tab');
    toolsTab.setAttribute('aria-selected', 'false');
    toolsTab.setAttribute('aria-controls', 'panTools');
    toolsTab.textContent = 'Tools';
    tab.insertAdjacentElement('afterend', toolsTab);

    const toolsPanel = document.createElement('div');
    toolsPanel.className = 'rpan'; toolsPanel.id = 'panTools'; toolsPanel.hidden = true;
    toolsPanel.setAttribute('role', 'tabpanel');
    toolsPanel.setAttribute('aria-labelledby', 'ribTools');
    panel.insertAdjacentElement('afterend', toolsPanel);

    const pointTools = document.createElement('div');
    pointTools.className = 'grp'; pointTools.id = 'grpPoint';
    pointTools.setAttribute('role', 'group');
    pointTools.setAttribute('aria-label', 'Point editing tools');
    toolsPanel.appendChild(pointTools);

    X.addRibbonTab('ribTools', 'panTools');

    /* the Photo tab and its panel, right after Draw (before Tools): every
       tool for photos and their pixels, filled by js/photosel.js and
       js/pxsel.js; Properties shows a photo's own editing (js/photo.js) */
    const photoTab = document.createElement('button');
    photoTab.className = 'tab'; photoTab.id = 'ribPhoto'; photoTab.type = 'button';
    photoTab.setAttribute('role', 'tab');
    photoTab.setAttribute('aria-selected', 'false');
    photoTab.setAttribute('aria-controls', 'panPhoto');
    photoTab.textContent = 'Photo';
    tab.insertAdjacentElement('afterend', photoTab);

    const photoPanel = document.createElement('div');
    photoPanel.className = 'rpan'; photoPanel.id = 'panPhoto'; photoPanel.hidden = true;
    photoPanel.setAttribute('role', 'tabpanel');
    photoPanel.setAttribute('aria-labelledby', 'ribPhoto');
    panel.insertAdjacentElement('afterend', photoPanel);
    [['grpPhotoAdd', 'Add photo'], ['grpPhotoSel', 'Select photos'], ['grpPhotoActs', 'Selected photos'],
      ['grpPixSel', 'Select pixels'], ['grpPixActs', 'Selected pixels']].forEach(function (g) {
      const d = document.createElement('div');
      d.className = 'grp'; d.id = g[0];
      d.setAttribute('role', 'group'); d.setAttribute('aria-label', g[1]);
      photoPanel.appendChild(d);
    });
    X.addRibbonTab('ribPhoto', 'panPhoto');

    /* ---------------- Pan and Select, first on every tab ---------------- */

    /* The two tools you move between most. Each tab gets its own copy at the
       front, so you never cross to another tab just to put a tool down or
       drag the page about. Copies carry data-tool-btn, so core lights them
       together with the originals (tPan on View, tSelect on Edit). */
    const PAN_SVG =
      '<svg viewBox="0 0 24 24">' +
      '<path d="M9 11V4.6a1.6 1.6 0 0 1 3.2 0V10"/>' +
      '<path d="M12.2 10V3.8a1.6 1.6 0 0 1 3.2 0V10"/>' +
      '<path d="M15.4 10.4V5.6a1.6 1.6 0 0 1 3.2 0V14a7 7 0 0 1-7 7h-1a6 6 0 0 1-4.5-2l-3-3.4a1.7 1.7 0 0 1 2.4-2.4L9 15.4V11"/>' +
      '</svg>';
    const SEL_SVG = '<svg viewBox="0 0 24 24"><path d="M5 3l14 8-6 1.4L10 19z"/></svg>';
    /* a cross of four arrows: the usual "move" glyph, next to Pan and Select
       rather than a third tool of its own — clicking it just puts Select
       down, the same click Select's own button makes (so whatever was
       already selected stays selected, ready to drag) */
    const MOVE_SVG =
      '<svg viewBox="0 0 24 24">' +
      '<path d="M12 3v18M3 12h18"/>' +
      '<path d="M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>' +
      '</svg>';
    /* setTool always drops the current selection, right for an actual tool
       change but not for a click (or the M shortcut, core.js) that is only
       confirming the one already in hand — whatever was selected stays
       selected, ready to drag */
    function activateMove() {
      if (X.S.tool !== 'select') X.setTool('select');
      /* setTool just dropped this (any real tool change does); back on, so
         a shape — and now the empty page too — reads as move */
      document.body.classList.add('move-mode');
    }
    X.activateMove = activateMove;

    /* Move and Select are one tool underneath, so core lights both buttons
       together; as in other editors, only the one that was picked shows as
       pressed: Move while move-mode is on, Select otherwise. */
    function paintMove() {
      /* the Rotate, Gradient and Shape Builder tools (js/rotate.js, js/gradient.js,
         js/shapebuilder.js) are Select underneath too: none lit then */
      const sel = X.S.tool === 'select' && !document.body.classList.contains('rotate-mode') &&
        !document.body.classList.contains('gradient-mode') && !document.body.classList.contains('shapebuilder-mode') &&
        !document.body.classList.contains('photo-mode'),
        mv = document.body.classList.contains('move-mode');
      document.querySelectorAll('#tSelect, [data-tool-btn="select"]').forEach(function (el) {
        const isMove = el.dataset.move === '1';
        el.classList.toggle('on', sel && (isMove ? mv : !mv));
      });
    }
    X.paintMove = paintMove;
    X.on('tool', paintMove);
    if (window.MutationObserver) {
      new MutationObserver(paintMove).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    function toolCopy(id, tool) {
      const b = document.createElement('button');
      b.className = 'btn'; b.id = id; b.type = 'button';
      /* Move acts as Select for every purpose core cares about — which
         button lights up, what a click does — it only looks like its own
         tool */
      const acts = tool === 'move' ? 'select' : tool;
      b.dataset.toolBtn = acts;
      if (tool === 'move') b.dataset.move = '1';   /* lit on its own, below */
      if (tool === 'pan') {
        b.title = 'Pan — drag the page anywhere (H, or hold Space)';
        b.setAttribute('aria-label', 'Pan tool');
        b.dataset.label = 'Pan';
        b.innerHTML = PAN_SVG;
        b.addEventListener('click', function () { X.toggleTool('pan'); });
      } else if (tool === 'move') {
        b.title = 'Move (M) — drag any shape to move it (Select, under another name)';
        b.setAttribute('aria-label', 'Move tool');
        b.dataset.label = 'Move';
        b.innerHTML = MOVE_SVG;
        b.addEventListener('click', activateMove);
      } else {
        b.title = 'Select (V)';
        b.setAttribute('aria-label', 'Select tool');
        b.dataset.label = 'Select';
        b.innerHTML = SEL_SVG;
        b.addEventListener('click', function () { X.setTool('select'); });
      }
      b.classList.toggle('on', X.S.tool === acts);
      return b;
    }

    /* A leading group on a tab that has no tool row of its own. */
    function leadTools(panId, key, pan, sel) {
      const host = $(panId);
      if (!host || $('nav' + key)) return;
      const g = document.createElement('div');
      g.className = 'grp navtools'; g.id = 'nav' + key;
      g.setAttribute('role', 'group');
      g.setAttribute('aria-label', 'Pan and select');
      g.appendChild(pan || toolCopy('t' + key + 'Pan', 'pan'));
      g.appendChild(sel || toolCopy('t' + key + 'Select', 'select'));
      const sep = document.createElement('span');
      sep.className = 'sep'; sep.setAttribute('aria-hidden', 'true');
      host.insertBefore(sep, host.firstChild);
      host.insertBefore(g, sep);
    }

    /* Edit and Draw already open with a tool row, so the pair joins it. */
    $('grpTools').insertBefore(toolCopy('tEditPan', 'pan'), $('tSelect'));
    $('grpTools').insertBefore(toolCopy('tEditMove', 'move'), $('tSelect'));
    drawTools.appendChild(toolCopy('tDrawPan', 'pan'));
    drawTools.appendChild(toolCopy('tDrawMove', 'move'));
    drawTools.appendChild(toolCopy('tDrawSelect', 'select'));
    pointTools.appendChild(toolCopy('tToolsPan', 'pan'));
    pointTools.appendChild(toolCopy('tToolsMove', 'move'));
    pointTools.appendChild(toolCopy('tToolsSelect', 'select'));

    /* ---------------- moving the buttons ---------------- */

    function fill(host, groups) {
      Array.prototype.slice.call(host.querySelectorAll('.tsep'))
        .forEach(function (el) { el.remove(); });

      let placed = 0;
      groups.forEach(function (g) {
        const found = g.ids.map(function (id) { return $(id); }).filter(Boolean);
        if (!found.length) return;
        if (placed) {
          const s = document.createElement('span');
          s.className = 'tsep';
          s.setAttribute('aria-hidden', 'true');
          host.appendChild(s);
        }
        found.forEach(function (el) { host.appendChild(el); placed++; });
      });
      return placed;
    }

    function arrange() {
      fill(drawTools, DRAW_GROUPS);
      fill(pointTools, TOOLS_GROUPS);
      fill($('grpTools'), EDIT_GROUPS);

      /* Anything a module adds later that neither list knows about stays on
         Edit rather than disappearing. */
      const known = {};
      DRAW_GROUPS.concat(TOOLS_GROUPS, EDIT_GROUPS).forEach(function (g) {
        g.ids.forEach(function (id) { known[id] = 1; });
      });
      Array.prototype.slice.call($('grpTools').children).forEach(function (el) {
        if (el.classList.contains('btn') && !known[el.id]) $('grpTools').appendChild(el);
      });
      countTools();
    }

    /* ---------------- the phone dock ---------------- */

    /* No ribbon at that width, so both groups live in the dock together. */
    X.dockGroup(drawTools);
    X.dockGroup(pointTools);

    function countTools() {
      const n = $('grpTools').querySelectorAll('.btn').length +
                drawTools.querySelectorAll('.btn').length +
                pointTools.querySelectorAll('.btn:not([data-tool-btn])').length;
      document.body.dataset.toolCount = String(n);
      $('dock').dataset.crowded = n > 6 ? 'yes' : 'no';
    }

    /* Keep the live tool in view when the dock is scrolled, or picking one
       from the sheet leaves it selected but off screen. */
    X.on('tool', function () {
      const dock = $('dock');
      if (!dock || getComputedStyle(dock).display === 'none') return;
      const on = dock.querySelector('.btn.on');
      if (on && on.scrollIntoView) {
        on.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
      }
    });

    /* ---------------- reach the phone sheet ---------------- */

    function adoptPanel(panId) {
      const pan = $(panId);
      if (!pan) return;
      Array.prototype.slice.call(pan.querySelectorAll(':scope > .grp'))
        .forEach(function (g) { X.mobileSheet(g); });
    }
    adoptPanel('panInsert');
    adoptPanel('panForm');
    adoptPanel('panDoc');
    adoptPanel('panBooks');
    adoptPanel('panConvert');

    /* After the phone adoption on purpose: these copies stay with the ribbon,
       since on a phone the dock already opens with Pan and Select. The real
       Pan button moves off the zoom row to head View. */
    leadTools('panView', 'View', $('tPan'), null);
    leadTools('panInsert', 'Insert');
    leadTools('panPage', 'Page');
    leadTools('panForm', 'Form');
    leadTools('panDoc', 'Doc');
    leadTools('panBooks', 'Books');
    leadTools('panConvert', 'Convert');
    leadTools('panTool', 'Tool');

    /* ---------------- go ---------------- */

    /* Modules register on 'ready' in script order and this file is last, so
       everything exists by now. The frame after is for anything that defers. */
    arrange();
    requestAnimationFrame(arrange);

    /* ---------------- sharp icons ----------------
       A one-pixel line drawn between two screen pixels comes out as two grey
       half-pixels — soft, the opposite of how WPS or Office look. So the line
       is exactly one device pixel wide, and each ribbon icon is nudged by the
       fraction of a pixel that puts its straight lines on the pixel grid.
       Icons are 24px on a 24-unit grid, so one unit is one CSS pixel. */
    function snapIcons() {
      const dpr = window.devicePixelRatio || 1;
      /* one device pixel, two on high-density screens so it is not hairline */
      const devW = Math.max(1, Math.round(dpr * 1.1));
      document.documentElement.style.setProperty('--ico-stroke', (devW / dpr).toFixed(3));
      /* an odd number of device pixels is crisp centred on a pixel's middle,
         an even number on a pixel's edge */
      const want = devW % 2 ? 0.5 : 0;
      const svgs = document.querySelectorAll(
        '#ribbon .rpan:not([hidden]) .btn > svg, .qrail .btn > svg, .srail > .btn > svg'
      );
      Array.prototype.forEach.call(svgs, function (svg) { svg.style.transform = ''; });
      Array.prototype.forEach.call(svgs, function (svg) {
        const r = svg.getBoundingClientRect();
        if (!r.width) return;
        function nudge(v) {
          const d = v * dpr;                                /* in device pixels */
          let n = Math.floor(d) + want - d;
          if (n < -0.5) n += 1;
          if (n > 0.5) n -= 1;
          return n / dpr;
        }
        const dx = nudge(r.left), dy = nudge(r.top);
        if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
          svg.style.transform = 'translate(' + dx.toFixed(3) + 'px,' + dy.toFixed(3) + 'px)';
        }
      });
    }
    let snapTick = 0;
    function snapSoon() {
      if (snapTick) return;
      /* a timer, not a frame: it must also run for a tab opened in the background */
      snapTick = setTimeout(function () { snapTick = 0; snapIcons(); }, 16);
    }
    /* anything that can move an icon: a tab change, a label changing width,
       the window, the fonts arriving — but not the nudges themselves */
    if (window.MutationObserver) {
      new MutationObserver(snapSoon).observe($('ribbon'), {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['hidden', 'class', 'data-label', 'disabled']
      });
    }
    window.addEventListener('resize', snapSoon);
    $('ribbon').addEventListener('scroll', snapSoon, { passive: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(snapSoon);
    X.on('tool', snapSoon);
    snapSoon();

    X.toolbar = { arrange: arrange, drawGroups: DRAW_GROUPS, editGroups: EDIT_GROUPS, snapIcons: snapIcons };
  });
})();
