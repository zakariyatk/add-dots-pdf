/* Add Dots PDF — Image Trace, as Illustrator's
   ----------------------------------------------
   A placed picture (PNG, JPG, BMP: any image mark) traced into vector paths.
   With the picture selected, Properties has an Image Trace section: a
   preset and the Image Trace button. Traced, the section is Illustrator's
   Image Trace panel:

     Preset     Default, Auto Color, High and Low Fidelity Photo, 3, 6 and
                16 Colors, Shades of Gray, Black and White Logo, Sketched
                Art, Silhouettes, Line Art (Custom once a setting moves)
     View       Tracing Result, Outlines, Outlines with Source Image, Source
                Image (the screen only)
     Mode       Color, Grayscale, Black and White; Palette (Automatic,
                Limited, Full Tone) and Colors, Grays or Threshold
     Advanced   Paths, Corners, Noise, Method (Abutting or Overlapping),
                Create (Fills, Strokes and the Stroke width), Ignore White
     Preview    on: every change traces again at once; off: the changes
                wait for Trace
     Expand     the trace becomes paths on the page, one group of Pen paths
                (a filled area with holes is one compound Shape), each
                editable point by point with Direct Selection, recoloured,
                moved, sized and deleted like any other mark; Ungroup
                (Ctrl+Shift+G) takes the group apart
     Release    back to the picture as it was placed

   Until it is expanded the picture is a tracing object: still its image
   mark, the trace kept on it (s.trace, packages/engine src/trace.ts) and
   drawn in its place. It moves, sizes and turns as the picture does, and
   saves as the paths, in vector (the engine paints them; the pixels are
   not even embedded). Every change is one undo step.

   The tracing (js/tracecore.js) runs in a worker: the page never waits on
   it. A change made while one is running stops it and starts again. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[trace] core bridge missing'); return; }
  const CORE = window.ADDPDF_TRACE;
  if (!CORE) { console.error('[trace] js/tracecore.js missing'); return; }
  const E = window.ADDPDFEngine;
  const CORE_URL = (function () {
    const el = document.querySelector('script[src*="tracecore.js"]');
    return el ? el.src : 'js/tracecore.js';
  })();
  const SVGNS = 'http://www.w3.org/2000/svg';

  const VIEWS = [
    ['result', 'Tracing Result'], ['outlines', 'Outlines'],
    ['outlinesSource', 'Outlines with Source Image'], ['source', 'Source Image']
  ];

  /* ---------------- the worker ---------------- */

  let worker = null, workerOk = true, seq = 0, running = null;
  function stopRunning() {
    if (!running) return;
    const r = running;
    running = null;
    /* a worker part way through a big picture is stopped, not waited for */
    if (worker) { try { worker.terminate(); } catch (e) {} worker = null; }
    r.reject(Object.assign(new Error('cancelled'), { cancelled: true }));
  }
  function startWorker() {
    if (worker || !workerOk || typeof Worker === 'undefined') return worker;
    try {
      worker = new Worker(CORE_URL);
      worker.onmessage = function (e) {
        const m = e.data || {};
        if (!running || m.id !== running.id) return;
        if (m.stage) { running.step(m.stage, m.f); return; }
        const r = running;
        running = null;
        if (m.err) r.reject(new Error(m.err)); else r.resolve(m.res);
      };
      worker.onerror = function (e) {
        /* no worker here (a page opened from a file, an old browser): the
           page does the tracing itself */
        if (e && e.preventDefault) e.preventDefault();
        workerOk = false;
        try { worker.terminate(); } catch (er) {}
        worker = null;
        if (running) { const r = running; running = null; onPage(r); }
      };
    } catch (e) { workerOk = false; worker = null; }
    return worker;
  }
  function onPage(r) {
    running = r;
    setTimeout(function () {
      if (running !== r) return;
      try {
        const res = CORE.trace({ width: r.w, height: r.h, data: new Uint8ClampedArray(r.buf) }, r.p);
        running = null; r.resolve(res);
      } catch (e) { running = null; r.reject(e); }
    }, 30);
  }
  /** The picture's pixels traced with settings p; onStep(stage, fraction). */
  function traceImage(img, p, onStep) {
    stopRunning();
    return new Promise(function (resolve, reject) {
      const id = ++seq;
      /* a copy is posted, the cached pixels kept for the next change */
      const buf = img.data.slice().buffer;
      const r = { id: id, w: img.width, h: img.height, buf: buf, p: p, resolve: resolve, reject: reject, step: onStep || function () {} };
      running = r;
      const w = startWorker();
      if (!w) { onPage(r); return; }
      const copy = buf.slice(0);
      w.postMessage({ op: 'trace', id: id, w: r.w, h: r.h, buf: copy, p: p }, [copy]);
    });
  }

  /* ---------------- the picture's pixels ---------------- */

  /* the picture as it shows (edited in Photo, js/photo.js), at most `res`
     pixels on its longer side; the last one kept for the next change */
  let pixCache = null;
  function pixelsOf(s, res) {
    const href = X.photoHref ? X.photoHref(s) : s.url;
    if (pixCache && pixCache.href === href && pixCache.res === res) return Promise.resolve(pixCache.img);
    return new Promise(function (resolve, reject) {
      const im = new Image();
      im.onload = function () {
        const nw = im.naturalWidth || s.iw || 1, nh = im.naturalHeight || s.ih || 1;
        const k = Math.min(1, res / Math.max(nw, nh));
        const w = Math.max(1, Math.round(nw * k)), h = Math.max(1, Math.round(nh * k));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.imageSmoothingQuality = 'high';
        g.drawImage(im, 0, 0, w, h);
        const data = g.getImageData(0, 0, w, h);
        pixCache = { href: href, res: res, img: data };
        resolve(data);
      };
      im.onerror = function () { reject(new Error('The picture could not be read')); };
      im.src = href;
    });
  }

  /* ---------------- drawn on the page ---------------- */

  /* a trace's paths as SVG, made once for each result */
  const svgOf = new WeakMap();
  function pathD(d) {
    let s = 'M' + d[0] + ' ' + d[1];
    for (let i = 2; i + 5 < d.length; i += 6) s += 'C' + d[i] + ' ' + d[i + 1] + ' ' + d[i + 2] + ' ' + d[i + 3] + ' ' + d[i + 4] + ' ' + d[i + 5];
    if (d.length >= 8 && d[0] === d[d.length - 2] && d[1] === d[d.length - 1]) s += 'Z';
    return s;
  }
  function markup(v, outline) {
    let m = svgOf.get(v);
    if (!m) { m = {}; svgOf.set(v, m); }
    const key = outline ? 'o' : 'r';
    if (m[key]) return m[key];
    const out = [];
    v.items.forEach(function (it) {
      const d = it.l.map(pathD).join('');
      if (outline) out.push('<path d="' + d + '" fill="none" stroke="#1E1E1E" stroke-width="0.6" vector-effect="non-scaling-stroke"/>');
      else if (it.f) out.push('<path d="' + d + '" fill="' + it.f + '"/>');
      else if (it.s) out.push('<path d="' + d + '" fill="none" stroke="' + it.s + '" stroke-width="' + (it.sw || 1) + '" stroke-linecap="round" stroke-linejoin="round"/>');
    });
    return (m[key] = out.join(''));
  }

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    const pop = $('markPop');

    const orig = X.shapeRenderers.image;
    if (orig) {
      X.shapeRenderers.image = function (it, s, vp, idx) {
        const g = orig.apply(this, arguments);
        const t = s && s.trace;
        if (!g || !t || !t.v || !t.v.items) return g;
        const view = t.view || 'result';
        if (view === 'source') return g;
        const im = g.querySelector('image:not(.pxants)');
        if (!im) return g;
        const x = +im.getAttribute('x'), y = +im.getAttribute('y');
        const w = +im.getAttribute('width'), h = +im.getAttribute('height');
        /* the picture stays, unseen, to be clicked and dragged by */
        im.style.opacity = view === 'outlinesSource' ? '0.45' : '0';
        const layer = document.createElementNS(SVGNS, 'g');
        layer.setAttribute('class', 'trace-mk');
        layer.setAttribute('transform', 'translate(' + x + ',' + y + ') scale(' + (w / t.v.w) + ',' + (h / t.v.h) + ')');
        if (view === 'result' && s.o != null && s.o < 1) layer.style.opacity = String(s.o);
        layer.innerHTML = markup(t.v, view !== 'result');
        im.parentNode.insertBefore(layer, im.nextSibling);
        return g;
      };
    }

    /* ---------------- the selection ---------------- */

    function sel() {
      if (!S.sel || !S.sel.it || X.selList().length !== 1) return null;
      const s = S.sel.it.shapes[S.sel.i];
      return s && s.t === 'image' && !s.locked && s.url ? s : null;
    }
    function itemOf(s) {
      for (let i = 0; i < S.items.length; i++) if (S.items[i].shapes && S.items[i].shapes.indexOf(s) >= 0) return S.items[i];
      return null;
    }
    function redraw(s) {
      const it = itemOf(s);
      if (!it) return;
      X.drawShapes(it);
      if (X.drawThumb) X.drawThumb(it);
    }

    /* ---------------- the panel ---------------- */

    const esc = function (t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
    const slider = function (key, label, min, max, unit, hint) {
      return '<div class="phs" id="itrRow_' + key + '" title="' + esc(hint) + '"><label for="itr_' + key + '">' + label + '</label>' +
        '<span class="trn"><input type="number" class="phn" id="itrn_' + key + '" min="' + min + '" max="' + max + '" step="1" aria-label="' + label + ' value">' +
        (unit ? '<em>' + unit + '</em>' : '') + '</span>' +
        '<input type="range" id="itr_' + key + '" min="' + min + '" max="' + max + '" step="1"></div>';
    };
    const row = function (label, inner, id, cls) {
      return '<div class="pprow' + (cls ? ' ' + cls : '') + '"' + (id ? ' id="' + id + '"' : '') + '><span>' + label + '</span>' + inner + '</div>';
    };
    const presetOpts = function (custom) {
      return (custom ? '<option value="custom">Custom</option>' : '') +
        CORE.presets.map(function (q) { return '<option value="' + q[0] + '">' + esc(q[1]) + '</option>'; }).join('');
    };
    const sec = document.createElement('div');
    sec.className = 'mpphoto mptrace'; sec.id = 'mpTrace'; sec.hidden = true;
    sec.innerHTML =
      /* not traced yet: a preset and the button, as in Illustrator's Properties */
      '<div class="trstart" id="itrStart">' +
        '<select id="itrStartPreset" aria-label="Image Trace preset">' + presetOpts(false) + '</select>' +
        '<button type="button" class="btn ppb primary" id="itrGo" title="Trace the picture into vector paths">Image Trace</button>' +
      '</div>' +
      '<div class="trpanel" id="itrPanel" hidden>' +
        row('Preset', '<select id="itrPreset" aria-label="Preset">' + presetOpts(true) + '</select>') +
        row('View', '<select id="itrView" aria-label="View">' + VIEWS.map(function (v) { return '<option value="' + v[0] + '">' + v[1] + '</option>'; }).join('') + '</select>') +
        row('Mode', '<select id="itrMode" aria-label="Mode"><option value="color">Color</option><option value="gray">Grayscale</option><option value="bw">Black and White</option></select>') +
        row('Palette', '<select id="itrPalette" aria-label="Palette"><option value="auto">Automatic</option><option value="limited">Limited</option><option value="full">Full Tone</option></select>', 'itrPalRow') +
        slider('colors', 'Colors', 2, 30, '', 'How many colours the trace uses') +
        slider('grays', 'Grays', 2, 64, '', 'How many shades of grey the trace uses') +
        slider('threshold', 'Threshold', 0, 255, '', 'Pixels darker than this become black, the rest white') +
        '<details class="phg" id="itrAdv" open><summary>Advanced</summary><div class="phgb">' +
          slider('paths', 'Paths', 0, 100, '%', 'How closely the paths follow the pixels: higher, more anchor points and a tighter fit') +
          slider('corners', 'Corners', 0, 100, '%', 'How readily a sharp turn becomes a corner: higher, more corners') +
          slider('noise', 'Noise', 1, 100, 'px', 'Areas smaller than this many pixels are left out, taking the colour round them') +
          row('Method', '<span class="trseg" role="group" aria-label="Method">' +
            '<button type="button" class="ppb" id="itrAbut" data-m="abutting" title="Abutting: paths cut out of one another, edge to edge">Abutting</button>' +
            '<button type="button" class="ppb" id="itrOver" data-m="overlapping" title="Overlapping: stacked paths, each a little over the next">Overlapping</button></span>', null, 'trwide') +
          row('Create', '<span class="trchks">' +
            '<label class="phchk"><input type="checkbox" id="itrFills"> Fills</label>' +
            '<label class="phchk"><input type="checkbox" id="itrStrokes"> Strokes</label></span>', null, 'trwide') +
          slider('stroke', 'Stroke', 1, 100, 'px', 'The widest an area can be and still be traced as a stroke along its middle; wider ones are filled') +
          '<label class="phchk" title="White areas are left out: what is behind the picture shows through"><input type="checkbox" id="itrIgnoreWhite"> Ignore White</label>' +
        '</div></details>' +
        '<div class="trinfo" id="itrInfo"><span>Paths <b id="itrPaths">0</b></span><span>Colors <b id="itrColors">0</b></span><span>Anchors <b id="itrAnchors">0</b></span></div>' +
        '<div class="trstat" id="itrStat" role="status" aria-live="polite"></div>' +
        '<div class="trfoot">' +
          '<label class="phchk" title="Trace again at once on every change"><input type="checkbox" id="itrPreview"> Preview</label>' +
          '<button type="button" class="btn ppb" id="itrTrace" title="Trace with the settings above">Trace</button>' +
        '</div>' +
        '<div class="trfoot">' +
          '<button type="button" class="btn ppb primary" id="itrExpand" title="Turn the trace into paths: a group of editable Pen paths">Expand</button>' +
          '<button type="button" class="btn ppb" id="itrRelease" title="Back to the picture as it was placed">Release</button>' +
        '</div>' +
      '</div>';
    pop.appendChild(sec);

    /* ---------------- the settings ---------------- */

    let target = null;            /* the mark the panel was filled for */
    let draft = null;             /* settings changed with Preview off, not yet traced */

    function current(s) { return draft && draft.s === s ? draft.p : CORE.settings(s.trace && s.trace.p); }

    /* a change to the settings: with Preview, traced at once (one undo
       step); without, it waits for Trace */
    function setParam(changes) {
      const s = sel();
      if (!s || !s.trace) return;
      const p = Object.assign({}, current(s), changes);
      if (!('preset' in changes)) p.preset = 'custom';
      if (s.trace.noPreview) {
        draft = { s: s, p: p };
        sync();
        return;
      }
      apply(s, p);
    }
    function apply(s, p) {
      draft = null;
      X.snapshot();
      s.trace = Object.assign({}, s.trace, { p: p });
      run(s);
      sync();
    }

    /* ---------------- tracing ---------------- */

    let busy = null;              /* { s, t } while a trace runs */
    function run(s) {
      const t = s.trace;
      const p = CORE.settings(t.p);
      busy = { s: s, t: t };
      status('Tracing…');
      pixelsOf(s, p.res).then(function (img) {
        if (!busy || busy.t !== t) return null;
        return traceImage(img, p, function (stage) { if (busy && busy.t === t) status('Tracing… ' + stage); });
      }).then(function (res) {
        if (!res || !busy || busy.t !== t) return;
        busy = null;
        /* the settings were changed again, or undone, while it ran */
        if (s.trace !== t) return;
        s.trace = Object.assign({}, t, { v: res });
        status('');
        redraw(s);
        sync();
      }).catch(function (e) {
        if (e && e.cancelled) return;
        if (busy && busy.t === t) busy = null;
        status('');
        X.toast('Image Trace: ' + (e && e.message || 'the picture could not be traced'));
        sync();
      });
    }
    function status(t) { $('itrStat').textContent = t; $('itrStat').classList.toggle('on', !!t); }

    $('itrGo').addEventListener('click', function () {
      const s = sel();
      if (!s) return;
      const p = CORE.preset($('itrStartPreset').value) || CORE.settings({});
      X.snapshot();
      s.trace = { p: p, v: null, view: 'result' };
      run(s);
      sync();
    });

    /* ---------------- Expand and Release ---------------- */

    function expand() {
      const s = sel();
      if (!s || !s.trace || !s.trace.v) { if (s && s.trace) X.toast('Wait for the trace to finish, then Expand'); return; }
      const it = itemOf(s);
      if (!it) return;
      const marks = E.traceMarks(s);
      if (!marks.length) { X.toast('Nothing was traced: try another preset or setting'); return; }
      stopRunning();
      busy = null; draft = null;
      X.snapshot();
      const at = it.shapes.indexOf(s);
      const gid = 'g' + Date.now().toString(36) + 'tr' + Math.random().toString(36).slice(2, 5);
      marks.forEach(function (m) { if (marks.length > 1) m.grp = gid; });
      it.shapes.splice.apply(it.shapes, [at, 1].concat(marks));
      const idx = marks.map(function (m, k) { return at + k; });
      X.setGroup(it, idx);
      X.drawShapes(it);
      if (X.drawThumb) X.drawThumb(it);
      X.updateMeta();
      X.syncMarkPop();
      X.toast(marks.length === 1 ? 'Expanded: one path' : 'Expanded: ' + marks.length + ' paths, grouped');
    }
    function release() {
      const s = sel();
      if (!s || !s.trace) return;
      stopRunning();
      busy = null; draft = null;
      X.snapshot();
      delete s.trace;
      status('');
      redraw(s);
      sync();
    }
    $('itrExpand').addEventListener('click', expand);
    $('itrRelease').addEventListener('click', release);
    $('itrTrace').addEventListener('click', function () {
      const s = sel();
      if (!s || !s.trace) return;
      apply(s, current(s));
    });
    $('itrPreview').addEventListener('change', function () {
      const s = sel();
      if (!s || !s.trace) return;
      const on = this.checked;
      /* turned back on: what waited is traced now */
      const waiting = draft && draft.s === s ? draft.p : null;
      draft = null;
      X.snapshot();
      s.trace = Object.assign({}, s.trace, waiting ? { p: waiting } : {});
      if (on) delete s.trace.noPreview; else s.trace.noPreview = true;
      if (on && waiting) run(s);
      sync();
    });

    /* ---------------- the controls ---------------- */

    $('itrPreset').addEventListener('change', function () {
      const q = CORE.preset(this.value);
      if (q) setParam(q);
    });
    $('itrView').addEventListener('change', function () {
      const s = sel();
      if (!s || !s.trace) return;
      X.snapshot();
      s.trace = Object.assign({}, s.trace, { view: this.value });
      redraw(s);
    });
    $('itrMode').addEventListener('change', function () {
      const m = this.value, ch = { mode: m };
      /* Grayscale's Grays share the Colors setting: a sensible start each way */
      const cur = sel() ? current(sel()) : null;
      if (cur && cur.mode !== m) ch.colors = m === 'gray' ? 12 : m === 'color' ? 6 : cur.colors;
      setParam(ch);
    });
    $('itrPalette').addEventListener('change', function () { setParam({ palette: this.value }); });
    ['abutting', 'overlapping'].forEach(function (m) {
      $(m === 'abutting' ? 'itrAbut' : 'itrOver').addEventListener('click', function () { setParam({ method: m }); });
    });
    $('itrFills').addEventListener('change', function () {
      /* one of them always: Illustrator's Create */
      setParam(this.checked ? { fills: true } : { fills: false, strokes: true });
    });
    $('itrStrokes').addEventListener('change', function () {
      setParam(this.checked ? { strokes: true } : { strokes: false, fills: true });
    });
    $('itrIgnoreWhite').addEventListener('change', function () { setParam({ ignoreWhite: this.checked }); });

    /* a slider: its number follows while it moves; the trace runs when it
       is let go (or the number is typed), as Illustrator's does */
    const SLIDERS = { colors: 'colors', grays: 'colors', threshold: 'threshold', paths: 'paths', corners: 'corners', noise: 'noise', stroke: 'stroke' };
    Object.keys(SLIDERS).forEach(function (k) {
      const r = $('itr_' + k), n = $('itrn_' + k);
      const commit = function (v) {
        v = Math.round(+v);
        if (isNaN(v)) { sync(); return; }
        v = Math.max(+r.min, Math.min(+r.max, v));
        const ch = {};
        ch[SLIDERS[k]] = v;
        setParam(ch);
      };
      r.addEventListener('input', function () { n.value = r.value; });
      r.addEventListener('change', function () { commit(r.value); });
      n.addEventListener('change', function () { commit(n.value); });
      n.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') commit(n.value); });
    });
    /* the panel's keys are its own, not the page's shortcuts */
    sec.addEventListener('keydown', function (e) { if (e.target.matches('select,input')) e.stopPropagation(); });

    function setVal(k, v) {
      const r = $('itr_' + k), n = $('itrn_' + k);
      if (document.activeElement !== n) n.value = v;
      r.value = v;
    }
    function sync() {
      const s = sel();
      sec.hidden = !s;
      if (s !== target) { draft = draft && draft.s === s ? draft : null; target = s; }
      if (!s) return;
      const t = s.trace;
      $('itrStart').hidden = !!t;
      $('itrPanel').hidden = !t;
      if (!t) return;
      const p = current(s);
      $('itrPreset').value = CORE.presets.some(function (q) { return q[0] === p.preset; }) ? p.preset : 'custom';
      $('itrView').value = t.view || 'result';
      $('itrMode').value = p.mode;
      $('itrPalRow').hidden = p.mode !== 'color';
      $('itrPalette').value = p.palette;
      $('itrRow_colors').hidden = p.mode !== 'color' || p.palette === 'full';
      $('itrRow_grays').hidden = p.mode !== 'gray';
      $('itrRow_threshold').hidden = p.mode !== 'bw';
      setVal('colors', Math.min(30, p.colors)); setVal('grays', p.colors); setVal('threshold', p.threshold);
      setVal('paths', p.paths); setVal('corners', p.corners); setVal('noise', p.noise); setVal('stroke', p.stroke);
      $('itrRow_stroke').hidden = !p.strokes;
      $('itrAbut').classList.toggle('on', p.method !== 'overlapping');
      $('itrOver').classList.toggle('on', p.method === 'overlapping');
      $('itrAbut').setAttribute('aria-pressed', p.method !== 'overlapping' ? 'true' : 'false');
      $('itrOver').setAttribute('aria-pressed', p.method === 'overlapping' ? 'true' : 'false');
      $('itrFills').checked = !!p.fills;
      $('itrStrokes').checked = !!p.strokes;
      $('itrIgnoreWhite').checked = !!p.ignoreWhite;
      $('itrPreview').checked = !t.noPreview;
      $('itrTrace').disabled = !(t.noPreview && draft && draft.s === s);
      $('itrTrace').hidden = !t.noPreview;
      const st = t.v && t.v.stats;
      $('itrPaths').textContent = st ? String(st.paths) : '–';
      $('itrColors').textContent = st ? String(st.colors) : '–';
      $('itrAnchors').textContent = st ? String(st.anchors) : '–';
      $('itrExpand').disabled = !t.v || !t.v.items || !t.v.items.length;
      if (!busy || busy.s !== s) status('');
    }
    X.syncTrace = sync;
    X.on('markpop', function () { sync(); });
    if (window.MutationObserver) {
      new MutationObserver(function () { sync(); }).observe(pop, { attributes: true, attributeFilter: ['hidden'] });
    }
    /* after an undo or redo, the trace restored is the one shown */
    document.addEventListener('pointerup', function () { setTimeout(sync, 0); });
    document.addEventListener('keyup', function () { setTimeout(sync, 0); });

    /* ---------------- the button on the tool bar beside the page ----------------
       Image Trace, as Illustrator's Object > Image Trace > Make: the picture
       selected is traced with the preset picked (Default to start), and the
       Image Trace panel opens in Properties to change it. Already traced, the
       panel opens. With no picture selected, it says what to do. */
    function fromBar() {
      const s = sel();
      if (!s) {
        X.toast(S.sel && S.sel.it && X.selList().length > 1 ? 'Select one picture to trace' : 'Select a picture (PNG, JPEG or BMP) to trace, then Image Trace', true);
        return;
      }
      if (!s.trace) $('itrGo').click();
      const tab = $('tabProps');
      if (tab) tab.click();
      sync();
      setTimeout(function () { if (!sec.hidden) sec.scrollIntoView({ block: 'nearest' }); }, 50);
    }
    const BAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="14" height="11" rx="1.5"/>' +
      '<circle cx="7.5" cy="7" r="1.3"/><path d="M4 13l4-4 3 3 2-2 3 3"/>' +
      '<path d="M8.5 20.5C10 16 16 14.5 20.5 16.5"/><rect x="7.2" y="19.2" width="2.6" height="2.6"/><rect x="19.2" y="15.2" width="2.6" height="2.6"/></svg>';
    function addToBar() {
      const rail = $('quickRail');
      if (!rail || $('qtTrace')) return;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn'; b.id = 'qtTrace';
      b.title = 'Image Trace: trace the picture selected into vector paths';
      b.setAttribute('aria-label', 'Image Trace');
      b.dataset.label = 'Image Trace';
      b.innerHTML = BAR_ICON;
      b.addEventListener('click', fromBar);
      /* after Shape Builder, and kept there when the bar is laid out again
         (js/toolgroups.js) */
      const after = $('qtShapeBuilder');
      if (after && after.parentNode === rail) after.insertAdjacentElement('afterend', b);
      else rail.insertBefore(b, $('qLast') && $('qLast').parentNode === rail ? $('qLast') : null);
      const reg = X.toolGroups && X.toolGroups.registry;
      if (reg) {
        const k = reg.findIndex(function (e) { return e.rail === 'qtShapeBuilder'; });
        reg.splice(k >= 0 ? k + 1 : reg.length, 0, { rail: 'qtTrace' });
      }
      /* on the Photo tab's bar too (js/pxsel.js lights what each bar holds) */
      b.classList.add('ph-on');
      if (X.toolbar && X.toolbar.snapIcons) X.toolbar.snapIcons();
    }
    /* the bar is made by modules that load after this one */
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addToBar);
    else setTimeout(addToBar, 0);

    X.imageTrace = { trace: traceImage, expand: expand, release: release, run: run, sync: sync, fromBar: fromBar };
    sync();
  });
})();
