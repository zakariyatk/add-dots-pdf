/* Add Dots PDF — Insert
   ----------------------
   Image, video, link and table marks. Each is an ordinary rectangular mark —
   an a/b box in PDF points, same as a rectangle shape — so the existing
   move, resize, rotate, undo, save and PDF export machinery in core.js
   already works for them with no changes there. This file only supplies
   how each type draws on screen, how it exports, and the popovers that
   create one.

   Reuses the mark-properties popover (EXT.markPop) for a border colour and
   width on the box types, and the same "type into a floating box" pattern
   the text tool uses (openEditor in core.js) for editing a table's cells. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[insert] core bridge missing'); return; }

  X.on('ready', function () {
    const S = X.S, $ = X.$, PDFLib = X.PDFLib, SVGNS = X.SVGNS;

    /* the tab and panel are static markup (same pattern as Page), but the
       ribbon only wires up tabs it knows about — this is what makes
       clicking "Insert" actually show panInsert */
    X.addRibbonTab('ribInsert', 'panInsert');

    function currentItem() {
      const it = S.items[S.current - 1];
      return (it && it.page) ? it : null;
    }

    /* a sensible default box for a freshly inserted mark: about two fifths
       of the page wide, centred either on the page or on an explicit point
       (where the user clicked to place it) */
    function centeredBox(it, aspect, center) {
      const v = it.page.view, pw = v[2] - v[0], ph = v[3] - v[1];
      const w = Math.min(pw * 0.42, 260);
      const h = aspect ? w / aspect : w * 0.62;
      const cx = center ? center[0] : v[0] + pw / 2;
      const cy = center ? center[1] : v[1] + ph / 2;
      return [[cx - w / 2, cy - h / 2], [cx + w / 2, cy + h / 2]];
    }

    /* arm-then-click placement, the same idea as the Pin tool: a popover
       collects what to place, then the next click on the page says where.
       fn(it, centerPt) builds and places the shape at that point. */
    function armPlacement(toolName, hint, fn) {
      X.hints[toolName] = hint;
      X.tools[toolName] = {
        down: function (it, at) {
          const c = it.vp.convertToPdfPoint(at[0], at[1]);
          fn(it, c);
          X.setTool('select');
        }
      };
      X.setTool(toolName);
      X.toast(hint);
    }

    function placeShape(it, s) {
      X.snapshot();
      it.shapes.push(s);
      X.drawShapes(it); X.drawThumb(it); X.updateMeta();
      X.setTool('select');
      S.sel = { it: it, i: it.shapes.length - 1 };
      X.drawShapes(it);
    }

    function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

    /* any picture file (js/imgread.js): PNG and JPEG as they are, every
       other kind made a PNG the saved PDF can hold */
    function readImageFile(file) {
      if (window.ADDPDF_IMGREAD) return window.ADDPDF_IMGREAD.read(file);
      return new Promise(function (resolve, reject) {
        const fr = new FileReader();
        fr.onload = function () {
          const img = new Image();
          img.onload = function () { resolve({ url: fr.result, w: img.naturalWidth || 1, h: img.naturalHeight || 1 }); };
          img.onerror = function () { reject(new Error('bad image')); };
          img.src = fr.result;
        };
        fr.onerror = function () { reject(fr.error); };
        fr.readAsDataURL(file);
      });
    }

    function blobToDataUrl(blob) {
      return new Promise(function (resolve, reject) {
        const fr = new FileReader();
        fr.onload = function () { resolve(fr.result); };
        fr.onerror = function () { reject(fr.error); };
        fr.readAsDataURL(blob);
      });
    }

    /* the angle a box-style mark reads as on screen — same maths textEl uses,
       applied once to the whole group instead of per line */
    /* The angle a box is drawn at on screen: its own turn (s.r) plus the
       page's, the way the saved PDF has it (painters/insert.ts draws it
       level in the page's own space, turned by s.r only, and a viewer then
       turns the page). Not 0 on a turned page even with no turn of its own. */
    function boxAngle(vp, s) {
      const mid = X.shapeMid(s);
      const a = X.dirAngle(vp, mid[0], mid[1], s.r || 0);
      return Math.abs(a) < 1e-6 ? 0 : a;
    }
    /* the box level, at its true size, about its middle on screen; turned by
       boxAngle. (Its corners' screen box would swap width and height on a
       page turned a quarter, squeezing a picture into the wrong shape.) */
    function boxViewport(vp, s) {
      const a = vp.convertToViewportPoint(s.a[0], s.a[1]);
      const b = vp.convertToViewportPoint(s.b[0], s.b[1]);
      const w = Math.abs(s.b[0] - s.a[0]) * vp.scale, h = Math.abs(s.b[1] - s.a[1]) * vp.scale;
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
      return { x: cx - w / 2, y: cy - h / 2, w: w, h: h, cx: cx, cy: cy };
    }
    function applyBoxTransform(g, vp, s, box) {
      const ang = boxAngle(vp, s);
      if (ang) g.setAttribute('transform', 'rotate(' + ang + ',' + box.cx + ',' + box.cy + ')');
    }
    function boxBorderEl(box, s) {
      const r = document.createElementNS(SVGNS, 'rect');
      r.setAttribute('x', box.x); r.setAttribute('y', box.y);
      r.setAttribute('width', box.w); r.setAttribute('height', box.h);
      r.setAttribute('fill', 'none');
      r.style.stroke = s.c; r.style.strokeWidth = Math.max(0.6, (s.w || 0) * S.scale);
      return r;
    }
    /* click without drag. The press selects the mark, redraws it and takes
       the pointer for the drag, so neither a click nor the release ever
       reaches this element: the release is watched for once, on the window,
       and one close to the press is the click. */
    function moveAndClick(g, it, idx, onClick) {
      g.style.pointerEvents = 'all';
      if (idx < 0) return;
      g.addEventListener('pointerdown', function (e) {
        /* where in the mark it was pressed, as fractions of its box (before
           the drag redraws it): the selection bar can shift the page before
           the release */
        const r = g.getBoundingClientRect();
        X.beginDrag(it, idx, e, 'move');
        if (!onClick || e.button !== 0 || S.tool !== 'select') return;
        const x = e.clientX, y = e.clientY;
        const at = { fx: (x - r.left) / (r.width || 1), fy: (y - r.top) / (r.height || 1) };
        window.addEventListener('pointerup', function up(ev) {
          window.removeEventListener('pointerup', up, true);
          if (S.tool !== 'select' || Math.hypot(ev.clientX - x, ev.clientY - y) > 4) return;
          setTimeout(function () { onClick(at); }, 0);   /* after the drag has let go */
        }, true);
      });
    }

    /* rotate a box corner about the box's own centre for export, the same
       way core.js rotates a text patch about its anchor */

    /* ================= shared image cache (image + video poster) ================= */
    /* pictures, video posters and the link and table fonts are embedded,
       and all four marks painted, by the engine */

    /* ================= IMAGE ================= */
    X.handleKind.image = 'rect';
    /* a corner handle keeps the picture's own proportions, as Acrobat does
       (Shift frees it, the same as any other box keeping them with Shift —
       js/core.js's resizeBox); a side handle still stretches just the one
       side, same as any other mark */
    X.keepRatio.image = function () { return true; };

    X.shapeRenderers.image = function (it, s, vp, idx) {
      const box = boxViewport(vp, s);
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'ins-mk');
      applyBoxTransform(g, vp, s, box);
      const im = document.createElementNS(SVGNS, 'image');
      im.setAttribute('x', box.x); im.setAttribute('y', box.y);
      im.setAttribute('width', box.w); im.setAttribute('height', box.h);
      im.setAttribute('preserveAspectRatio', 'none');
      /* the picture as edited in Photo (js/photo.js): its live copy while a
         slider moves, else the copy made from its settings */
      const href = X.photoHref ? X.photoHref(s) : s.url;
      im.setAttributeNS('http://www.w3.org/1999/xlink', 'href', href);
      im.setAttribute('href', href);
      /* its opacity, as the saved PDF has it */
      if (s.o != null && s.o < 1) im.style.opacity = String(s.o);
      g.appendChild(im);
      /* its pixels selected (js/pxsel.js): marching ants over it, in its box */
      const ants = X.pxAnts ? X.pxAnts(s, box) : null;
      if (ants) {
        const a = document.createElementNS(SVGNS, 'image');
        a.setAttribute('class', 'pxants');
        a.setAttribute('x', box.x); a.setAttribute('y', box.y);
        a.setAttribute('width', box.w); a.setAttribute('height', box.h);
        a.setAttribute('preserveAspectRatio', 'none');
        a.setAttributeNS('http://www.w3.org/1999/xlink', 'href', ants);
        a.setAttribute('href', ants);
        a.style.pointerEvents = 'none';
        a.style.imageRendering = 'pixelated';
        g.appendChild(a);
      }
      if (s.w) g.appendChild(boxBorderEl(box, s));
      moveAndClick(g, it, idx, null);
      return g;
    };

    function placeImage(url, iw, ih, it, center) {
      it = it || currentItem();
      if (!it) { X.toast('Open a PDF first'); return; }
      const box = centeredBox(it, iw / ih, center);
      placeShape(it, { t: 'image', id: uid('img'), url: url, iw: iw, ih: ih, a: box[0], b: box[1], c: '#1C1F24', w: 0 });
      X.toast('Image placed');
    }
    function armImage(url, iw, ih) {
      armPlacement('insimg', 'Click where the image should go', function (it, c) { placeImage(url, iw, ih, it, c); });
    }

    /* Ctrl+V with a picture on the OS clipboard (copied from outside the
       app — a screenshot, another document, a browser image) drops it onto
       the current page as an ordinary image mark, centred, the same as
       picking one from disk. Typing into a field keeps its own paste; so
       does clipboard text with no picture alongside it. */
    document.addEventListener('paste', function (e) {
      const t = e.target;
      if (t && t.matches && t.matches('input,textarea,select,[contenteditable="true"]')) return;
      const cd = e.clipboardData || window.clipboardData;
      if (!cd) return;
      let file = null;
      if (cd.items) {
        for (let i = 0; i < cd.items.length; i++) {
          const item = cd.items[i];
          if (item.kind === 'file' && /^image\//.test(item.type)) { file = item.getAsFile(); break; }
        }
      }
      if (!file && cd.files && cd.files.length && /^image\//.test(cd.files[0].type)) file = cd.files[0];
      if (!file) return;
      e.preventDefault();
      readImageFile(file).then(function (img) { placeImage(img.url, img.w, img.h, currentItem(), null); })
        .catch(function () { X.toast('Could not paste that image'); });
    });

    /* device picker */
    $('btnInsImage').addEventListener('click', function () { X.togglePop('insImgPop', $('btnInsImage')); });
    X.registerPop('insImgPop', 'btnInsImage');
    $('insImgDevice').addEventListener('click', function () { $('insImgIn').click(); });
    $('insImgIn').addEventListener('change', function () {
      const f = this.files && this.files[0]; this.value = '';
      if (!f) return;
      readImageFile(f).then(function (img) { X.closePops(true); armImage(img.url, img.w, img.h); })
        .catch(function (err) { X.toast(err && /HEIC|TIFF/.test(err.message) ? err.message : 'Could not read that image'); });
    });
    /* the middle of the part of the page that is on screen (at a high zoom,
       the page's own middle can be out of sight), in page points */
    function seenMiddle(it) {
      const v = it.page.view;
      const mid = [v[0] + (v[2] - v[0]) / 2, v[1] + (v[3] - v[1]) / 2];
      const host = it.inner || it.box;
      if (!it.vp || !host) return mid;
      const r = host.getBoundingClientRect();
      const st = $('stage'), sr = st ? st.getBoundingClientRect() : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      const x1 = Math.max(r.left, sr.left), x2 = Math.min(r.right, sr.right);
      const y1 = Math.max(r.top, sr.top), y2 = Math.min(r.bottom, sr.bottom);
      if (x2 - x1 < 20 || y2 - y1 < 20) return mid;
      return it.vp.convertToPdfPoint((x1 + x2) / 2 - r.left, (y1 + y2) / 2 - r.top);
    }
    /* Menu > Insert > Image (js/appbar.js): straight onto the page on screen,
       in its middle, selected; several pictures, each a little lower and to
       the right of the one before */
    if ($('insImgHere')) $('insImgHere').addEventListener('change', function () {
      const files = Array.prototype.slice.call(this.files || []); this.value = '';
      const it = currentItem();
      if (!files.length) return;
      if (!it) { X.toast('Open a document first, then Insert an image', true); return; }
      X.closePops(true);
      files.reduce(function (p, f, k) {
        return p.then(function () {
          return readImageFile(f).then(function (img) {
            const c = seenMiddle(it), step = 18 * k;
            placeImage(img.url, img.w, img.h, it, [c[0] + step, c[1] - step]);
          }).catch(function (err) {
            X.toast((err && /HEIC|TIFF/.test(err.message) ? err.message : 'Could not read ' + f.name), true);
          });
        });
      }, Promise.resolve());
    });
    /* ---- Menu > Insert > PDF: its pages placed on the page on screen, as
       pictures are, each an object to move, size, turn and group. The page
       itself is kept with it (s.pdf: a one-page PDF, upright), so the saved
       PDF has it in vector, its text still text (packages/engine
       painters/insert.ts); what the screen shows is the page drawn by pdf.js.
       More than one page: which ones, picked first (js/pagepick.js). */
    async function onePagePdf(lib, i) {
      const out = await PDFLib.PDFDocument.create();
      const sp = lib.getPage(i);
      const cb = sp.getCropBox();
      const rot = (((sp.getRotation().angle || 0) % 360) + 360) % 360;
      const emb = await out.embedPage(sp, { left: cb.x, bottom: cb.y, right: cb.x + cb.width, top: cb.y + cb.height });
      const side = rot === 90 || rot === 270;
      const W = side ? cb.height : cb.width, H = side ? cb.width : cb.height;
      const pg = out.addPage([W, H]);
      /* the page turned as a viewer shows it (its /Rotate is clockwise) */
      const at = { 0: [0, 0, 0], 90: [0, H, -90], 180: [W, H, 180], 270: [W, 0, 90] }[rot] || [0, 0, 0];
      pg.drawPage(emb, { x: at[0], y: at[1], rotate: PDFLib.degrees(at[2]) });
      const b64 = await out.saveAsBase64({ dataUri: true });
      return { url: b64, w: W, h: H };
    }
    async function pagePicture(doc, n) {
      const pg = await doc.getPage(n);
      const v1 = pg.getViewport({ scale: 1 });
      const k = Math.min(4, 2000 / Math.max(v1.width, v1.height));
      const vp = pg.getViewport({ scale: k });
      const c = document.createElement('canvas');
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      /* see-through where the page has nothing, as it saves */
      await pg.render({ canvasContext: c.getContext('2d'), viewport: vp, background: 'rgba(0,0,0,0)' }).promise;
      return { url: c.toDataURL('image/png'), w: c.width, h: c.height };
    }
    function pdfBox(it, w, h, center) {
      const v = it.page.view, pw = v[2] - v[0], ph = v[3] - v[1];
      const k = Math.min(1, (pw * 0.6) / w, (ph * 0.7) / h);
      const W = w * k, H = h * k;
      return [[center[0] - W / 2, center[1] - H / 2], [center[0] + W / 2, center[1] + H / 2]];
    }
    async function placePdfFiles(files) {
      const it = currentItem();
      if (!files.length) return;
      if (!it) { X.toast('Open a document first, then Insert a PDF', true); return; }
      const loaded = [];
      for (const f of files) {
        try {
          const bytes = new Uint8Array(await f.arrayBuffer());
          const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
          let lib = null;
          try { lib = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }); } catch (e) { lib = null; }
          loaded.push({ name: f.name, doc: doc, lib: lib });
        } catch (e) { X.toast('Could not open ' + f.name, true); }
      }
      if (!loaded.length) return;
      let picks = loaded.map(function () { return [1]; });
      if (loaded.some(function (L) { return L.doc.numPages > 1; }) && X.pickPdfPages) {
        picks = await X.pickPdfPages(loaded.map(function (L) { return { name: L.name, doc: L.doc }; }));
        if (!picks) { loaded.forEach(function (L) { try { L.doc.destroy(); } catch (e) { /* gone */ } }); return; }
      }
      const total = picks.reduce(function (n, p) { return n + p.length; }, 0);
      if (total > 1) X.toast('Placing ' + total + ' pages…', true);
      const made = [];
      for (let k = 0; k < loaded.length; k++) {
        const L = loaded[k];
        for (const n of picks[k]) {
          try {
            const pic = await pagePicture(L.doc, n);
            let vec = null;
            try { vec = L.lib ? await onePagePdf(L.lib, n - 1) : null; } catch (e) { vec = null; }
            /* its size on the page: the page's own, in points, made to fit */
            const v1 = (await L.doc.getPage(n)).getViewport({ scale: 1 });
            made.push({ pic: pic, vec: vec, w: v1.width, h: v1.height, name: L.name, n: n });
          } catch (e) { X.toast('Could not place page ' + n + ' of ' + L.name, true); }
        }
        try { L.doc.destroy(); } catch (e) { /* gone */ }
      }
      if (!made.length) return;
      const c = seenMiddle(it);
      X.snapshot();
      const idx = [];
      made.forEach(function (m, k) {
        const step = 18 * k;
        const box = pdfBox(it, m.w, m.h, [c[0] + step, c[1] - step]);
        const s = { t: 'image', id: uid('pdf'), url: m.pic.url, iw: m.pic.w, ih: m.pic.h, a: box[0], b: box[1], c: '#1C1F24', w: 0 };
        if (m.vec) s.pdf = { url: m.vec.url };
        it.shapes.push(s);
        idx.push(it.shapes.length - 1);
      });
      X.drawShapes(it); X.drawThumb(it); X.updateMeta();
      X.setTool('select');
      if (idx.length > 1 && X.setGroup) X.setGroup(it, idx); else S.sel = { it: it, i: idx[0] };
      X.drawShapes(it);
      if (X.syncMarkPop) X.syncMarkPop();
      X.toast(made.length === 1 ? 'PDF page placed' : made.length + ' PDF pages placed', true);
    }
    if ($('insPdfHere')) $('insPdfHere').addEventListener('change', function () {
      const files = Array.prototype.slice.call(this.files || []); this.value = '';
      X.closePops(true);
      placePdfFiles(files).catch(function () { X.toast('Could not place that PDF', true); });
    });
    X.placePdfFiles = placePdfFiles;

    [$('insImgIn'), $('insImgHere')].forEach(function (fi) { if (fi && window.ADDPDF_IMGREAD) fi.accept = window.ADDPDF_IMGREAD.ACCEPT; });

    /* online picture search — Openverse: free, openly-licensed, no sign-in */
    let imgSearchTimer = null, imgSearchSeq = 0;
    function renderImgResults(items, msg) {
      const host = $('insImgResults');
      if (msg) { host.innerHTML = '<div class="msg">' + X.esc(msg) + '</div>'; return; }
      host.innerHTML = '';
      items.forEach(function (r) {
        const b = document.createElement('button');
        b.type = 'button'; b.title = r.title || 'Insert this picture';
        const img = document.createElement('img');
        img.src = r.thumb; img.alt = r.title || '';
        img.loading = 'lazy';
        b.appendChild(img);
        b.addEventListener('click', function () {
          b.disabled = true;
          fetch(r.full).then(function (res) { if (!res.ok) throw new Error('fetch'); return res.blob(); })
            .then(function (blob) {
              return blobToDataUrl(blob).then(function (url) {
                const probe = new Image();
                probe.onload = function () { X.closePops(true); armImage(url, probe.naturalWidth || 1, probe.naturalHeight || 1); };
                probe.onerror = function () { X.toast('Could not load that picture'); };
                probe.src = url;
              });
            })
            .catch(function () { X.toast('Could not fetch that picture'); b.disabled = false; });
        });
        host.appendChild(b);
      });
      if (!items.length) renderImgResults([], 'No results');
    }
    $('insImgSearch').addEventListener('input', function () {
      const q = this.value.trim();
      clearTimeout(imgSearchTimer);
      if (!q) { $('insImgResults').innerHTML = ''; return; }
      const seq = ++imgSearchSeq;
      imgSearchTimer = setTimeout(function () {
        renderImgResults([], 'Searching…');
        fetch('https://api.openverse.org/v1/images/?q=' + encodeURIComponent(q) + '&page_size=12&mature=false')
          .then(function (r) { if (!r.ok) throw new Error('search failed'); return r.json(); })
          .then(function (data) {
            if (seq !== imgSearchSeq) return;
            const items = (data.results || []).map(function (x) {
              return { title: x.title, thumb: x.thumbnail || x.url, full: x.url };
            });
            renderImgResults(items);
          })
          .catch(function () { if (seq === imgSearchSeq) renderImgResults([], 'Search unavailable — check your connection'); });
      }, 450);
    });
    $('insImgSearch').addEventListener('keydown', function (e) { e.stopPropagation(); });

    /* ---- crop: bake a sub-rectangle into a fresh image, in place ---- */
    let cropModal = null, cropState = null;
    function buildCropModal() {
      if (cropModal) return cropModal;
      const m = document.createElement('div');
      m.className = 'sigmodal'; m.id = 'cropModal'; m.hidden = true;
      m.innerHTML =
        '<div class="sigbox" role="dialog" aria-modal="true" aria-label="Crop image">' +
        '<header><b>Crop image</b><span class="grow"></span><button class="x" id="cropClose" aria-label="Cancel">&times;</button></header>' +
        '<div id="cropStage"><img id="cropSrcImg" alt=""><div id="cropBox"><i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i></div></div>' +
        '<footer><span class="grow"></span><button class="btn" id="cropCancelBtn">Cancel</button>' +
        '<button class="btn primary" id="cropApplyBtn">Apply crop</button></footer></div>';
      document.body.appendChild(m);
      cropModal = m;
      function close() { m.hidden = true; cropState = null; }
      $('cropClose').addEventListener('click', close);
      $('cropCancelBtn').addEventListener('click', close);
      m.addEventListener('click', function (e) { if (e.target === m) close(); });
      document.addEventListener('keydown', function (e) { if (!m.hidden && e.key === 'Escape') close(); });

      const box = $('cropBox');
      function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
      function drag(mode) {
        return function (e) {
          e.preventDefault(); e.stopPropagation();
          const img = $('cropSrcImg');
          const stageR = img.getBoundingClientRect();
          const st = cropState;
          function move(ev) {
            const x = clamp(ev.clientX, stageR.left, stageR.right) - stageR.left;
            const y = clamp(ev.clientY, stageR.top, stageR.bottom) - stageR.top;
            if (mode === 'move') {
              const w = st.x2 - st.x1, h = st.y2 - st.y1;
              const dx = x - st.gx, dy = y - st.gy;
              st.x1 = clamp(st.ox1 + dx, 0, stageR.width - w); st.x2 = st.x1 + w;
              st.y1 = clamp(st.oy1 + dy, 0, stageR.height - h); st.y2 = st.y1 + h;
            } else {
              if (mode.indexOf('l') >= 0) st.x1 = clamp(x, 0, st.x2 - 24);
              if (mode.indexOf('r') >= 0) st.x2 = clamp(x, st.x1 + 24, stageR.width);
              if (mode.indexOf('t') >= 0) st.y1 = clamp(y, 0, st.y2 - 24);
              if (mode.indexOf('b') >= 0) st.y2 = clamp(y, st.y1 + 24, stageR.height);
            }
            paint();
          }
          function up() { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); }
          if (mode === 'move') {
            st.gx = clamp(e.clientX, stageR.left, stageR.right) - stageR.left;
            st.gy = clamp(e.clientY, stageR.top, stageR.bottom) - stageR.top;
            st.ox1 = st.x1; st.oy1 = st.y1;
          }
          document.addEventListener('pointermove', move);
          document.addEventListener('pointerup', up);
        };
      }
      function paint() {
        const st = cropState; if (!st) return;
        box.style.left = st.x1 + 'px'; box.style.top = st.y1 + 'px';
        box.style.width = (st.x2 - st.x1) + 'px'; box.style.height = (st.y2 - st.y1) + 'px';
      }
      box.addEventListener('pointerdown', drag('move'));
      box.querySelector('.tl').addEventListener('pointerdown', drag('tl'));
      box.querySelector('.tr').addEventListener('pointerdown', drag('tr'));
      box.querySelector('.bl').addEventListener('pointerdown', drag('bl'));
      box.querySelector('.br').addEventListener('pointerdown', drag('br'));
      cropModal._paint = paint;

      $('cropApplyBtn').addEventListener('click', function () {
        const st = cropState, s = st && st.shape; if (!st || !s) return;
        const img = $('cropSrcImg');
        const kx = img.naturalWidth / img.clientWidth, ky = img.naturalHeight / img.clientHeight;
        const sx = Math.round(st.x1 * kx), sy = Math.round(st.y1 * ky);
        const sw = Math.max(1, Math.round((st.x2 - st.x1) * kx)), sh = Math.max(1, Math.round((st.y2 - st.y1) * ky));
        /* Photo (js/photo.js): the crop is a setting, the picture kept whole */
        if (X.photoCrop) {
          const frac = { x: sx / img.naturalWidth, y: sy / img.naturalHeight, w: sw / img.naturalWidth, h: sh / img.naturalHeight };
          X.photoCrop(st.it, s, frac);
          close();
          return;
        }
        const cv = document.createElement('canvas');
        cv.width = sw; cv.height = sh;
        cv.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        const url = cv.toDataURL('image/png');
        X.snapshot();
        s.url = url; s.iw = sw; s.ih = sh;
        X.drawShapes(st.it); X.drawThumb(st.it); X.updateMeta();
        close();
        X.toast('Crop applied');
      });
      return m;
    }
    function openCropModal(it, s) {
      const m = buildCropModal();
      $('cropSrcImg').src = s.url;
      m.hidden = false;
      const img = $('cropSrcImg');
      function ready() {
        const r = img.getBoundingClientRect();
        /* the crop it has already (Photo), else most of the picture */
        const c = s.ph && s.ph.crop;
        cropState = c
          ? { it: it, shape: s, x1: r.width * c.x, y1: r.height * c.y, x2: r.width * (c.x + c.w), y2: r.height * (c.y + c.h) }
          : { it: it, shape: s, x1: r.width * 0.08, y1: r.height * 0.08, x2: r.width * 0.92, y2: r.height * 0.92 };
        cropModal._paint();
      }
      if (img.complete) ready(); else img.onload = ready;
    }

    X.openImageCrop = openCropModal;

    /* the border/crop controls that show on the properties popover when an
       image mark is selected — the same extension point a dimension tool
       would use for its own scale control */
    (function () {
      const el = document.createElement('div');
      el.className = 'mpimg';
      el.innerHTML =
        '<div class="pprow"><span>Pixels</span><b id="mpImgPx">—</b></div>' +
        '<div class="pprow" title="Effective resolution: the picture\'s pixels over the size it is placed at"><span>Resolution</span><b id="mpImgPpi">—</b></div>' +
        '<div class="ppbtns">' +
          /* with Photo (js/photo.js) the crop is in its section, and this is hidden there */
          '<button class="btn ppb" id="mpCropImg" type="button">Crop image…</button>' +
          '<button class="btn ppb" id="mpImgRatio" type="button" title="Back to the picture\'s own proportions: its height from its width">Original proportions</button>' +
        '</div>';
      /* the picture's own size, once per picture */
      const natural = {};
      function sizeOf(url, then) {
        if (!url) return;
        if (natural[url]) { if (natural[url].w) then(natural[url]); return; }
        natural[url] = {};
        const im = new Image();
        im.onload = function () { natural[url] = { w: im.naturalWidth, h: im.naturalHeight }; then(natural[url]); };
        im.src = url;
      }
      function paint(s) {
        const w = Math.abs(s.b[0] - s.a[0]), h = Math.abs(s.b[1] - s.a[1]);
        $('mpImgPx').textContent = '…';
        $('mpImgPpi').textContent = '…';
        sizeOf(s.ph && s.rend ? s.rend : s.url, function (n) {
          if (!n.w) return;
          $('mpImgPx').textContent = n.w + ' × ' + n.h + ' px';
          /* the lower of the two ways, as a print check reads it */
          const ppi = Math.min(n.w / Math.max(1e-6, w / 72), n.h / Math.max(1e-6, h / 72));
          $('mpImgPpi').textContent = Math.round(ppi) + ' ppi';
          $('mpImgRatio').disabled = Math.abs(w / h - n.w / n.h) < 0.002;
        });
      }
      X.markPop.image = { el: el, sync: paint };
      el.querySelector('#mpImgRatio').addEventListener('click', function () {
        const s = S.sel && S.sel.it.shapes[S.sel.i];
        const n = s && natural[s.ph && s.rend ? s.rend : s.url];
        if (!s || s.t !== 'image' || !n || !n.w) return;
        X.markEdit(function (m) {
          if (m.t !== 'image' || m !== s) return;
          const x1 = Math.min(m.a[0], m.b[0]), x2 = Math.max(m.a[0], m.b[0]), top = Math.max(m.a[1], m.b[1]);
          const h = (x2 - x1) * n.h / n.w;
          m.a = [x1, top - h]; m.b = [x2, top];
        });
        X.drawThumb(S.sel.it);
      });
      el.querySelector('#mpCropImg').addEventListener('click', function (e) {
        e.stopPropagation();
        if (!S.sel) return;
        const s = S.sel.it.shapes[S.sel.i];
        if (s && s.t === 'image') openCropModal(S.sel.it, s);
      });
    })();

    /* ================= VIDEO ================= */
    X.handleKind.video = 'rect';

    function playIconPath(box) {
      const s = Math.min(box.w, box.h) * 0.28;
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      return [[cx - s * 0.5, cy - s * 0.62], [cx - s * 0.5, cy + s * 0.62], [cx + s * 0.75, cy]];
    }
    X.shapeRenderers.video = function (it, s, vp, idx) {
      const box = boxViewport(vp, s);
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'ins-mk');
      applyBoxTransform(g, vp, s, box);
      if (s.url) {
        const im = document.createElementNS(SVGNS, 'image');
        im.setAttribute('x', box.x); im.setAttribute('y', box.y);
        im.setAttribute('width', box.w); im.setAttribute('height', box.h);
        im.setAttribute('preserveAspectRatio', 'none');
        im.setAttributeNS('http://www.w3.org/1999/xlink', 'href', s.url);
        im.setAttribute('href', s.url);
        g.appendChild(im);
      } else {
        const r = document.createElementNS(SVGNS, 'rect');
        r.setAttribute('x', box.x); r.setAttribute('y', box.y);
        r.setAttribute('width', box.w); r.setAttribute('height', box.h);
        r.setAttribute('fill', '#14161A');
        g.appendChild(r);
      }
      const dim = Math.min(box.w, box.h);
      const disc = document.createElementNS(SVGNS, 'circle');
      disc.setAttribute('cx', box.cx); disc.setAttribute('cy', box.cy); disc.setAttribute('r', dim * 0.17);
      disc.setAttribute('fill', 'rgba(5,5,5,.62)');
      g.appendChild(disc);
      const tri = document.createElementNS(SVGNS, 'polygon');
      tri.setAttribute('points', playIconPath(box).map(function (p) { return p[0] + ',' + p[1]; }).join(' '));
      tri.setAttribute('fill', '#fff');
      g.appendChild(tri);
      if (s.w) g.appendChild(boxBorderEl(box, s));
      moveAndClick(g, it, idx, function () { playVideo(s); });
      return g;
    };

    function playVideo(s) {
      if (!s.src) { X.toast('No video source for this mark'); return; }
      $('vidPlayEl').src = s.src;
      $('vidPlay').hidden = false;
      $('vidPlayEl').play().catch(function () {});
    }
    $('vidPlayClose').addEventListener('click', closeVideo);
    $('vidPlay').addEventListener('click', function (e) { if (e.target === $('vidPlay')) closeVideo(); });
    document.addEventListener('keydown', function (e) { if (!$('vidPlay').hidden && e.key === 'Escape') closeVideo(); });
    function closeVideo() { $('vidPlayEl').pause(); $('vidPlayEl').removeAttribute('src'); $('vidPlay').hidden = true; }

    function placeVideo(poster, iw, ih, src, it, center) {
      it = it || currentItem();
      if (!it) { X.toast('Open a PDF first'); return; }
      const box = centeredBox(it, iw && ih ? iw / ih : 16 / 9, center);
      placeShape(it, {
        t: 'video', id: uid('vid'), url: poster || '', iw: iw || 0, ih: ih || 0,
        src: src, a: box[0], b: box[1], c: '#1C1F24', w: 0
      });
      X.toast('Video placed');
    }
    function armVideo(poster, iw, ih, src) {
      armPlacement('insvid', 'Click where the video should go', function (it, c) { placeVideo(poster, iw, ih, src, it, c); });
    }
    function captureVideoPoster(file) {
      return new Promise(function (resolve, reject) {
        const url = URL.createObjectURL(file);
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'metadata'; v.src = url;
        v.addEventListener('loadeddata', function () {
          const cv = document.createElement('canvas');
          cv.width = v.videoWidth || 320; cv.height = v.videoHeight || 180;
          try {
            cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
            resolve({ poster: cv.toDataURL('image/jpeg', 0.85), iw: cv.width, ih: cv.height, src: url });
          } catch (e) { resolve({ poster: null, iw: cv.width, ih: cv.height, src: url }); }
        }, { once: true });
        v.addEventListener('error', function () { reject(new Error('bad video')); }, { once: true });
      });
    }

    $('btnInsVideo').addEventListener('click', function () { X.togglePop('insVideoPop', $('btnInsVideo')); });
    X.registerPop('insVideoPop', 'btnInsVideo');
    $('insVidDevice').addEventListener('click', function () { $('insVidIn').click(); });
    $('insVidIn').addEventListener('change', function () {
      const f = this.files && this.files[0]; this.value = '';
      if (!f) return;
      $('insVidNote').textContent = 'Reading the video…';
      captureVideoPoster(f).then(function (r) {
        $('insVidNote').textContent = '';
        X.closePops(true);
        armVideo(r.poster, r.iw, r.ih, r.src);
      }).catch(function () { $('insVidNote').textContent = ''; X.toast('Could not read that video'); });
    });
    $('insVidUrlGo').addEventListener('click', function () {
      let u = $('insVidUrl').value.trim();
      if (!u) { X.toast('Paste a video URL first'); return; }
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      $('insVidUrl').value = '';
      X.closePops(true);
      armVideo(null, 0, 0, u);
    });
    $('insVidCancel').addEventListener('click', function () { X.closePops(true); });
    ['insVidUrl'].forEach(function (id) { $(id).addEventListener('keydown', function (e) { e.stopPropagation(); }); });

    /* ================= LINK ================= */
    X.handleKind.link = 'rect';
    const LINK_COLOR = '#2F6FED';
    let linkStyle = 'icon';   /* remembered between opens of the popover */

    function linkIcon(g, box, s) {
      const dim = Math.min(box.w, box.h);
      const c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('cx', box.cx); c.setAttribute('cy', box.cy); c.setAttribute('r', dim / 2);
      c.setAttribute('fill', s.c || LINK_COLOR);
      c.setAttribute('stroke', '#FFFFFF'); c.setAttribute('stroke-width', Math.max(1, dim * 0.06));
      g.appendChild(c);
      const path = document.createElementNS(SVGNS, 'path');
      const k = dim * 0.16;
      path.setAttribute('d',
        'M ' + (box.cx - k * 1.4) + ' ' + (box.cy + k * 0.5) +
        ' a ' + k + ' ' + k + ' 0 0 1 0 ' + (-k * 1.4) +
        ' l ' + k * 0.6 + ' ' + (-k * 0.6) +
        ' a ' + k + ' ' + k + ' 0 0 1 ' + k * 1.4 + ' 0' +
        ' M ' + (box.cx + k * 1.4) + ' ' + (box.cy - k * 0.5) +
        ' a ' + k + ' ' + k + ' 0 0 1 0 ' + (k * 1.4) +
        ' l ' + (-k * 0.6) + ' ' + k * 0.6 +
        ' a ' + k + ' ' + k + ' 0 0 1 ' + (-k * 1.4) + ' 0');
      path.setAttribute('fill', 'none'); path.setAttribute('stroke', '#FFFFFF');
      path.setAttribute('stroke-width', Math.max(1, dim * 0.09)); path.setAttribute('stroke-linecap', 'round');
      g.appendChild(path);
    }
    /* in page points, as the PDF has it (painters/insert.ts), so the label
       keeps to the page at every zoom */
    function linkFontSize(box) { return Math.max(8, Math.min(16, box.h / S.scale * 0.55)) * S.scale; }
    /* a table's text: from its rows' height in points, as the PDF has it */
    function tableFontSize(box, rows) { return Math.max(6.5, Math.min(10.5, box.h / S.scale / rows * 0.34)) * S.scale; }
    function linkLabel(s) { return s.label || s.url || 'Link'; }
    function linkUnderline(g, box, s) {
      const fs = linkFontSize(box);
      const t = document.createElementNS(SVGNS, 'text');
      t.setAttribute('x', box.x); t.setAttribute('y', box.cy + fs * 0.35);
      t.setAttribute('font-size', fs); t.setAttribute('fill', s.c || LINK_COLOR);
      t.style.textDecoration = 'underline';
      t.textContent = linkLabel(s);
      g.appendChild(t);
    }
    function linkButton(g, box, s) {
      const r = document.createElementNS(SVGNS, 'rect');
      r.setAttribute('x', box.x); r.setAttribute('y', box.y);
      r.setAttribute('width', box.w); r.setAttribute('height', box.h);
      r.setAttribute('rx', Math.min(10, box.h / 2));
      r.setAttribute('fill', s.c || LINK_COLOR);
      g.appendChild(r);
      const fs = linkFontSize(box);
      const t = document.createElementNS(SVGNS, 'text');
      t.setAttribute('x', box.cx); t.setAttribute('y', box.cy + fs * 0.35);
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('font-size', fs); t.setAttribute('font-weight', '700'); t.setAttribute('fill', '#FFFFFF');
      t.textContent = linkLabel(s);
      g.appendChild(t);
    }
    X.shapeRenderers.link = function (it, s, vp, idx) {
      const box = boxViewport(vp, s);
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'ins-mk');
      applyBoxTransform(g, vp, s, box);
      if (s.style === 'underline') linkUnderline(g, box, s);
      else if (s.style === 'button') linkButton(g, box, s);
      else linkIcon(g, box, s);
      moveAndClick(g, it, idx, function () { window.open(s.url, '_blank', 'noopener'); });
      const tip = document.createElementNS(SVGNS, 'title');
      tip.textContent = s.url;
      g.appendChild(tip);
      return g;
    };

    function placeLink(url, style, label, it, center) {
      it = it || currentItem();
      if (!it) { X.toast('Open a PDF first'); return; }
      const box = centeredBox(it, 1, center);
      const cx = center ? center[0] : (box[0][0] + box[1][0]) / 2;
      const cy = center ? center[1] : (box[0][1] + box[1][1]) / 2;
      let a, b;
      if (style === 'icon') {
        const side = Math.min(box[1][0] - box[0][0], box[1][1] - box[0][1], 26);
        a = [cx - side / 2, cy - side / 2]; b = [cx + side / 2, cy + side / 2];
      } else {
        const fs = 12, pad = style === 'button' ? 16 : 2;
        const lw = X.textWidth({ f: 'helv', b: style === 'button', i: false, size: fs }, label || url) || (label || url).length * fs * 0.55;
        const w = lw + pad * 2, h = fs * (style === 'button' ? 2.1 : 1.6);
        a = [cx - w / 2, cy - h / 2]; b = [cx + w / 2, cy + h / 2];
      }
      placeShape(it, { t: 'link', id: uid('lnk'), url: url, style: style, label: label || '', a: a, b: b, c: LINK_COLOR });
      X.toast('Link placed');
    }
    function armLink(url, style, label) {
      armPlacement('inslink', 'Click where the link should go', function (it, c) { placeLink(url, style, label, it, c); });
    }
    $('btnInsLink').addEventListener('click', function () { X.togglePop('insLinkPop', $('btnInsLink')); });
    X.registerPop('insLinkPop', 'btnInsLink');
    (function () {
      const host = $('insLinkStyle');
      if (!host) return;
      Array.prototype.forEach.call(host.querySelectorAll('button'), function (b) {
        b.classList.toggle('on', b.dataset.style === linkStyle);
        b.addEventListener('click', function () {
          linkStyle = b.dataset.style;
          Array.prototype.forEach.call(host.querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
          $('insLinkLabelRow').hidden = linkStyle === 'icon';
        });
      });
      $('insLinkLabelRow').hidden = linkStyle === 'icon';
    })();
    $('insLinkGo').addEventListener('click', function () {
      let u = $('insLinkUrl').value.trim();
      if (!u) { X.toast('Type a URL first'); return; }
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      const label = $('insLinkLabel') ? $('insLinkLabel').value.trim() : '';
      $('insLinkUrl').value = '';
      if ($('insLinkLabel')) $('insLinkLabel').value = '';
      X.closePops(true);
      armLink(u, linkStyle, label);
    });
    $('insLinkUrl').addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); $('insLinkGo').click(); }
    });

    /* ================= TABLE ================= */
    X.handleKind.table = 'rect';
    const TABLE_LINE = '#8A8F98';

    function blankCells(rows, cols) {
      const g = [];
      for (let r = 0; r < rows; r++) { const row = []; for (let c = 0; c < cols; c++) row.push(''); g.push(row); }
      return g;
    }

    /* columns/rows are stored as ratios (fractions of the box that sum to 1),
       not equal division, so each one can be resized on its own — the whole
       table's own corner-resize handles keep working since ratios are
       relative to whatever box.w/box.h currently is */
    function colFracs(s) { return (s.colW && s.colW.length === s.cols) ? s.colW : Array(s.cols).fill(1 / s.cols); }
    function rowFracs(s) { return (s.rowH && s.rowH.length === s.rows) ? s.rowH : Array(s.rows).fill(1 / s.rows); }
    function cumFracs(fracs) { let acc = 0; return [0].concat(fracs.map(function (f) { acc += f; return acc; })); }
    /* move divider i (between entries i-1 and i) to cumulative fraction
       target, borrowing only from its immediate neighbour so every other
       column/row stays exactly where it was */
    function applyDividerFrac(fracs, i, target) {
      const before = fracs.slice(0, i - 1).reduce(function (a, b) { return a + b; }, 0);
      const pairSum = fracs[i - 1] + fracs[i];
      const MIN = 0.035;
      let a = Math.max(MIN, Math.min(pairSum - MIN, target - before));
      fracs[i - 1] = a; fracs[i] = pairSum - a;
    }
    function dividerDrag(e, it, s, kind, i) {
      e.stopPropagation(); e.preventDefault();
      let moved = false;
      function move(ev) {
        moved = true;
        /* .capture is display:none in Select mode — which is exactly when a
           divider handle is draggable — so it has no box to measure. .anno
           (the SVG the shape itself renders into) is always live, and unlike
           .capture it already sits inside the crop-shifted .inner, so no
           extra offset is needed on top of it. */
        const r = it.anno.getBoundingClientRect();
        const box = boxViewport(it.vp, s);
        /* the pointer in the table's own frame, it being drawn turned with
           its own angle and the page's (boxAngle) */
        const t = -boxAngle(it.vp, s) * Math.PI / 180;
        const qx = ev.clientX - r.left - box.cx, qy = ev.clientY - r.top - box.cy;
        const px = box.cx + qx * Math.cos(t) - qy * Math.sin(t), py = box.cy + qx * Math.sin(t) + qy * Math.cos(t);
        if (kind === 'col') {
          const fracs = colFracs(s).slice();
          applyDividerFrac(fracs, i, (px - box.x) / box.w);
          s.colW = fracs;
        } else {
          const fracs = rowFracs(s).slice();
          applyDividerFrac(fracs, i, (py - box.y) / box.h);
          s.rowH = fracs;
        }
        X.drawShapes(it);
      }
      function up() {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        if (moved) { X.updateMeta(); X.drawThumb(it); }
      }
      X.snapshot();
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    }

    X.shapeRenderers.table = function (it, s, vp, idx) {
      const box = boxViewport(vp, s);
      const selected = idx >= 0 && S.sel && S.sel.it === it && S.sel.i === idx;
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'ins-mk');
      applyBoxTransform(g, vp, s, box);
      const bg = document.createElementNS(SVGNS, 'rect');
      bg.setAttribute('x', box.x); bg.setAttribute('y', box.y);
      bg.setAttribute('width', box.w); bg.setAttribute('height', box.h);
      bg.setAttribute('fill', '#808080'); bg.style.fillOpacity = '0.05';
      g.appendChild(bg);
      const rows = s.rows, cols = s.cols;
      const colX = cumFracs(colFracs(s)).map(function (f) { return box.x + f * box.w; });
      const rowY = cumFracs(rowFracs(s)).map(function (f) { return box.y + f * box.h; });
      const sw = Math.max(0.6, (s.w || 1) * S.scale * 0.5);
      function line(x1, y1, x2, y2) {
        const l = document.createElementNS(SVGNS, 'line');
        l.setAttribute('x1', x1); l.setAttribute('y1', y1); l.setAttribute('x2', x2); l.setAttribute('y2', y2);
        l.style.stroke = s.c || TABLE_LINE; l.style.strokeWidth = sw;
        g.appendChild(l);
      }
      rowY.forEach(function (y) { line(box.x, y, box.x + box.w, y); });
      colX.forEach(function (x) { line(x, box.y, x, box.y + box.h); });
      const fs = tableFontSize(box, rows);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const txt = (s.cells[r] && s.cells[r][c]) || '';
          if (!txt) continue;
          const t = document.createElementNS(SVGNS, 'text');
          t.setAttribute('x', colX[c] + 4);
          t.setAttribute('y', (rowY[r] + rowY[r + 1]) / 2 + fs * 0.32);
          t.setAttribute('font-size', fs);
          t.setAttribute('fill', '#1C1F24');
          t.textContent = txt.length > 40 ? txt.slice(0, 39) + '…' : txt;
          g.appendChild(t);
        }
      }
      moveAndClick(g, it, idx, function (e) { openTableEditor(it, s, idx, e); });
      if (selected) {
        for (let c = 1; c < cols; c++) {
          const h = document.createElementNS(SVGNS, 'rect');
          h.setAttribute('x', colX[c] - 3); h.setAttribute('y', box.y - 5);
          h.setAttribute('width', 6); h.setAttribute('height', box.h + 10);
          h.setAttribute('fill', 'transparent'); h.style.cursor = 'col-resize';
          h.addEventListener('pointerdown', function (e) { dividerDrag(e, it, s, 'col', c); });
          g.appendChild(h);
        }
        for (let r = 1; r < rows; r++) {
          const h = document.createElementNS(SVGNS, 'rect');
          h.setAttribute('x', box.x - 5); h.setAttribute('y', rowY[r] - 3);
          h.setAttribute('width', box.w + 10); h.setAttribute('height', 6);
          h.setAttribute('fill', 'transparent'); h.style.cursor = 'row-resize';
          h.addEventListener('pointerdown', function (e) { dividerDrag(e, it, s, 'row', r); });
          g.appendChild(h);
        }
      }
      return g;
    };

    function placeTable(rows, cols, it, center) {
      it = it || currentItem();
      if (!it) { X.toast('Open a PDF first'); return; }
      rows = Math.max(1, Math.min(24, rows | 0)); cols = Math.max(1, Math.min(12, cols | 0));
      const v = it.page.view, pw = v[2] - v[0], ph = v[3] - v[1];
      const w = Math.min(pw * 0.7, cols * 60), h = Math.min(ph * 0.5, rows * 24);
      const cx = center ? center[0] : v[0] + pw / 2, cy = center ? center[1] : v[1] + ph / 2;
      const x = cx - w / 2, y = cy - h / 2;
      placeShape(it, {
        t: 'table', id: uid('tbl'), rows: rows, cols: cols, cells: blankCells(rows, cols),
        a: [x, y], b: [x + w, y + h], c: TABLE_LINE, w: 1
      });
      X.toast('Table placed');
    }
    function armTable(rows, cols) {
      armPlacement('instable', 'Click where the table should go', function (it, c) { placeTable(rows, cols, it, c); });
    }

    /* grid-picker popover */
    (function () {
      const GN = 8;
      const grid = $('insTableGrid');
      const cells = [];
      for (let r = 0; r < GN; r++) for (let c = 0; c < GN; c++) {
        const i = document.createElement('i');
        i.dataset.r = r; i.dataset.c = c;
        grid.appendChild(i); cells.push(i);
      }
      function paint(rows, cols) {
        cells.forEach(function (i) {
          i.classList.toggle('on', +i.dataset.r < rows && +i.dataset.c < cols);
        });
        $('insTableNote').textContent = cols + ' × ' + rows;
      }
      paint(4, 4);
      grid.addEventListener('pointerover', function (e) {
        const i = e.target.closest('i'); if (!i) return;
        paint(+i.dataset.r + 1, +i.dataset.c + 1);
      });
      grid.addEventListener('click', function (e) {
        const i = e.target.closest('i'); if (!i) return;
        const rows = +i.dataset.r + 1, cols = +i.dataset.c + 1;
        $('insTableRows').value = rows; $('insTableCols').value = cols;
        X.closePops(true);
        armTable(rows, cols);
      });
      grid.addEventListener('pointerleave', function () {
        paint(+$('insTableRows').value || 4, +$('insTableCols').value || 4);
      });
    })();
    $('btnInsTable').addEventListener('click', function () { X.togglePop('insTablePop', $('btnInsTable')); });
    X.registerPop('insTablePop', 'btnInsTable');
    $('insTableGo').addEventListener('click', function () {
      const rows = +$('insTableRows').value || 1, cols = +$('insTableCols').value || 1;
      X.closePops(true);
      armTable(rows, cols);
    });
    $('insTableCancel').addEventListener('click', function () { X.closePops(true); });
    ['insTableRows', 'insTableCols'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') $('insTableGo').click(); });
    });

    /* ---- typing in a placed table, as in WPS: the cells themselves turn
       editable, laid exactly over the drawn ones, with the caret in the
       cell that was clicked. Tab / Shift+Tab, Enter and the arrows move
       between cells (Tab past the last adds a row); a click anywhere else
       keeps what was typed, Escape drops it. The small bar under the table
       adds and removes rows and columns. `tableEditing` carries everything
       close needs. ---- */
    let tableEditing = null;

    function readTableCells(tEl) {
      const out = [];
      tEl.querySelectorAll('tr').forEach(function (tr) {
        const rowVals = [];
        tr.querySelectorAll('td').forEach(function (td) { rowVals.push(td.textContent.replace(/\s+/g, ' ').trim()); });
        out.push(rowVals);
      });
      return out;
    }
    function closeTableEditor(commit) {
      const st = tableEditing; if (!st) return;
      tableEditing = null;
      document.removeEventListener('pointerdown', st.outside, true);
      if (commit) {
        const data = readTableCells(st.tEl);
        const rows = data.length, cols = rows ? data[0].length : st.s.cols;
        const changed = JSON.stringify(data) !== JSON.stringify(st.s.cells) || rows !== st.s.rows || cols !== st.s.cols;
        if (changed) {
          X.snapshot();
          /* a new row or column takes an even share; the rest keep theirs */
          if (cols !== st.s.cols) st.s.colW = null;
          if (rows !== st.s.rows) st.s.rowH = null;
          st.s.rows = rows; st.s.cols = cols; st.s.cells = data;
        }
      }
      st.wrap.remove();
      X.drawShapes(st.it); X.drawThumb(st.it); X.updateMeta();
    }

    function openTableEditor(it, s, idx, e) {
      if (tableEditing) closeTableEditor(true);
      const vp = it.vp; if (!vp) return;
      const box = boxViewport(vp, s);
      const wrap = document.createElement('div');
      wrap.className = 'tabled';
      wrap.style.left = box.x + 'px'; wrap.style.top = box.y + 'px';
      wrap.style.width = box.w + 'px';
      const fs = tableFontSize(box, s.rows);

      let tEl = null;
      function build(rows, cols, data, colW, rowH) {
        const t = document.createElement('table');
        const cg = document.createElement('colgroup');
        (colW || Array(cols).fill(1 / cols)).forEach(function (f) {
          const c = document.createElement('col'); c.style.width = (f * 100) + '%'; cg.appendChild(c);
        });
        t.appendChild(cg);
        const fr = rowH || Array(rows).fill(1 / rows);
        for (let r = 0; r < rows; r++) {
          const tr = document.createElement('tr');
          tr.style.height = Math.max(fs * 1.6, fr[r] * box.h) + 'px';
          for (let c = 0; c < cols; c++) {
            const td = document.createElement('td');
            td.contentEditable = 'true';
            td.spellcheck = false;
            td.style.fontSize = fs + 'px';
            td.textContent = (data[r] && data[r][c]) || '';
            tr.appendChild(td);
          }
          t.appendChild(tr);
        }
        if (tEl) wrap.replaceChild(t, tEl); else wrap.appendChild(t);
        tEl = t;
        if (tableEditing) tableEditing.tEl = t;
      }
      build(s.rows, s.cols, s.cells, s.colW && s.colW.length === s.cols ? s.colW : null,
            s.rowH && s.rowH.length === s.rows ? s.rowH : null);

      const bar = document.createElement('div');
      bar.className = 'tbar';
      bar.innerHTML =
        '<button data-a="row+" title="Add a row">+ Row</button>' +
        '<button data-a="col+" title="Add a column">+ Column</button>' +
        '<button data-a="row-" title="Remove the last row">− Row</button>' +
        '<button data-a="col-" title="Remove the last column">− Column</button>' +
        '<span class="grow"></span><button class="ok" data-a="ok" title="Keep (or click outside the table)">Done</button>';
      wrap.appendChild(bar);

      it.inner.appendChild(wrap);
      tableEditing = { it: it, s: s, idx: idx, wrap: wrap, tEl: tEl };

      function cells() { return Array.prototype.slice.call(tEl.querySelectorAll('td')); }
      function dims() { const rws = tEl.querySelectorAll('tr'); return [rws.length, rws[0] ? rws[0].children.length : 0]; }
      function focusCell(td) {
        if (!td) return;
        td.focus();
        const r = document.createRange(); r.selectNodeContents(td); r.collapse(false);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      }
      function reshape(rows, cols) {
        rows = Math.max(1, Math.min(60, rows)); cols = Math.max(1, Math.min(20, cols));
        const data = readTableCells(tEl);
        const fresh = blankCells(rows, cols);
        for (let r = 0; r < Math.min(rows, data.length); r++)
          for (let c = 0; c < Math.min(cols, data[r].length); c++) fresh[r][c] = data[r][c];
        build(rows, cols, fresh, null, null);
      }
      bar.addEventListener('pointerdown', function (ev) { ev.preventDefault(); });   /* keep the caret */
      bar.addEventListener('click', function (ev) {
        const b = ev.target.closest('button'); if (!b) return;
        ev.stopPropagation();
        const d = dims(), a = b.dataset.a;
        if (a === 'ok') { closeTableEditor(true); return; }
        if (a === 'row+') reshape(d[0] + 1, d[1]);
        if (a === 'col+') reshape(d[0], d[1] + 1);
        if (a === 'row-') reshape(d[0] - 1, d[1]);
        if (a === 'col-') reshape(d[0], d[1] - 1);
        focusCell(cells()[0]);
      });

      wrap.addEventListener('keydown', function (ev) {
        ev.stopPropagation();
        const td = ev.target.closest && ev.target.closest('td');
        if (ev.key === 'Escape') { ev.preventDefault(); closeTableEditor(false); return; }
        if (!td) return;
        const list = cells(), i = list.indexOf(td), d = dims(), cols = d[1];
        const caretAt = function (end) {
          const sel = window.getSelection();
          if (!sel.rangeCount || !sel.isCollapsed) return false;
          const len = td.textContent.length;
          const r = sel.getRangeAt(0).cloneRange(); r.selectNodeContents(td); r.setEnd(sel.anchorNode, sel.anchorOffset);
          const pos = r.toString().length;
          return end ? pos >= len : pos === 0;
        };
        let to = -1;
        if (ev.key === 'Tab') {
          to = ev.shiftKey ? i - 1 : i + 1;
          if (!ev.shiftKey && to >= list.length) { reshape(d[0] + 1, cols); focusCell(cells()[to]); ev.preventDefault(); return; }
        } else if (ev.key === 'Enter') to = ev.shiftKey ? i - cols : i + cols;
        else if (ev.key === 'ArrowUp') to = i - cols;
        else if (ev.key === 'ArrowDown') to = i + cols;
        else if (ev.key === 'ArrowLeft' && caretAt(false)) to = i - 1;
        else if (ev.key === 'ArrowRight' && caretAt(true)) to = i + 1;
        else return;
        ev.preventDefault();
        if (to >= 0 && to < list.length) focusCell(list[to]);
      });
      /* one line per cell, as it is drawn and saved */
      wrap.addEventListener('paste', function (ev) {
        const t = (ev.clipboardData || window.clipboardData).getData('text');
        if (t == null) return;
        ev.preventDefault();
        document.execCommand('insertText', false, t.replace(/\s+/g, ' '));
      });

      /* a click outside the table keeps what was typed */
      tableEditing.outside = function (ev) {
        if (wrap.contains(ev.target)) return;
        closeTableEditor(true);
      };
      setTimeout(function () {
        if (tableEditing && tableEditing.wrap === wrap) document.addEventListener('pointerdown', tableEditing.outside, true);
      }, 0);

      /* the caret in the cell that was clicked */
      let start = cells()[0];
      if (e && e.fx != null) {
        const pick = function (fracs, f) {
          const cum = cumFracs(fracs);
          for (let i = 0; i < fracs.length; i++) if (f < cum[i + 1]) return i;
          return fracs.length - 1;
        };
        const r = pick(rowFracs(s), e.fy), c = pick(colFracs(s), e.fx);
        start = cells()[r * s.cols + c] || start;
      }
      focusCell(start);
    }
  });
})();
