(function () {
  'use strict';
  const $ = function (id) { return document.getElementById(id); };
  const SVGNS = 'http://www.w3.org/2000/svg';

  if (!window.pdfjsLib || !window.PDFLib || !window.ADDPDFEngine) {
    $('errMsg').hidden = false;
    $('errMsg').textContent = 'The PDF libraries did not load. Check the connection and reload this page.';
    return;
  }
  /* The engine (packages/engine) now owns mark geometry, styling and saving.
     The functions below keep their names so every module calling them through
     ADDPDF is unchanged; they hand the work to the engine. */
  const E = window.ADDPDFEngine;
  /* Vendored locally: the worker used to come from a CDN, which quietly broke
     the "nothing leaves this device" promise and the offline story. */
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'js/vendor/pdf.worker.min.js';
  /* One pdf.js worker for every document. Without a port pdf.js starts a new
     worker thread per document, and the app opens documents for merges,
     blank pages and each redacted page, none of which ever went away. */
  try { pdfjsLib.GlobalWorkerOptions.workerPort = new Worker('js/vendor/pdf.worker.min.js'); }
  catch (e) { /* no workers here: pdf.js falls back to its own */ }

  /* Pages are drawn in a worker of their own (js/render-worker.js) and come
     back as finished bitmaps, so a page that takes seconds to draw never
     freezes the app. The worker opens its own copy of each document the first
     time one of its pages is drawn. Where it cannot run (no OffscreenCanvas,
     a page it fails on), pages are drawn here as before.

     A file being opened is sent to it as soon as it is read (open()), so it
     parses alongside the main thread's copy and page 1 does not wait for it.

     render() returns what pdf.js's page.render() does, { promise, cancel },
     so every caller that waits on or cancels a page's drawing is unchanged.
     The promise gives an ImageBitmap; it rejects with a
     RenderingCancelledException when cancelled and a RenderWorkerError when
     the worker could not draw the page. */
  const RW = (function () {
    let worker = null, rid = 0, nextKey = 0;
    const waiting = new Map();      /* rid -> { res, rej, key } */
    const keys = new WeakMap();     /* a source's bytes -> its document's key in the worker */
    const failed = new Set();       /* keys the worker could not open */
    const api = { state: 'off', ready: Promise.resolve(false) };
    function err(name, message) { const e = new Error(message); e.name = name; return e; }
    function stop(why) {
      /* pages are drawn here from now on: worth knowing in a report */
      if (why && window.ADDPDF_HEALTH) window.ADDPDF_HEALTH.log('render worker', why);
      api.state = 'off';
      if (worker) { try { worker.terminate(); } catch (e) {} worker = null; }
      waiting.forEach(function (w) { w.rej(err('RenderWorkerError', 'render worker stopped')); });
      waiting.clear();
    }
    /* Started at once on the website. In the Windows app PDFium draws the
       pages, and the worker (pdf.js twice over, and a copy of each file) is
       started only when a page needs it: see RW.render below. */
    let started = false;
    api.start = function () {
      if (started) return api.ready;
      started = true;
      startWorker();
      return api.ready;
    };
    function startWorker() {
    try {
      if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
        /* ?rwfake=1 (tests): pdf.js's worker code in the render worker's own thread */
        /* the address may already carry ?v= (the website's, see scripts/stamp.mjs) */
        const rw = 'js/render-worker.js';
        worker = new Worker(rw + (/[?&]rwfake=1\b/.test(location.search) ? (rw.indexOf('?') < 0 ? '?' : '&') + 'fake=1' : ''));
        api.state = 'wait';
        api.ready = new Promise(function (res) {
          /* A worker that has not answered in 20 s is not coming. Pages are
             drawn here meanwhile, so waiting costs nothing; 4 s was too short
             for a slow phone loading pdf.js into the worker while the app
             starts (the Android emulator took longer). */
          const timer = setTimeout(function () { stop('did not answer'); res(false); }, 20000);
          worker.onmessage = function (e) {
            const m = e.data;
            if (m.op === 'hello') {
              clearTimeout(timer);
              api.mode = m.mode || 'nested';
              if (m.ok) api.state = 'on'; else stop('could not start: ' + (m.why || 'unknown'));
              res(api.state === 'on');
              return;
            }
            const w = waiting.get(m.rid);
            if (!w) { if (m.bitmap) m.bitmap.close(); return; }
            waiting.delete(m.rid);
            if (m.bitmap) { if (w.task) w.task.engine = m.engine; w.res(m.bitmap); }
            else if (m.cancelled) w.rej(err('RenderingCancelledException', 'cancelled'));
            else {
              if (/^open failed/.test(m.error || '')) failed.add(w.key);
              if (window.ADDPDF_HEALTH) window.ADDPDF_HEALTH.log('render worker', m.error || 'render failed');
              w.rej(err('RenderWorkerError', m.error || 'render failed'));
            }
          };
          worker.onerror = function (e) { e.preventDefault(); clearTimeout(timer); stop('failed: ' + (e.message || 'error')); res(false); };
          worker.postMessage({ op: 'hello' });
        });
      }
    } catch (e) { stop('could not be made: ' + e.message); }
    }
    api.lazy = false;
    api.start();

    /* opens (or, with a password now known, reopens) these bytes in the
       worker; given the file they were read from, the worker reads that
       itself rather than this thread copying them across */
    api.open = function (bytes, password, file) {
      if (api.state !== 'on' || !bytes) return;
      let key = keys.get(bytes);
      if (key == null) { key = ++nextKey; keys.set(bytes, key); }
      failed.delete(key);
      if (file) {
        worker.postMessage({ op: 'open', key: key, file: file, password: password || null });
        return;
      }
      const copy = bytes.slice(0);
      worker.postMessage({ op: 'open', key: key, bytes: copy, password: password || null }, [copy.buffer]);
    };
    function keyFor(src) {
      if (keys.get(src.bytes) == null) api.open(src.bytes, src.password);
      return keys.get(src.bytes);
    }
    /* can the worker draw this page? Not while it is still starting: a file
       opened the moment the app loads is drawn here rather than kept waiting */
    api.usable = function (it) {
      if (api.state !== 'on' || !it.src.bytes || it.src.lazy || !it.src.doc) return false;
      const key = keys.get(it.src.bytes);
      return key == null || !failed.has(key);
    };
    /* the page at viewport v into a w x h bitmap, v shifted/scaled by
       transform; drop frees what the worker holds for the page once drawn;
       intent is pdf.js's ('print' for file bytes rather than screen pixels);
       fast: a part of a page, which the worker may draw with PDFium (the
       task's engine says which drew it) */
    api.render = function (it, v, w, h, transform, drop, intent, fast) {
      const key = keyFor(it.src), id = ++rid;
      const promise = new Promise(function (res, rej) {
        waiting.set(id, { res: res, rej: rej, key: key });
      });
      worker.postMessage({
        op: 'render', rid: id, key: key, num: it.num,
        scale: v.scale, rotation: v.rotation, w: w, h: h, transform: transform || null, drop: !!drop,
        intent: intent || null, fast: !!fast
      });
      const task = {
        engine: null,
        promise: promise,
        cancel: function () {
          const wt = waiting.get(id);
          if (!wt) return;
          waiting.delete(id);
          if (worker) worker.postMessage({ op: 'cancel', rid: id });
          wt.rej(err('RenderingCancelledException', 'cancelled'));
        }
      };
      waiting.get(id).task = task;
      return task;
    };
    /* what the worker holds for one page, or for a whole document */
    api.release = function (it) {
      const key = it.src.bytes ? keys.get(it.src.bytes) : null;
      if (key != null && worker) worker.postMessage({ op: 'release', key: key, num: it.num });
    };
    api.close = function (bytes) {
      const key = bytes ? keys.get(bytes) : null;
      if (key == null) return;
      keys.delete(bytes);
      failed.delete(key);
      if (worker) worker.postMessage({ op: 'close', key: key });
    };
    return api;
  })();

  /* ---- in the Windows app: a big file read from disk as it is needed ----
     A file over 150 MB handed over by Explorer is not read whole (js/desktop.js
     sends what stands in for it, adddotsRange): the desktop side keeps it open
     and pdf.js asks for the parts it needs (read_range), so page 1 shows
     without the file being read, and the page holds no copy of it (src.lazy,
     src.bytes null). Its whole bytes are read only for what needs them
     (saving, a project, Edit Object: withBytes) and let go of after. The file
     as opened is what is read, so saving over it changes nothing here. */
  const RANGED = (function () {
    let T = null;
    try { T = window.ADDDOTS_HOST || (window.parent !== window ? window.parent.ADDDOTS_HOST : null); } catch (e) { T = null; }
    const mine = new Set(), CHUNK = 32 * 1048576;
    function read(id, offset, len) {
      /* in a tab the answer is its window's ArrayBuffer, which pdf.js does
         not take for one (instanceof): copied into this page's then */
      return T.core.invoke('read_range', { id: id, offset: offset, len: len })
        .then(function (b) { return b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b).slice(); });
    }
    const api = {
      is: function (f) { return !!f && f.adddotsRange != null && !!T; },
      /* the same file again, for a tab moved to a window of its own */
      reopen: function (path, name) {
        return T.core.invoke('open_plan', { path: path, keep: true }).then(function (p) {
          return { name: name, size: p.size, type: 'application/pdf', adddotsPath: path, adddotsRange: p.id };
        });
      },
      /* what pdf.js opens it with */
      params: function (f) {
        const id = f.adddotsRange;
        mine.add(id);
        const tr = new pdfjsLib.PDFDataRangeTransport(f.size, null);
        tr.requestDataRange = function (begin, end) {
          read(id, begin, end - begin).then(function (b) { tr.onDataRange(begin, b); },
            function (e) { console.error('[ranged] could not read', e); });
        };
        return { range: tr, disableAutoFetch: true, disableStream: true };
      },
      /* its last n bytes (where an editable PDF says it is one, core openFile) */
      tail: function (id, size, n) {
        const k = Math.min(size, n);
        return read(id, size - k, k);
      },
      /* all of it, a part at a time (one message of 500 MB is a copy too many) */
      all: async function (id, size) {
        const out = new Uint8Array(size);
        for (let o = 0; o < size; o += CHUNK) out.set(await read(id, o, Math.min(CHUNK, size - o)), o);
        return out;
      },
      close: function (id) {
        mine.delete(id);
        if (T) T.core.invoke('range_close', { id: id }).catch(function () {});
      }
    };
    /* the page going away (a tab closed or moved): the files it kept open */
    window.addEventListener('pagehide', function () { mine.forEach(api.close); });
    return api;
  })();
  /* what a source's drawings are known by (its native document, its
     timings): its bytes, or for a file read as needed what stands for it */
  function srcKey(src) { return src.lazy || src.bytes; }
  /* fn run with the whole bytes of these sources at hand: read for a file
     read as needed, and let go of after (unless still in use) */
  async function withBytes(srcs, fn) {
    const lazy = [];
    (srcs || []).forEach(function (s) { if (s && s.lazy && lazy.indexOf(s) < 0) lazy.push(s); });
    lazy.forEach(function (s) { s.lazy.users = (s.lazy.users || 0) + 1; });
    try {
      for (const s of lazy) {
        if (s.bytes) continue;
        if (!s.lazy.reading) {
          s.lazy.reading = RANGED.all(s.lazy.id, s.lazy.size)
            .then(function (b) { if (s.lazy.users) s.bytes = b; return b; })
            .finally(function () { s.lazy.reading = null; });
        }
        const b = await s.lazy.reading;
        if (!s.bytes) s.bytes = b;
      }
      return await fn();
    } finally {
      lazy.forEach(function (s) { if (--s.lazy.users === 0) s.bytes = null; });
    }
  }

  /* What the performance panel reads (js/perf.js): the last file opened
     (read, parsed, first page drawn, ms from the start), and drawings by
     engine: [count, ms, megapixels]. */
  const PERF = { open: null, drawn: {} };

  const stage = $('stage'), rail = $('rail');
  /* what one page canvas is allowed to cost: a side a mobile GPU will still
     take, and an area that stays cheap to paint every frame */
  /* Phone GPUs commonly refuse a canvas past 4096 on a side, and a big one costs
     a fortune to paint every frame. Desktops take more, so they get a sharper
     picture when zoomed right in. */
  const COARSE = window.matchMedia && window.matchMedia('(pointer:coarse)').matches;
  const MAX_CANVAS_SIDE = COARSE ? 4096 : 8192;
  const MAX_CANVAS_PX = COARSE ? 5.5e6 : 22e6;
  /* Low-memory mode. A device that says it has 4 GB or less, or a touch
     device that does not say (iPhones and iPads, whose tabs are the first a
     system closes), keeps fewer pages drawn and smaller bitmaps. ?lowmem=1
     turns it on anywhere. And on any device, when the page's memory runs
     near what the browser allows it, pages off screen give their pictures
     back at once and the smaller caps hold until it eases. */
  const MEM = {
    low: /[?&]lowmem=1\b/.test(location.search) ||
      (navigator.deviceMemory ? navigator.deviceMemory <= 4 : COARSE),
    pressed: false,
    relieved: 0,
    tight: function () { return MEM.low || MEM.pressed; }
  };
  /* Screen pixels per CSS pixel the pages are drawn at. Up to 3 on a
     desktop, so a Windows screen at 250% or 300% shows the words as sharp
     as the screen can (the caps above still bound each bitmap); 2 on a
     phone or a low-memory device. A window moved to a screen of another
     density, or a change of Windows' scaling, draws the pages again at the
     new one (watchDpr). */
  function dprNow() { return Math.min(window.devicePixelRatio || 1, COARSE || MEM.low ? 2 : 3); }
  let DPR = dprNow();
  function capSide() { return MEM.tight() ? Math.min(MAX_CANVAS_SIDE, 4096) : MAX_CANVAS_SIDE; }
  function capPx() { return MEM.tight() ? Math.min(MAX_CANVAS_PX, 4e6) : MAX_CANVAS_PX; }
  const THEMES = ['paper', 'sepia', 'dark'];
  const THEME_LABEL = { paper: 'Paper', sepia: 'Sepia', dark: 'Night' };
  /* the quick row: ten you reach for most. The full palette (theme colours
     with their shades, standard colours, recent and custom) opens from it. */
  const COLORS = ['#000000', '#FFFFFF', '#E2483D', '#F28C28', '#F2C14E',
                  '#22A06B', '#1BA1A1', '#3B82F6', '#1E3A8A', '#8B5CF6'];
  const STD_COLORS = ['#C00000', '#FF0000', '#FFC000', '#FFFF00', '#92D050',
                      '#00B050', '#00B0F0', '#0070C0', '#002060', '#7030A0'];
  const WIDTHS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6];
  /* mark styling: dash patterns are multiples of the stroke width, so a thick
     dashed line keeps the same rhythm as a thin one */
  const CAP_CSS = ['butt', 'round', 'square'];
  const JOIN_CSS = ['miter', 'round', 'bevel'];
  const STYLE_NAME = ['Solid', 'Dashed', 'Dotted'];
  function shOp(s) { return E.shOp(s); }
  function shCap(s) { return E.shCap(s); }
  function shJoin(s) { return E.shJoin(s); }
  function dashOf(s, sw) { return E.dashOf(s, sw); }

  const S = {
    sources: [], items: [],
    scale: 1, fit: 'width', theme: 'paper', current: 1,
    /* two pages side by side (View → Two pages), kept for next time */
    spread: (function () { try { return localStorage.getItem('adpdf.spread') === '1'; } catch (e) { return false; } })(),
    /* in two-page view, page 1 alone as a book's cover, then 2-3, 4-5… */
    cover: (function () { try { return localStorage.getItem('adpdf.cover') === '1'; } catch (e) { return false; } })(),
    /* the marks on the thumbnails too (the bar under them turns it off) */
    thumbMarks: (function () { try { return localStorage.getItem('adpdf.thumbMarks') !== '0'; } catch (e) { return true; } })(),
    baseName: 'document', metaBase: '', baseCount: 0,
    undo: [], redo: [], hits: [], hitIndex: -1, query: '',
    textCache: new Map(), jumping: false,
    locs: {},            // photo-pin locations by id: {id, n, ref, desc, boq, note, photos}
    tool: 'select', color: '#E2483D', width: 0.5,   /* 0.5pt: a fine drawing line, not a marker stroke */
    font: 'helv', bold: false, ital: false, underline: false, strike: false, size: 11,
    align: 'left', bg: null, bgOp: 1,
    sel: null,           // {it, i} selected mark
    editing: null,       // {it, item, i} open text editor
    /* the pasteboard round every page, as Illustrator's: on while the
       document is being drawn on (board), and what Save does next (see
       saving): the kind of file this is, and where Save writes it again */
    board: false,
    fileKind: 'pdf',     // 'pdf' | 'project' (an editable PDF, opened or saved)
    target: null         // {kind: 'pdf' | 'project', name, handle?, path?}
  };

  /* ---------------- helpers ---------------- */
  let toastTimer;
  let exBusy = false;          /* a split is running — keep its popover open */
  /* Nothing pops up over the working screen while you work: no hints, no
     "3 marks removed", no "Page cropped". What still shows is what you
     cannot see for yourself: that something failed, and that a file left
     the app (saved, exported, sent to a printer). force: always shown,
     for a caught error whose own wording is not known here. */
  const TOAST_KEEP = new RegExp(
    "could not|couldn['’]t|can['’]t|cannot|failed|error|unavailable|denied|" +
    'too large|not found|no room|no longer|has no |protected|not supported|unsupported|' +
    '^(saved|exported|extracted|sent) ', 'i');
  function toast(html, force) {
    const t = $('toast');
    if (!force && !TOAST_KEEP.test(String(html).replace(/<[^>]*>/g, ''))) return;
    t.innerHTML = html; t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2400);
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  /** The app's own modal dialog, laid out as Windows 11 lays out one: a
      title with a close button, the content, and a footer band with the
      main action and Cancel at the right. In place of window.prompt, which
      the Windows app (Electron) does not have at all.
      o: { title, body (HTML), ok, cancel, width,
           open(box) — wire up the content once it is on screen,
           value(box) — what OK answers; return { error } to stay open and say why }
      Resolves to that value, or null when cancelled. Enter is OK, Esc is Cancel. */
  function dialog(o) {
    return new Promise(function (resolve) {
      const was = document.activeElement;
      const wrap = document.createElement('div');
      wrap.className = 'wdwrap';
      wrap.innerHTML =
        '<form class="wdbox" role="dialog" aria-modal="true" novalidate>' +
          '<div class="wdhead"><h2 class="wdtitle"></h2>' +
          '<button type="button" class="wdx" aria-label="Close">' +
          '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
          '<div class="wdbody">' + (o.body || '') + '<p class="wderr" role="alert" hidden></p></div>' +
          '<div class="wdfoot"><button type="submit" class="wdbtn wdok"></button>' +
          '<button type="button" class="wdbtn wdno"></button></div>' +
        '</form>';
      const box = wrap.firstChild;
      box.querySelector('.wdtitle').textContent = o.title || '';
      box.querySelector('.wdok').textContent = o.ok || 'OK';
      box.querySelector('.wdno').textContent = o.cancel || 'Cancel';
      box.setAttribute('aria-label', o.title || '');
      if (o.width) box.style.width = 'min(' + o.width + 'px, 100%)';
      const err = box.querySelector('.wderr');
      document.body.appendChild(wrap);
      function done(v) {
        wrap.remove();
        if (was && was.focus) try { was.focus(); } catch (e) { /* gone */ }
        resolve(v);
      }
      box.addEventListener('submit', function (e) {
        e.preventDefault();
        const v = o.value ? o.value(box) : true;
        if (v && v.error) {
          err.textContent = v.error; err.hidden = false;
          const bad = v.field && box.querySelector(v.field);
          if (bad) { bad.classList.add('bad'); bad.focus(); if (bad.select) bad.select(); }
          return;
        }
        done(v);
      });
      box.addEventListener('input', function (e) {
        err.hidden = true;
        if (e.target.classList) e.target.classList.remove('bad');
      });
      box.querySelector('.wdno').addEventListener('click', function () { done(null); });
      box.querySelector('.wdx').addEventListener('click', function () { done(null); });
      /* the app's own shortcuts stay out of the way while the dialog is up */
      wrap.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); done(null); }
      });
      if (o.open) o.open(box);
      const first = box.querySelector('input, select, textarea') || box.querySelector('.wdok');
      first.focus();
      if (first.select) first.select();
    });
  }

  /** Ask for a line of text in the app's own dialog. Resolves to the text
      typed, or null when cancelled. `msg` is plain text; a blank line in it
      starts a new paragraph. */
  function ask(msg, value, opts) {
    opts = opts || {};
    return dialog({
      title: opts.title || 'Add Dots PDF',
      ok: opts.ok,
      body: '<p class="wdmsg">' + esc(msg || '') + '</p>' +
        '<input class="wdin" type="text" spellcheck="false" autocomplete="off" value="' +
        esc(value == null ? '' : String(value)) + '">',
      value: function (box) { return box.querySelector('.wdin').value; },
    });
  }
  function bytesLabel(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function icon(p) { return '<svg viewBox="0 0 24 24">' + p + '</svg>'; }
  const ICON = {
    rotL: '<polyline points="3 4 3 10 9 10"/><path d="M3.5 14a8.5 8.5 0 1 0 2.1-7.4L3 9"/>',
    rotR: '<polyline points="21 4 21 10 15 10"/><path d="M20.5 14a8.5 8.5 0 1 1-2.1-7.4L21 9"/>',
    del: '<polyline points="4 7 20 7"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    crop: '<path d="M7 2v15h15"/><path d="M2 7h15v15"/>',
    up: '<polyline points="6 14 12 8 18 14"/>',
    down: '<polyline points="6 10 12 16 18 10"/>'
  };
  /* ---------------- extension bridge ----------------
     Feature modules (annotate, organize, forms, document ops) load after this
     file and plug in through EXT rather than growing core.js without end.
     Marks they invent are ordinary entries in it.shapes, so undo, save, the
     JPG export and the thumbnails all keep working with no extra wiring. */
  const EXT = window.ADDPDF || (window.ADDPDF = {
    shapeRenderers: {}, handleKind: {}, keepRatio: {}, afterDraw: [],
    markPop: {},                 /* mark type -> {el, sync}: extra controls on the properties popover */
    /* before a save: promises to wait for (forms reading the file's values) */
    beforeSave: [],
    /* what a save needs from each module, as plain data (see E.saveHooks):
       name -> function returning it */
    saveState: {},
    tools: {}, hints: {}, toolBtn: {}, listeners: {}, fired: {},
    /* 'ready' is sticky: core finishes booting before the feature modules are
       even parsed, so a listener that arrives late still has to run. */
    on: function (ev, fn) {
      (this.listeners[ev] || (this.listeners[ev] = [])).push(fn);
      if (ev === 'ready' && this.fired.ready) {
        try { fn(); } catch (e) { console.error('[ADDPDF ready]', e); }
      }
    },
    emit: function (ev, arg) {
      if (ev === 'ready') this.fired.ready = true;
      (this.listeners[ev] || []).forEach(function (fn) {
        try { fn(arg); } catch (e) { console.error('[ADDPDF ' + ev + ']', e); }
      });
    }
  });

  const FONTS = {
    helv:   [PDFLib.StandardFonts.Helvetica, PDFLib.StandardFonts.HelveticaBold,
             PDFLib.StandardFonts.HelveticaOblique, PDFLib.StandardFonts.HelveticaBoldOblique],
    times:  [PDFLib.StandardFonts.TimesRoman, PDFLib.StandardFonts.TimesRomanBold,
             PDFLib.StandardFonts.TimesRomanItalic, PDFLib.StandardFonts.TimesRomanBoldItalic],
    cour:   [PDFLib.StandardFonts.Courier, PDFLib.StandardFonts.CourierBold,
             PDFLib.StandardFonts.CourierOblique, PDFLib.StandardFonts.CourierBoldOblique]
  };
  const CSS_FONT = {
    helv: 'Helvetica, Arial, sans-serif',
    times: '"Times New Roman", Times, serif',
    cour: '"Courier New", Courier, monospace'
  };
  /* and the Google Fonts (js/fonts.js), as 'g:<id>'; every font gives way to
     the script fonts (Malayalam, Devanagari, CJK…) for what it cannot draw,
     the same ones the saved PDF embeds */
  const GF = window.ADDDOTS_FONTS || null;
  if (GF) {
    CSS_FONT.helv = GF.stack('Helvetica, Arial', 'sans-serif');
    CSS_FONT.times = GF.stack('"Times New Roman", Times', 'serif');
    CSS_FONT.cour = GF.stack('"Courier New", Courier', 'monospace');
    GF.list.forEach(function (f) { CSS_FONT['g:' + f.id] = GF.css('g:' + f.id); });
  }
  ['txFont', 'mpFont'].forEach(function (id) { if (GF && $(id)) $(id).innerHTML = GF.options(); });
  function fontIdx(b, i) { return E.fontIdx(b, i); }

  /* standard-font text widths; null for the moment it takes to embed the fonts */
  let measure = null;
  E.createTextMeasurer().then(function (m) { measure = m; }, function () { measure = null; });

  /* A Google Font is measured as the page draws it, once its file is in;
     until then by count (null), and every page is redrawn when it arrives */
  const fontCtx = document.createElement('canvas').getContext('2d');
  const fontWait = {};
  function fileFontSpec(item) {
    return (item.i ? 'italic ' : '') + (item.b ? 'bold ' : '') + '100px ' + CSS_FONT[item.f];
  }
  function fileFontWidth(item, line) {
    const spec = fileFontSpec(item);
    if (!document.fonts || !document.fonts.check(spec, line)) {
      if (document.fonts && !fontWait[spec]) {
        fontWait[spec] = document.fonts.load(spec, line).then(function () {
          S.items.forEach(function (x) { if (x.anno) drawShapes(x); });
        }, function () {});
      }
      return null;
    }
    fontCtx.font = spec;
    return fontCtx.measureText(line).width * item.size / 100;
  }
  function textWidth(item, line) {
    /* text lifted by Edit Object, in the page's own font: its widths */
    const pfm = E.pageFontMeasure && item.pf ? E.pageFontMeasure(item) : null;
    if (pfm) return pfm(item, line);
    if (GF && GF.is(item.f)) return fileFontWidth(item, line);
    const w = measure ? measure(item, line) : null;
    /* a standard font with characters only a fallback draws (Malayalam…):
       as the page draws it, fallbacks and all */
    if (w == null && measure && GF && E.needsUnicode(line)) return fileFontWidth(item, line);
    return w;
  }
  /* a Google Font's file for a save, with fontkit to embed it (see loadUnicodeFont) */
  const fileFonts = {};
  function loadFileFont(f, style) {
    const path = GF && GF.file(f, style);
    if (!path) return Promise.resolve(null);
    if (!fileFonts[path]) {
      fileFonts[path] = Promise.all([loadUnicodeFont().then(function (u) { return u.fontkit; }),
        fetch(path).then(function (r) {
          if (!r.ok) throw new Error('font: HTTP ' + r.status);
          return r.arrayBuffer();
        })]).then(function (got) { return { fontkit: got[0], bytes: new Uint8Array(got[1]) }; });
      fileFonts[path].catch(function () { delete fileFonts[path]; });
    }
    return fileFonts[path];
  }
  const WINANSI_OK = /^[\u0000-\u00FF\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178\n]*$/;

  function hexRgb(h) { return E.hexRgb(h); }
  function arrowHead(ax, ay, bx, by, w) { return E.arrowHead(ax, ay, bx, by, w); }

  /* ---------------- opening ---------------- */
  let srcId = 0;
  function showError(m) {
    if (!homeShown()) showHome();
    $('errMsg').hidden = false; $('errMsg').textContent = m;
  }
  function isPdf(f) { return f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')); }
  async function readBytes(f) {
    /* a big file handed over by Explorer, wanted whole here (added to a document) */
    if (RANGED.is(f)) {
      try { return await RANGED.all(f.adddotsRange, f.size); } finally { RANGED.close(f.adddotsRange); }
    }
    return new Uint8Array(await f.arrayBuffer());
  }

  let lastPassword = null;
  /* bytes, or for a file read as needed what pdf.js opens it with (RANGED) */
  async function loadWithPassword(bytes) {
    lastPassword = null;
    const task = pdfjsLib.getDocument(bytes instanceof Uint8Array ? { data: bytes.slice(0) } : bytes);
    task.onPassword = function (cb, reason) {
      $('pwRow').classList.add('show');
      if (reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD) showError('That password did not work. Try again.');
      /* the one that works is kept: the render worker opens the file too */
      const go = function () { if ($('pwIn').value) cb(lastPassword = $('pwIn').value); };
      $('pwBtn').onclick = go;
      $('pwIn').onkeydown = function (e) { if (e.key === 'Enter') go(); };
      $('pwIn').focus();
    };
    return task.promise;
  }

  async function openFile(file) {
    if (!isPdf(file)) { showError('That is not a PDF. Choose a file ending in .pdf.'); return false; }
    $('errMsg').hidden = true;
    /* timed for the performance panel (js/perf.js) */
    const t0 = performance.now();
    PERF.open = { name: file.name, size: file.size, read: null, parsed: null, first: null, t0: t0 };
    let bytes = null, doc;
    /* a big file from Explorer: read as needed, not whole (RANGED) */
    const ranged = RANGED.is(file);
    if (!ranged) {
      try { bytes = await readBytes(file); }
      catch (e) { showError('The file could not be read from disk. Try again.'); return false; }
    }
    PERF.open.read = performance.now() - t0;
    /* an editable PDF of this app's (engine project.ts): the document it
       carries, every object ready to edit, not its painted pages. A big file
       read as needed says so near its end (the project's own stream comes
       after the sources it carries): only then is it read whole. */
    let projBytes = !ranged && E.hasProjectMarker(bytes) ? bytes : null;
    if (ranged) {
      const tail = await RANGED.tail(file.adddotsRange, file.size, 16 * 1048576).catch(function () { return null; });
      if (tail && E.hasProjectMarker(tail)) {
        projBytes = await RANGED.all(file.adddotsRange, file.size).catch(function () { return null; });
      }
    }
    if (projBytes) {
      const pr = await E.readProject(projBytes);
      if (pr && pr.data && pr.data.app === 'add-dots-project' && Array.isArray(pr.data.sources)) {
        const d = pr.data;
        d.sources = d.sources.map(function (x) {
          const got = pr.sources.get(String(x.id));
          return got ? Object.assign({}, x, { bytes: got.bytes, b64: null }) : x;
        });
        if (await openProject(d, false, { file: file })) {
          /* what it carries is in memory now: the file need not stay open */
          if (ranged) RANGED.close(file.adddotsRange);
          addRecent(file, S.items.length);
          renderIdle().then(function () { SW.usable(); });
          return true;
        }
        /* what it carries could not be restored: it opens as the PDF it also is */
      }
    }
    /* in the Windows app PDFium draws the pages: the render worker opens the
       file only when a page needs it (RW.render), not two more copies now */
    if (!ranged) RW.open(bytes, null, file);
    try { doc = await loadWithPassword(ranged ? RANGED.params(file) : bytes); }
    catch (e) {
      if (ranged) RANGED.close(file.adddotsRange); else RW.close(bytes);
      showError('This file could not be opened. It may be damaged or not a real PDF.'); return false;
    }
    if (lastPassword && !ranged) RW.open(bytes, lastPassword, file);
    if (PERF.open && PERF.open.t0 === t0) PERF.open.parsed = performance.now() - t0;

    hardReset();
    if (S.tool !== 'select') setTool('select');
    setBoard(false);
    S.fileKind = 'pdf';
    S.target = null;
    const src = { id: ++srcId, name: file.name, bytes: bytes, doc: doc };
    /* opened from Explorer: its place on disk (js/desktop.js) */
    if (file.adddotsPath) src.path = file.adddotsPath;
    if (ranged) src.lazy = { id: file.adddotsRange, size: file.size };
    /* the file itself, while these are its bytes: a worker can read it
       rather than be sent a copy (see SW) */
    else { src.file = file; src.fileOf = bytes; }
    if (lastPassword) src.password = lastPassword;
    S.sources.push(src);
    for (let i = 1; i <= doc.numPages; i++) S.items.push(newItem(src, i, 0, false));

    S.baseName = (file.name || 'document').replace(/\.pdf$/i, '');
    S.baseCount = doc.numPages;
    S.metaBase = '<b>' + esc(file.name) + '</b> · ' + bytesLabel(file.size);
    $('meta').innerHTML = S.metaBase;
    $('saveName').value = S.baseName + '-edited.pdf';

    $('openPanel').hidden = true;
    $('pwRow').classList.remove('show');
    /* set the rail flag only — syncAll below builds the thumbnails and lays out */
    if (!isMobile() && !EXT.railOnPress) { rail.hidden = false; $('btnRail').classList.add('on'); }
    syncScrim();
    await syncAll();
    goTo(1);
    stage.focus();
    addRecent(file, doc.numPages);
    /* the save worker loads pdf-lib once the page is idle, so the first save
       does not wait for it (the file itself is sent when a save needs it) */
    renderIdle().then(function () { SW.usable(); });
    return true;
  }

  function newItem(src, num, rot, added) {
    return {
      src: src, num: num, rot: rot || 0, added: !!added,
      crop: null, shapes: [],
      page: null, vp: null, off: { left: 0, top: 0 },
      box: null, wrap: null, inner: null, canvas: null, tl: null, anno: null, capture: null,
      thumb: null, thumbCanvas: null, rendered: false, task: null, thumbDone: false,
      trPane: null, trBody: null, trLang: null, trEls: null,
      trBlocks: null, trOut: null, trState: 'idle', trKey: '', trJob: null
    };
  }

  function hardReset(keepDoc) {
    EXT.emit('reset');
    /* the document being replaced: its unsaved work was let go of */
    clearRecovery();
    S.items.forEach(function (it) { if (it.task) { try { it.task.cancel(); } catch (e) {} } });
    DETAILED.forEach(dropDetail);
    LIVE.clear(); TLIVE.clear(); MOUNTED.clear(); TMOUNTED.clear();
    RQ.gen++; RQ.busy = 0; RQ.want.clear();
    TQ.gen++; TQ.busy = false; TQ.want.clear(); TQ.task = null; TQ.it = null; TQ.slow = false;
    RQ.idle.splice(0).forEach(function (res) { res(); });
    resizeQ.clear();
    jumpHold = null;
    loadEpoch++;
    TR.epoch++; TR.stop = false;
    /* the documents being closed: free them in the worker too */
    S.sources.forEach(function (src) {
      /* destroy() answers with a promise, and closing a document still
         loading its pages can reject it ("Transport destroyed"): a try alone
         would leave that rejection unhandled */
      if (src.doc && src.doc !== keepDoc) {
        RW.close(srcKey(src)); SW.forget(src.id);
        if (src.lazy) RANGED.close(src.lazy.id);
        try { Promise.resolve(src.doc.destroy()).catch(function () {}); } catch (e) {}
      }
    });
    S.sources = []; S.items = []; S.undo = []; S.redo = []; S.textCache = new Map();
    S.hits = []; S.hitIndex = -1; S.query = ''; S.current = 1; S.fit = 'width'; S.sel = null;
    S.locs = {}; pinSel = null; closeLb();
    stage.innerHTML = ''; $('railPages').innerHTML = '';
    /* stop a smooth scroll still gliding through the old document (a search
       hit, a jump): left running, it carries on into the new one */
    stage.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    $('hitList').innerHTML = ''; hitsShown = 0; $('hitCount').textContent = ''; $('findIn').value = '';
    $('hitExtra').innerHTML = ''; extraHits = { books: [], comments: [] };
    setUndoState();
  }

  /* ---------------- undo and redo ----------------
     A step holds every page's marks (and layers) as they were. Undo by the
     reader (Ctrl+Z, the button) keeps the state it leaves on the redo list,
     which Redo (Ctrl+Y, Ctrl+Shift+Z) goes back to; any new change clears it.
     A module's own undo (EXT.undo, taking back a drag it cancelled) keeps
     nothing to redo. */
  function capture(withSel) {
    const snap = S.items.map(function (it) {
      return {
        ref: it, src: it.src, num: it.num, rot: it.rot, added: it.added, name: it.name || null,
        crop: it.crop ? { x: it.crop.x, y: it.crop.y, w: it.crop.w, h: it.crop.h } : null,
        shapes: it.shapes.map(function (s) { return Object.assign({}, s); })
      };
    });
    /* the layers too (js/layers.js), so undoing a merge or a delete brings
       the layer back as well as its marks */
    snap.layers = S.layers ? S.layers.map(function (l) { return Object.assign({}, l); }) : null;
    /* the selection too, for a step that only changed what is selected
       (js/photosel.js: Deselect, Invert, Select All) */
    if (withSel) snap.sel = S.sel && S.sel.it ? { ref: S.sel.it, idx: selList() } : { ref: null, idx: [] };
    return snap;
  }
  function snapshot(withSel) {
    S.undo.push(capture(withSel));
    if (S.undo.length > 60) S.undo.shift();
    S.redo = [];
    setUndoState();
  }
  function setUndoState() {
    $('btnUndo').disabled = S.undo.length === 0;
    if ($('btnRedo')) $('btnRedo').disabled = !S.redo || S.redo.length === 0;
  }

  async function undo(byReader) {
    const snap = S.undo.pop();
    if (!snap) return;
    if (byReader === true) { S.redo.push(capture(!!snap.sel)); if (S.redo.length > 60) S.redo.shift(); }
    setUndoState();
    await restore(snap);
    toast('Undone');
  }
  async function redo() {
    const snap = S.redo.pop();
    if (!snap) return;
    S.undo.push(capture(!!snap.sel));
    if (S.undo.length > 60) S.undo.shift();
    setUndoState();
    await restore(snap);
    toast('Redone');
  }
  async function restore(snap) {
    S.sel = null;
    hideMarkPop();
    S.items = snap.map(function (s) {
      const it = s.ref;
      /* a page whose own content was edited (Edit Object) goes back to the copy it was */
      const content = !!s.src && it.src !== s.src;
      const heavy = it.rot !== s.rot || content;
      if (content) { it.src = s.src; it.page = null; }
      it.num = s.num; it.rot = s.rot; it.added = s.added;
      it.crop = s.crop; it.shapes = s.shapes; it.name = s.name || null;
      if (heavy) { it.rendered = false; it.thumbDone = false; if (it.tl) it.tl.innerHTML = ''; }
      it.thumbDone = false;
      return it;
    });
    if (snap.layers) S.layers = snap.layers;
    await syncAll();
    /* a step that changed only the selection: it as it was */
    if (snap.sel && snap.sel.ref && S.items.indexOf(snap.sel.ref) >= 0) {
      setGroup(snap.sel.ref, snap.sel.idx);
      redrawAll();
      if (S.sel) syncMarkPop();
    }
    EXT.emit('meta');
  }

  /* ---------------- elements ---------------- */
  function ensureEls(it) {
    if (it.box) return;
    const box = document.createElement('div');
    box.className = 'pagebox' + (it.added ? ' added' : '');
    box.setAttribute('role', 'group');
    box._it = it;

    /* Everything in the page lives in `content`, a display:contents wrapper,
       so it lays out exactly as if it sat in the box. A page far from the
       screen takes its content out of the document (mountPage below): the
       elements stay in memory and every module keeps its references, but the
       browser has only one sized box per page to lay out. */
    const content = document.createElement('div'); content.className = 'pagebody';
    const tick = document.createElement('div'); tick.className = 'tick';
    tick.setAttribute('aria-hidden', 'true');   /* the page's label says it */
    const cflag = document.createElement('div'); cflag.className = 'cropflag'; cflag.textContent = 'CROP';
    content.appendChild(tick); content.appendChild(cflag);

    const wrap = document.createElement('div'); wrap.className = 'page';
    const inner = document.createElement('div'); inner.className = 'inner';
    const canvas = document.createElement('canvas');
    const tl = document.createElement('div'); tl.className = 'textLayer';
    const anno = document.createElementNS(SVGNS, 'svg'); anno.setAttribute('class', 'anno');
    inner.appendChild(canvas); inner.appendChild(tl); inner.appendChild(anno);
    wrap.appendChild(inner);

    const cap = document.createElement('div'); cap.className = 'capture';
    wrap.appendChild(cap);
    content.appendChild(wrap);

    it.box = box; it.wrap = wrap; it.inner = inner; it.canvas = canvas;
    it.tl = tl; it.anno = anno; it.capture = cap; it.tick = tick;
    it.content = content; it.mounted = false;
    /* The hover tools and the translation pane are made when first needed:
       with thousands of pages they were most of the document's elements. */
    if (TR.on) ensurePane(it);
    box.addEventListener('pointerenter', function () { ensurePageTools(it); });
    box.addEventListener('focusin', function () { ensurePageTools(it); });

    bindDraw(it);

    /* thumbnail: like the page, its content leaves the rail while far from
       view (mountThumb), and the .thumb holds its height meanwhile */
    const th = document.createElement('div'); th.className = 'thumb';
    const tbody = document.createElement('div'); tbody.className = 'thumbbody';
    const hit = document.createElement('button'); hit.className = 'hitbox';
    const shell = document.createElement('div'); shell.className = 'shell';
    const tc = document.createElement('canvas'); shell.appendChild(tc);
    const no = document.createElement('div'); no.className = 'no';
    hit.appendChild(shell); hit.appendChild(no);
    hit.addEventListener('click', function (e) { thumbClick(it, e); });
    tbody.appendChild(hit);
    th.addEventListener('pointerenter', function () { ensureThumbTools(it); });
    th.addEventListener('focusin', function () { ensureThumbTools(it); });

    if (it.added) {
      const badge = document.createElement('div'); badge.className = 'badge'; badge.textContent = 'NEW';
      tbody.appendChild(badge);
    }
    it.thumb = th; it.thumbCanvas = tc; it.thumbShell = shell; it.thumbNo = no;
    it.thumbContent = tbody; it.thumbMounted = false;
  }

  /* facing panel that holds the translation of this page */
  function ensurePane(it) {
    if (it.trPane || !it.box) return;
    const pane = document.createElement('div'); pane.className = 'trpane';
    const phead = document.createElement('div'); phead.className = 'trhead';
    const plang = document.createElement('span'); plang.className = 'lang';
    const pgrow = document.createElement('span'); pgrow.className = 'grow';
    const pcopy = document.createElement('button'); pcopy.type = 'button'; pcopy.textContent = 'Copy';
    const predo = document.createElement('button'); predo.type = 'button'; predo.textContent = 'Retry';
    phead.appendChild(plang); phead.appendChild(pgrow); phead.appendChild(pcopy); phead.appendChild(predo);
    const pbody = document.createElement('div'); pbody.className = 'trbody';
    pane.appendChild(phead); pane.appendChild(pbody);
    pcopy.addEventListener('click', function () { copyTranslation(it); });
    predo.addEventListener('click', function () { translatePage(it, true); });
    it.wrap.after(pane);
    it.trPane = pane; it.trBody = pbody; it.trLang = plang;
  }

  /* rotate, crop, insert and remove, over the page's corner */
  function ensurePageTools(it) {
    if (it.ptools || !it.box) return;
    const tools = document.createElement('div'); tools.className = 'ptools';
    tools.innerHTML =
      '<button data-a="rotl" title="Rotate left">' + icon(ICON.rotL) + '</button>' +
      '<button data-a="rotr" title="Rotate right">' + icon(ICON.rotR) + '</button>' +
      '<button data-a="crop" title="Crop this page">' + icon(ICON.crop) + '</button>' +
      '<button data-a="add" title="Insert pages after this one">' + icon(ICON.plus) + '</button>' +
      '<button data-a="del" class="del" title="Remove this page">' + icon(ICON.del) + '</button>';
    tools.addEventListener('click', function (e) {
      const b = e.target.closest('button'); if (!b) return;
      const i = S.items.indexOf(it); if (i < 0) return;
      setCurrent(i + 1);
      if (b.dataset.a === 'rotl') rotateItem(i, -90);
      if (b.dataset.a === 'rotr') rotateItem(i, 90);
      if (b.dataset.a === 'del') removeItem(i);
      if (b.dataset.a === 'crop') setTool('crop');
      if (b.dataset.a === 'add') openPop('addPop', $('btnAdd'));
    });
    it.content.appendChild(tools);
    it.ptools = tools;

  }

  /* move and remove, over the thumbnail; a picked page shows by its border */
  function ensureThumbTools(it) {
    if (it.thumbTools || !it.thumb) return;
    const th = it.thumbContent;
    const tt = document.createElement('div'); tt.className = 'tools';
    tt.innerHTML =
      '<button data-a="up" title="Move up">' + icon(ICON.up) + '</button>' +
      '<button data-a="down" title="Move down">' + icon(ICON.down) + '</button>' +
      '<button data-a="del" class="del" title="Remove page">' + icon(ICON.del) + '</button>';
    tt.addEventListener('click', function (e) {
      const b = e.target.closest('button'); if (!b) return;
      const i = S.items.indexOf(it); if (i < 0) return;
      if (b.dataset.a === 'up') moveItem(i, -1);
      if (b.dataset.a === 'down') moveItem(i, 1);
      if (b.dataset.a === 'del') removeItem(i);
    });
    th.appendChild(tt);
    it.thumbTools = tt;
  }

  async function ensurePage(it) {
    if (!it.page) {
      it.page = await it.src.doc.getPage(it.num);
      /* laid out at a guessed size until now: put in the real one */
      if (it.estimated) queueResize(it);
    }
    return it.page;
  }

  /* Every page loaded, for the few operations that measure them all (crop
     every page, the document's page sizes). A few requests at a time, so the
     pdf.js worker can still answer the page being drawn. */
  async function ensureAllPages() {
    const todo = S.items.filter(function (it) { return !it.page; });
    for (let i = 0; i < todo.length; i += 16) {
      await Promise.all(todo.slice(i, i + 16).map(function (it) { return ensurePage(it).catch(function () {}); }));
    }
  }

  /* Opening does not wait for every page: page 1 is loaded, the rest are laid
     out at its size and drawn as they come near, and meanwhile the remaining
     pages load in the background, whenever nothing is being drawn. */
  let loadEpoch = 0;
  async function loadRestPages() {
    const epoch = ++loadEpoch;
    for (let i = 0; i < S.items.length; i++) {
      const it = S.items[i];
      if (!it || it.page) continue;
      await renderIdle();
      if (epoch !== loadEpoch) return;
      try { await ensurePage(it); } catch (e) {}
      if (epoch !== loadEpoch) return;
    }
    indexText(epoch);
  }

  /* Then the text of every page is read, in the background, a few pages at a
     time and only while no page is being drawn: a search looks through text
     already here instead of reading every page first (seven seconds for
     2,000 pages). Not a big file read a part at a time (src.lazy): pdf.js
     keeps every part it has read, so reading every page's text would fill
     its copy of the whole file. A search there reads its pages when asked. */
  async function indexText(epoch) {
    const list = S.items.filter(function (it) { return !it.src.lazy; });
    for (let i = 0; i < list.length; i += 8) {
      await renderIdle();
      if (epoch !== loadEpoch) return;
      await Promise.all(list.slice(i, i + 8).map(textOf));
      if (epoch !== loadEpoch) return;
    }
  }

  /* Pages that just learned their real size are resized together once a
     frame, holding still whatever is under the middle of the screen. */
  const resizeQ = new Set();
  let resizeRaf = 0;
  /* The page a jump went to, held in view while the pages above it take their
     real size (flushResizes); let go by the reader or a zoom (goTo, zoomTo). */
  let jumpHold = null, jumpAt = 0;
  /* A jump glides there (the stage scrolls smoothly), and a zoom scrolls at
     once, which stops the glide where it is: a zoom straight after a jump
     to page 30 held page 8 still instead. So a zoom first lands a jump still
     on its way. One that landed long ago is not brought back. */
  function landJump() {
    if (!jumpHold || !jumpHold.box || !jumpHold.box.isConnected || performance.now() - jumpAt > 2000) return;
    const top = jumpHold.box.offsetTop - 14;
    if (Math.abs(stage.scrollTop - top) > 1) stage.scrollTo({ top: top, behavior: 'instant' });
  }
  function queueResize(it) {
    resizeQ.add(it);
    if (!resizeRaf) resizeRaf = requestAnimationFrame(flushResizes);
  }
  /* notes where the page under the middle of the screen starts; the function
     it returns scrolls by however far that page has since moved */
  function holdMiddle() {
    const at = S.items[Math.min(S.items.length - 1, firstBoxAt(stage.scrollTop + stage.clientHeight / 2))];
    if (!at || !at.box) return function () {};
    const before = at.box.offsetTop, top = stage.scrollTop;
    return function () {
      const moved = at.box.offsetTop - before;
      /* at once: a glide here would be read back half way by the next hold */
      if (moved) stage.scrollTo({ top: top + moved, behavior: 'instant' });
    };
  }
  /* Every page is centred on one middle line (css/app.css .stage). A page
     that arrives wider than the rest widens the column; once that overflows
     the window, the line would move right by half the growth. Notes where
     the line is on screen; the function it returns scrolls it back there.
     Two pages side by side have no one middle line and are left alone. */
  function axisHold() {
    const box = S.items[0] && S.items[0].box;
    if (!box || !box.isConnected || spreadOn() || trSideBySide()) return function () {};
    const mid = function () { const r = box.getBoundingClientRect(); return r.left + r.width / 2; };
    const before = mid();
    return function () {
      const moved = mid() - before;
      if (Math.abs(moved) > 0.5) stage.scrollTo({ left: stage.scrollLeft + moved, behavior: 'instant' });
    };
  }
  function flushResizes() {
    resizeRaf = 0;
    const list = Array.from(resizeQ);
    resizeQ.clear();
    if (!list.length || !S.items.length) return;
    /* the page under the middle of the screen stays where it is: note where it
       starts, resize, then scroll by however far it moved. After a jump, the
       page jumped to is what stays: pages above it were laid out at a guessed
       size, and holding the middle instead left the reader pages short. */
    const target = jumpHold && jumpHold.box && jumpHold.box.isConnected ? jumpHold : null;
    const hold = target ? function () { stage.scrollTop = target.box.offsetTop - 14; } : holdMiddle();
    const holdAxis = axisHold();
    list.forEach(function (it) {
      if (!it.estimated || !it.page || !it.inner || !it.box || !it.box.isConnected) return;
      it.estimated = false;
      sizeItem(it, false);
    });
    hold();
    holdAxis();
    renderVisible();
  }

  async function syncAll() {
    S.items.forEach(ensureEls);
    stage.replaceChildren.apply(stage, S.items.map(function (it) { return it.box; }));
    $('railPages').replaceChildren.apply($('railPages'), S.items.map(function (it) { return it.thumb; }));
    S.items.forEach(function (it, i) {
      it.tick.textContent = String(i + 1).padStart(2, '0');
      it.box.setAttribute('aria-label', 'Page ' + (i + 1));
      it.thumbNo.textContent = it.name ? (i + 1) + ' ' + it.name : String(i + 1);
      it.thumbNo.title = it.name || '';
      it.box.classList.toggle('cropped', !!it.crop);
    });
    $('pageTotal').textContent = '/ ' + S.items.length;
    document.body.classList.toggle('no-doc', !S.items.length);
    updateMeta(); observeAll(); syncPicks(); renderPins();
    EXT.emit('pages');
    await relayout();
    setCurrent(Math.min(S.current, S.items.length) || 1);
    loadRestPages();
  }

  function updateMeta() {
    const n = S.items.length;
    const changed = n !== S.baseCount || S.items.some(function (it) {
      return it.rot || it.added || it.crop || it.shapes.length;
    });
    const m = $('meta');
    m.innerHTML = S.metaBase + ' · ' + n + 'p' + (changed ? ' <span class="dirty">· edited</span>' : '');
    m.title = m.textContent;   /* the bar truncates it on narrow screens */
    $('docTitle').textContent = n ? docName() + ', ' + n + (n === 1 ? ' page' : ' pages') : 'Add Dots PDF';
    EXT.emit('meta');
  }

  /* ---------------- layout ---------------- */
  function cropRectIn(vp, crop) {
    if (!crop) return null;
    const pts = [[crop.x, crop.y], [crop.x + crop.w, crop.y], [crop.x, crop.y + crop.h], [crop.x + crop.w, crop.y + crop.h]]
      .map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
    const xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
    const l = Math.min.apply(null, xs), t = Math.min.apply(null, ys);
    return { left: l, top: t, width: Math.max.apply(null, xs) - l, height: Math.max.apply(null, ys) - t };
  }

  /* Two pages side by side, as a book or a set of drawings reads: 1 and 2,
     3 and 4… (a grid of two columns, app.css body.spread). Not on a phone,
     nor while the translation stands beside each page. The boxes keep their
     reading order, so everything that finds a page by its offsetTop still
     does: the two of a pair share a row. With the cover option, page 1
     stands alone on the right, as a book's cover, and the pairs are 2 and 3,
     4 and 5… so facing pages face each other as they were printed. */
  const SPREAD_GAP = 18;
  function spreadOn() { return !!S.spread && !trSideBySide() && !isMobile(); }
  function coverOn() { return spreadOn() && !!S.cover; }
  /* the pair's first, left-hand page (the cover alone is its own) */
  function pairStart(n) {
    if (!spreadOn()) return n;
    if (coverOn()) return n <= 1 ? 1 : n - (n % 2);
    return n % 2 === 0 ? n - 1 : n;
  }
  /* how far Next and Previous go: a pair at a time in two-page view */
  function pageStep() { return spreadOn() ? 2 : 1; }
  function paintSpread() {
    document.body.classList.toggle('spread', spreadOn());
    document.body.classList.toggle('cover', coverOn());
    const b = $('btnSpread');
    if (b) { b.classList.toggle('on', !!S.spread); b.setAttribute('aria-pressed', S.spread ? 'true' : 'false'); }
    /* the cover means something only beside a second page */
    const c = $('btnCover');
    if (c) {
      c.disabled = !S.spread;
      c.classList.toggle('on', !!S.cover);
      c.setAttribute('aria-pressed', S.cover ? 'true' : 'false');
    }
  }
  function setSpread(on) {
    S.spread = !!on;
    try { localStorage.setItem('adpdf.spread', S.spread ? '1' : '0'); } catch (e) { /* this time only */ }
    paintSpread();
    if (!S.items.length) return Promise.resolve();
    const at = S.current;
    return relayout().then(function () { goTo(at); });
  }
  function setCover(on) {
    S.cover = !!on;
    try { localStorage.setItem('adpdf.cover', S.cover ? '1' : '0'); } catch (e) { /* this time only */ }
    paintSpread();
    if (!S.items.length || !spreadOn()) return Promise.resolve();
    const at = S.current;
    return relayout().then(function () { goTo(at); });
  }

  function computeFit() {
    const it = S.items[0];
    paintSpread();
    if (!it || !it.page) return;
    /* the stage's own side padding (16 + 16 here, more on the left where
       the quick tools float over the page: css/toolpanel.css) */
    const pad = getComputedStyle(stage);
    let avail = stage.clientWidth - (parseFloat(pad.paddingLeft) || 16) - (parseFloat(pad.paddingRight) || 16) - 2;
    const availH = stage.clientHeight - 46;
    /* side by side, the page gets half of the stage less the gutter */
    if (trSideBySide()) avail = Math.max(120, (avail - TR.gap) / 2);
    else if (spreadOn()) avail = Math.max(120, (avail - SPREAD_GAP) / 2);
    const v = it.page.getViewport({ scale: 1, rotation: it.page.rotate + it.rot });
    const c = cropRectIn(v, it.crop);
    const w = c ? c.width : v.width, h = c ? c.height : v.height;
    if (S.fit === 'width') S.scale = Math.max(.15, avail / w);
    else if (S.fit === 'page') S.scale = Math.max(.15, Math.min(avail / w, availH / h));
  }

  /* Sizing is cheap: the canvas bitmap is stretched by CSS (.inner canvas is
     width:100%), so the page can change size on the spot and only needs a real
     pdf.js repaint once the gesture stops. That is what keeps zooming smooth.
     Mid-gesture the sizes come from each page's size at 100%, kept once, so a
     frame is plain arithmetic rather than a pdf.js viewport per page. */
  function baseSize(it) {
    const rot = it.page.rotate + it.rot;
    const ck = it.crop ? [it.crop.x, it.crop.y, it.crop.w, it.crop.h].join() : '';
    if (!it.base || it.base.rot !== rot || it.base.ck !== ck || it.base.page !== it.page) {
      const v1 = it.page.getViewport({ scale: 1, rotation: rot });
      it.base = { rot: rot, ck: ck, page: it.page, w: v1.width, h: v1.height, c: cropRectIn(v1, it.crop) };
    }
    return it.base;
  }
  function estSize(it) {
    const p0 = S.items[0] && S.items[0].page;
    const v = p0 ? p0.view : [0, 0, 612, 792];
    let w = v[2] - v[0], h = v[3] - v[1];
    if ((((p0 ? p0.rotate : 0) + it.rot) % 180 + 180) % 180 === 90) { const t = w; w = h; h = t; }
    return { w: w, h: h };
  }
  /* a page not loaded yet takes the guessed size, and the real one on arrival */
  function sizeEstimated(it) {
    const e = estSize(it), s = S.scale;
    const w = Math.floor(e.w * s), h = Math.floor(e.h * s);
    it.estimated = true;
    it.inner.style.width = w + 'px';
    it.inner.style.height = h + 'px';
    it.inner.style.left = '0px';
    it.inner.style.top = '0px';
    if (it.canvas) { it.canvas.style.width = w + 'px'; it.canvas.style.height = h + 'px'; }
    it.anno.setAttribute('width', w);
    it.anno.setAttribute('height', h);
    it.off = { left: 0, top: 0 };
    it.wrap.style.width = w + 'px';
    it.wrap.style.height = h + 'px';
    boxToWrap(it);
    clipToCrop(it, w, h, null);
    applyBoard(it);
    sizeThumb(it, e.w, e.h);
  }
  function applySizes(live) {
    if (!live) { S.items.forEach(function (it) { sizeItem(it, false); }); return; }
    /* Mid-gesture only the pages around the screen follow the zoom. Resizing
       all of them made the browser lay out the whole document every frame;
       the rest catch up when the gesture settles (relayout). */
    const top = stage.scrollTop - stage.clientHeight, bot = stage.scrollTop + stage.clientHeight * 2;
    const list = [];
    for (let i = firstBoxAt(top); i < S.items.length; i++) {
      const it = S.items[i];
      if (it.box && it.box.offsetTop > bot) break;
      list.push(it);
    }
    list.forEach(function (it) { sizeItem(it, true); });
  }
  function sizeItem(it, live) {
    const s = S.scale;
    if (!it.inner) return;                      /* not built yet, relayout will size it */
    if (!it.page) { sizeEstimated(it); return; }
    it.estimated = false;
    const b = baseSize(it);
    let w = b.w * s, h = b.h * s;
    let c = b.c ? { left: b.c.left * s, top: b.c.top * s, width: b.c.width * s, height: b.c.height * s } : null;
    if (!live) {
      const v = it.page.getViewport({ scale: s, rotation: it.page.rotate + it.rot });
      it.vp = v; w = v.width; h = v.height;
      c = cropRectIn(v, it.crop);
    }
    it.inner.style.width = Math.floor(w) + 'px';
    it.inner.style.height = Math.floor(h) + 'px';
    /* the old bitmap is stretched to the new size and stays up until the
       sharp one replaces it, so the page never goes blank */
    /* (a bitmap already within a pixel of the size keeps the exact size
       paintItem gave it) */
    if (it.canvas && (!it.canvas.style.width ||
        Math.abs(parseFloat(it.canvas.style.width) - Math.floor(w)) >= 1 ||
        Math.abs(parseFloat(it.canvas.style.height) - Math.floor(h)) >= 1)) {
      it.canvas.style.width = Math.floor(w) + 'px';
      it.canvas.style.height = Math.floor(h) + 'px';
    }
    it.anno.setAttribute('width', w);
    it.anno.setAttribute('height', h);
    setTextScale(it, s);
    /* Mid-gesture the viewBox is left where it was: the SVG then scales its own
       marks to the new size for free, so no page has to rebuild its overlay. */
    if (!live) it.anno.setAttribute('viewBox', '0 0 ' + w + ' ' + h);

    it.off = c ? { left: c.left, top: c.top } : { left: 0, top: 0 };
    it.wrap.style.width = Math.floor(c ? c.width : w) + 'px';
    it.wrap.style.height = Math.floor(c ? c.height : h) + 'px';
    it.inner.style.left = (-it.off.left) + 'px';
    it.inner.style.top = (-it.off.top) + 'px';
    boxToWrap(it);
    clipToCrop(it, w, h, c);
    applyBoard(it);
    if (!live) sizeThumb(it, b.c ? b.c.width : b.w, b.c ? b.c.height : b.h);

    if (it.trPane) {
      it.trPane.style.width = Math.floor(c ? c.width : w) + 'px';
      it.trPane.style.minHeight = trSideBySide() ? Math.floor(c ? c.height : h) + 'px' : '0';
      if (!live && TR.on) paintPane(it);
    }
    if (!live) drawShapes(it);
  }

  async function relayout(opts) {
    if (!S.items.length) return;
    const typing = holdEditing();
    /* page 1 sets the fit; the others arrive in the background (loadRestPages).
       A relayout is asked for from many places without a catch: if the
       document is replaced while page 1 loads, its load fails ("Transport
       destroyed") and this one stands down; the new document lays out anew. */
    const first = S.items[0];
    try { await ensurePage(first); } catch (e) { return; }
    if (S.items[0] !== first) return;
    computeFit();
    $('zoomVal').textContent = Math.round(S.scale * 100) + '%';
    /* after a zoom, the pages away from the screen take their new size now:
       keep the page being read where it is */
    const hold = opts && opts.hold ? holdMiddle() : null;
    /* the pages away from the screen may be the widest: the column they
       widen keeps its middle line where it is on screen */
    const holdAxis = hold ? axisHold() : null;
    applySizes();
    if (hold) { hold(); holdAxis(); }
    /* a fit sizes page 1 to the window: with a wider sheet in the binder the
       column of pages overflows it, so put the column's middle line, which
       every page is centred on, in the middle of the window (css/app.css
       .stage). Two pages side by side keep their own layout. */
    else if (S.fit && !spreadOn() && !trSideBySide()) {
      const over = stage.scrollWidth - stage.clientWidth;
      stage.scrollTo({ left: over > 0 ? over / 2 : 0, behavior: 'instant' });
    }
    EXT.emit('layout');                  /* the pages' new size: what is drawn to scale over them follows */
    DETAILED.forEach(dropDetail);
    S.items.forEach(function (it) {
      if (!it.canvas) return;
      if (it.task) { try { it.task.cancel(); } catch (e) {} it.task = null; }
      it.rendered = false;
      /* The picture is kept, stretched, until the repaint lands; the words
         follow the zoom already (--sf, set by sizeItem) */
    });
    renderVisible(); drawVisibleThumbs();
    detailSoon(0);
    resumeEditing(typing);
  }

  function densityChanged() {
    const next = dprNow();
    if (next !== DPR) {
      DPR = next;
      /* the thumbnails were drawn for the old density too */
      TLIVE.forEach(function (it) { it.thumbDone = false; });
      relayout();
    }
  }
  (function watchDpr() {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)');
    if (!mq.addEventListener) return;
    mq.addEventListener('change', function () {
      densityChanged();
      watchDpr();                       /* the query names the old density: a new one for the next change */
    }, { once: true });
  })();
  /* not every browser tells the query of a change; a window moved to a
     screen of another density changes its size in CSS pixels, though */
  window.addEventListener('resize', densityChanged);

  /* ---------------- smooth zooming ----------------
     The live part only resizes and keeps the scroll anchored on whatever the
     reader is looking at; the sharp repaint is debounced to the end. */
  let zoomTimer = null, zoomRaf = 0;
  function zoomPreview() {
    applySizes(true);
    $('zoomVal').textContent = Math.round(S.scale * 100) + '%';
  }
  /* Hold on to whatever page is under the fingers and put it back under them
     afterwards. Doing it off the real element beats scroll arithmetic, which
     would drift on the stage padding, the gaps between pages and the centring. */
  let anchorBox = null;            /* held for the length of a pinch, so each frame
                                      measures one element instead of every page */
  function grabAnchor(cx, cy) {
    if (anchorBox && anchorBox.isConnected) {
      const ar = anchorBox.getBoundingClientRect();
      if (ar.width && ar.height) {
        return { box: anchorBox, cx: cx, cy: cy,
                 u: (cx - ar.left) / ar.width, v: (cy - ar.top) / ar.height };
      }
    }
    let best = null, bestGap = Infinity;
    for (let i = 0; i < S.items.length; i++) {
      const box = S.items[i].box;
      if (!box) continue;
      const r = box.getBoundingClientRect();
      const gap = cy < r.top ? r.top - cy : (cy > r.bottom ? cy - r.bottom : 0);
      if (gap < bestGap) { bestGap = gap; best = { box: box, r: r }; }
      if (!gap) break;
    }
    if (!best || !best.r.width || !best.r.height) return null;
    return { box: best.box, cx: cx, cy: cy,
             u: (cx - best.r.left) / best.r.width,
             v: (cy - best.r.top) / best.r.height };
  }
  function putAnchorBack(a) {
    if (!a || !a.box) return;
    const r = a.box.getBoundingClientRect();
    if (!r.width || !r.height) return;
    stage.scrollLeft += (r.left + a.u * r.width) - a.cx;
    stage.scrollTop += (r.top + a.v * r.height) - a.cy;
  }

  /* How far in it zooms. 6400% on a desktop: past the bitmap caps the detail
     layer draws only what is on screen, so the cost does not grow with the
     zoom. 1600% on a phone or in low-memory mode, whose bitmaps are capped
     tighter. And never so far that the pages stacked end to end pass what a
     browser will lay out (about 33.5 million CSS pixels in Chromium and
     WebKit, 17.9 million in Firefox): past that the pages at the end land on
     top of one another, so a long document stops short of the device cap. */
  const ZOOM_MIN = 0.2;
  const ZOOM_DEVICE_MAX = COARSE || MEM.low ? 16 : 64;
  const LAYOUT_PX_MAX = (/Firefox\//.test(navigator.userAgent) ? 17.8e6 : 33.5e6) * 0.95;
  function zoomMax() {
    let h = 0, est = 0;
    for (let i = 0; i < S.items.length; i++) {
      const b = S.items[i].base;
      if (b) h += b.c ? b.c.height : b.h;
      else h += est || (est = estSize(S.items[i]).h);
    }
    return h ? Math.max(1, Math.min(ZOOM_DEVICE_MAX, LAYOUT_PX_MAX / h)) : ZOOM_DEVICE_MAX;
  }
  /* A notch, a click or a key past 400% goes further than one below it, so
     reaching 6400% takes a few more steps than 600% did, not twice as many. */
  function zoomStep(k) { return glideTarget() >= 4 ? Math.pow(k, 1.6) : k; }
  /* held: an anchor taken before the zoom began (a glide's), kept rather
     than measured afresh, so a spot that slid while the page was still
     centred is put back under the pointer once there is room to scroll */
  function zoomTo(next, cx, cy, held) {
    if (!S.items.length) return;
    next = Math.max(ZOOM_MIN, Math.min(zoomMax(), next));
    if (Math.abs(next - S.scale) < 0.0005) return;
    resumeEditing(holdEditing());
    S.fit = null;
    landJump();
    jumpHold = null;
    const r = stage.getBoundingClientRect();
    const anchor = held || grabAnchor(cx == null ? r.left + r.width / 2 : cx,
                                      cy == null ? r.top + r.height / 2 : cy);
    S.scale = next;
    document.body.classList.add('zooming');     /* scroll jumps, never animates */
    zoomPreview();
    putAnchorBack(anchor);
    hideMarkPop();
  }
  function zoomSettle(delay) {
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(function () {
      document.body.classList.remove('zooming');
      anchorBox = pinch ? anchorBox : null;
      relayout({ hold: true });
    }, delay == null ? 170 : delay);
  }

  /* A mouse wheel notch, a + or − click and the keys glide to the new zoom
     over a few frames instead of jumping a fifth at once. Further notches
     while it moves add to where it is heading, so a quick spin zooms far and
     still lands softly. The point under the pointer stays put throughout. */
  /* The spot under the pointer is taken once, when the glide starts (or the
     pointer moves), and held for every frame. Measured afresh each frame it
     slid toward the middle while a page narrower than the window stays
     centred, and the slips added up: a zoom at the left edge ended nearer
     the centre. */
  const glide = { target: 0, x: 0, y: 0, raf: 0, last: 0, anchor: null };
  function zoomGlide(next, cx, cy) {
    if (!S.items.length) return;
    glide.target = Math.max(ZOOM_MIN, Math.min(zoomMax(), next));
    if (cx == null) {
      const r = stage.getBoundingClientRect();
      cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    }
    if (glide.raf && (cx !== glide.x || cy !== glide.y)) glide.anchor = grabAnchor(cx, cy);
    glide.x = cx; glide.y = cy;
    clearTimeout(zoomTimer);
    if (glide.raf) return;
    landJump();
    anchorBox = null;
    const a = grabAnchor(cx, cy);
    anchorBox = a ? a.box : null;
    glide.anchor = a;
    glide.last = performance.now();
    glide.raf = requestAnimationFrame(glideStep);
  }
  function glideTarget() { return glide.raf ? glide.target : S.scale; }
  function glideStep(now) {
    glide.raf = 0;
    const dt = Math.max(1, Math.min(64, now - glide.last));
    glide.last = now;
    /* close the same share of the gap every 1/60 s — quick off the mark, soft
       at the end — and in log space, so zooming in and out feel the same */
    const k = 1 - Math.pow(0.7, dt / 16.7);
    const cur = Math.log(S.scale), goal = Math.log(glide.target);
    let next = Math.exp(cur + (goal - cur) * k);
    if (Math.abs(goal - Math.log(next)) < 0.004) next = glide.target;
    zoomTo(next, glide.x, glide.y, glide.anchor);
    if (next !== glide.target) glide.raf = requestAnimationFrame(glideStep);
    else { glide.anchor = null; zoomSettle(90); }
  }
  function glideStop() {
    if (glide.raf) { cancelAnimationFrame(glide.raf); glide.raf = 0; }
  }

  let io;
  function observeAll() {
    if (io) io.disconnect();
    io = new IntersectionObserver(function (ents) {
      ents.forEach(function (en) {
        if (!en.isIntersecting) return;
        const it = en.target._it;
        if (it && it.box === en.target) { renderItem(it); if (TR.on) translatePage(it); }
      });
    }, { root: stage, rootMargin: '700px 0px' });
    S.items.forEach(function (it) { io.observe(it.box); });
  }

  /* How far a page is from the screen, 0 when any of it is on it. */
  function screenGap(it) {
    const top = stage.scrollTop, bot = top + stage.clientHeight;
    const y = it.box.offsetTop, h = it.box.offsetHeight;
    return y + h < top ? top - (y + h) : (y > bot ? y - bot : 0);
  }
  /* The first page whose box reaches down to y, by bisection: the boxes stand
     in reading order, so a scroll frame reads a dozen positions, not one per
     page. */
  function firstBoxAt(y) {
    let lo = 0, hi = S.items.length - 1, ans = S.items.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, box = S.items[mid].box;
      if (box && box.offsetTop + box.offsetHeight >= y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return ans;
  }

  /* Pages whose content is in the document (see ensureEls). */
  const MOUNTED = new Set();
  function mountPage(it) {
    if (!it || it.mounted || !it.box) return;
    it.box.style.width = it.box.style.height = '';
    it.box.appendChild(it.content);
    it.mounted = true;
    MOUNTED.add(it);
    /* a text layer built while away could not measure its words */
    if (it.tlFit) fitTextLayer(it);
  }
  /* A page keeps its content while it is being worked on: the one selected,
     one being retyped, one holding the focus, and every page side by side
     with its translation (whose height depends on the text). */
  function canUnmount(it) {
    if (TR.on) return false;
    if (S.sel && S.sel.it === it) return false;
    if (S.editing && S.editing.it === it) return false;
    const a = document.activeElement;
    return !(a && it.content.contains(a));
  }
  function unmountPage(it) {
    if (!it.mounted) return;
    it.box.style.width = it.wrap.style.width;
    it.box.style.height = it.wrap.style.height;
    it.content.remove();
    it.mounted = false;
    MOUNTED.delete(it);
  }
  /* A thumbnail is 176 points wide and as tall as its page's proportions,
     drawn or not, so the rail's layout is right before any is drawn. The
     rest of its height (the border, the page number) is measured once. */
  let thumbChrome = 0;
  function sizeThumb(it, w, h) {
    if (!it.thumbShell || !(w > 0)) return;
    const sh = Math.floor((176 * h) / w);
    if (!it.thumbDone) it.thumbShell.style.height = sh + 'px';
    if (!it.thumbMounted) it.thumb.style.height = (sh + (thumbChrome || 20)) + 'px';
  }
  function mountThumb(it) {
    if (!it.thumb || it.thumbMounted) return;
    it.thumb.style.height = '';
    it.thumb.appendChild(it.thumbContent);
    it.thumbMounted = true;
    TMOUNTED.add(it);
  }
  function unmountThumb(it, height) {
    if (!it.thumbMounted) return;
    it.thumb.style.height = height + 'px';
    it.thumbContent.remove();
    it.thumbMounted = false;
    TMOUNTED.delete(it);
  }
  const TMOUNTED = new Set();

  /* an unmounted box holds the page's size itself */
  function boxToWrap(it) {
    if (it.mounted || !it.box) return;
    it.box.style.width = it.wrap.style.width;
    it.box.style.height = it.wrap.style.height;
  }

  /* ---------------- the pasteboard ----------------
     As in Illustrator, the page is the artboard and the space round it the
     pasteboard: anything can be drawn, moved, pasted or left there, stays in
     view and editable, and is kept with the document (an editable PDF keeps
     it too). Only what lies on the artboard goes into a standard PDF
     (engine artboard.ts). Each page gets room round it, out to at least a
     good part of its own size and always past the farthest mark, so there
     is space beyond whatever has been put out there: the page stops cutting
     its marks off, and the drawing surface (.capture) reaches over it. Every
     position is still measured from the page's own corner, so nothing that
     works in page points changes. */
  const PB_SIDE = 0.6, PB_ENDS = 0.35, PB_SLACK = 80, PB_CAP = 40000;
  function boardMargins(it) {
    const W = parseFloat(it.wrap.style.width) || 0, H = parseFloat(it.wrap.style.height) || 0;
    const side = Math.max(W, H) * PB_SIDE, ends = H * PB_ENDS;
    let l = side, r = side, t = ends, b = ends;
    if (it.vp && !it.estimated) {
      it.shapes.forEach(function (sh) {
        if (sh.hide) return;
        const bx = E.markBounds(sh);
        if (!bx) return;
        [[bx.x1, bx.y1], [bx.x2, bx.y1], [bx.x2, bx.y2], [bx.x1, bx.y2]].forEach(function (q) {
          const v = it.vp.convertToViewportPoint(q[0], q[1]);
          const x = v[0] - it.off.left, y = v[1] - it.off.top;
          l = Math.max(l, PB_SLACK - x); r = Math.max(r, x - W + PB_SLACK);
          t = Math.max(t, PB_SLACK - y); b = Math.max(b, y - H + PB_SLACK);
        });
      });
    }
    /* the same each side, so the page stays in the middle of its own room */
    const h = Math.round(Math.min(PB_CAP, Math.max(l, r)));
    return { t: Math.round(Math.min(PB_CAP, t)), b: Math.round(Math.min(PB_CAP, b)), l: h, r: h };
  }
  /* room round one page (none with the pasteboard off); grow: only ever
     more, as marks go further out (a page shrinking under the pointer would
     move what is being worked on). Answers how far its top and left grew. */
  function applyBoard(it, grow) {
    if (!it.box || !it.wrap) return null;
    const was = it.pb || null;
    let m = S.board ? boardMargins(it) : null;
    if (grow) {
      if (!m || !was) return null;
      if (m.t <= was.t && m.b <= was.b && m.l <= was.l) return null;
      m = { t: Math.max(m.t, was.t), b: Math.max(m.b, was.b), l: Math.max(m.l, was.l), r: Math.max(m.r, was.r) };
    }
    it.pb = m;
    it.box.style.margin = m ? m.t + 'px ' + m.r + 'px ' + m.b + 'px ' + m.l + 'px' : '';
    it.capture.style.inset = m ? (-m.t) + 'px ' + (-m.r) + 'px ' + (-m.b) + 'px ' + (-m.l) + 'px' : '';
    return { dt: (m ? m.t : 0) - (was ? was.t : 0), dl: (m ? m.l : 0) - (was ? was.l : 0) };
  }
  /* a mark put further out than the room there is: more room, the page
     itself kept where it is on screen */
  const boardDue = new Set();
  let boardTimer = 0;
  function boardLater(it) {
    if (!S.board) return;
    boardDue.add(it);
    if (!boardTimer) boardTimer = setTimeout(boardFlush, 120);
  }
  function boardFlush() {
    boardTimer = 0;
    if (dragOn || document.body.classList.contains('zooming')) { boardTimer = setTimeout(boardFlush, 250); return; }
    const sr = stage.getBoundingClientRect();
    let dy = 0, dx = 0;
    boardDue.forEach(function (it) {
      if (!it.box) return;
      const top = it.box.getBoundingClientRect().top;
      const d = applyBoard(it, true);
      if (!d) return;
      if (top < sr.bottom) dy += d.dt;
      dx = Math.max(dx, d.dl);
    });
    boardDue.clear();
    /* at once and in one go (the stage scrolls smoothly otherwise, and a
       second smooth scroll cancels the first) */
    if (dy || dx) stage.scrollTo({ top: stage.scrollTop + dy, left: stage.scrollLeft + dx, behavior: 'instant' });
  }
  /* turned on or off: every page, the one in view kept in its place */
  function setBoard(on) {
    on = !!on;
    const b = $('btnBoard');
    if (b) { b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    if (S.board === on) return;
    S.board = on;
    document.body.classList.toggle('board', on);
    const cur = S.items[S.current - 1];
    const before = cur && cur.box ? cur.box.getBoundingClientRect() : null;
    S.items.forEach(function (it) { applyBoard(it); });
    if (before && cur.box) {
      const after = cur.box.getBoundingClientRect();
      /* the page where it was, in the middle of the window with its
         pasteboard either side: at once and in one go (a second smooth
         scroll would cancel the first) */
      stage.scrollTo({
        top: stage.scrollTop + (after.top - before.top),
        left: stage.scrollLeft + (after.left + after.width / 2) - (before.left + before.width / 2),
        behavior: 'instant'
      });
    }
    EXT.emit('board', on);
  }
  /* a page cut down by a crop: its picture and text keep to the crop while
     the marks run out over the pasteboard */
  function clipToCrop(it, w, h, c) {
    if (!c) { it.inner.style.removeProperty('--pclip'); return; }
    /* an artboard made bigger than the page (resizeBoard) has nothing to cut
       on the sides it grew past */
    it.inner.style.setProperty('--pclip', 'inset(' + Math.max(0, c.top) + 'px ' + Math.max(0, w - c.left - c.width) + 'px ' +
      Math.max(0, h - c.top - c.height) + 'px ' + Math.max(0, c.left) + 'px)');
  }
  /* the page whose pasteboard holds this point of the screen */
  function boardItemAt(x, y) {
    if (!S.board) return null;
    for (let i = 0; i < S.items.length; i++) {
      const it = S.items[i];
      if (!it.box || !it.pb || !it.mounted) continue;
      const r = it.box.getBoundingClientRect();
      if (x >= r.left - it.pb.l && x <= r.right + it.pb.r && y >= r.top - it.pb.t && y <= r.bottom + it.pb.b) return it;
    }
    return null;
  }

  /* Pages holding a bitmap. Only these can be released, so a scroll frame
     looks at a handful of pages rather than every page in the document. */
  const LIVE = new Set();
  function releaseBitmap(it) {
    if (it.task) { try { it.task.cancel(); } catch (e) {} it.task = null; }
    it.rendered = false;
    if (it.canvas) it.canvas.width = it.canvas.height = 1;
    if (it.tl) it.tl.innerHTML = '';
    dropDetail(it);
    LIVE.delete(it);
    /* and what pdf.js holds for it: the drawing instructions and decoded
       images. pdf.js declines while the page is still being drawn (a
       thumbnail, say), which is fine: it is released next time. */
    if (it.page) { try { it.page.cleanup(); } catch (e) {} }
    RW.release(it);
  }

  /* The pages now visible in the stage's own viewport (the editor's scroller,
     not any dialog over it), each as the fraction of its own on-screen box
     actually shown — left/top/right/bottom, 0..1, in the page's own rotated,
     as-shown space (so it.rot and the PDF's own /Rotate are both already
     folded in, the same way they are for everything drawn on screen). For
     Print's Current View: which pages are in view, and how much of each. */
  function visibleRegions() {
    if (!S.items.length) return [];
    const sr = stage.getBoundingClientRect();
    const out = [];
    S.items.forEach(function (it, i) {
      if (!it.mounted || !it.wrap) return;
      const r = it.wrap.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const top = Math.max(r.top, sr.top), bottom = Math.min(r.bottom, sr.bottom);
      const left = Math.max(r.left, sr.left), right = Math.min(r.right, sr.right);
      if (bottom <= top || right <= left) return;
      const fracT = (top - r.top) / r.height, fracB = (bottom - r.top) / r.height;
      const fracL = (left - r.left) / r.width, fracR = (right - r.left) / r.width;
      if ((fracR - fracL) * (fracB - fracT) < 0.002) return;         /* a sliver, not a view */
      out.push({ index: i, fracL: fracL, fracT: fracT, fracR: fracR, fracB: fracB });
    });
    return out;
  }

  /* which way the reader is going: pages ahead are drawn from further off */
  let lastTop = 0, heading = 1;
  function renderVisible() {
    if (!S.items.length) return;
    const st = stage.scrollTop;
    if (st !== lastTop) { heading = st > lastTop ? 1 : -1; lastTop = st; }
    const ahead = 1400, behind = 300;
    const nearTop = heading > 0 ? behind : ahead, nearBot = heading > 0 ? ahead : behind;
    /* A page long scrolled past gives its bitmap back, so a long document
       costs the memory of a few screens, not of every page ever looked at. */
    const keep = MEM.tight() ? Math.max(1500, stage.clientHeight * 2) : Math.max(3000, stage.clientHeight * 4);
    const top = stage.scrollTop, bot = top + stage.clientHeight;
    /* Every position is read before anything is written: a write between two
       reads makes the browser lay the whole document out again, and with
       thousands of pages that is what stalled scrolling. */
    const want = [];
    for (let i = firstBoxAt(top - nearTop); i < S.items.length; i++) {
      const it = S.items[i];
      if (!it.box) continue;
      if (it.box.offsetTop > bot + nearBot) break;
      want.push(it);
    }
    const drop = [], away = [];
    LIVE.forEach(function (it) {
      if (!it.box || !it.box.isConnected || screenGap(it) > keep) drop.push(it);
    });
    MOUNTED.forEach(function (it) {
      if (!it.box || !it.box.isConnected) MOUNTED.delete(it);
      else if (screenGap(it) > keep && canUnmount(it)) away.push(it);
    });
    drop.forEach(releaseBitmap);
    away.forEach(unmountPage);
    want.forEach(function (it) {
      renderItem(it);
      if (TR.on) translatePage(it);
    });
    snapSoon();
  }

  /* ---- the render queue ----
     Pages are painted nearest to the screen first and only two at a time, so
     the page being read is sharp soonest, and a quick scroll does not leave a
     backlog of pages it has already gone past. */
  /* gen: a document closed mid-draw can leave its promises unsettled, so each
     document gets a generation and the old one's work no longer counts */
  const RQ = { want: new Set(), busy: 0, idle: [], gen: 0 };
  /* A page drawn into a 2d canvas at viewport vp, for an export that wants
     its pixels (JPG, redaction, compression): in the render worker when it
     can, so a heavy page does not freeze the app, and here otherwise. A very
     large one is drawn here too, since the worker's copy would briefly double
     it. opts: transform, intent. */
  const WORKER_EXPORT_PX = 36e6;
  async function drawPageInto(it, vp, ctx, opts) {
    opts = opts || {};
    await ensurePage(it);
    const w = ctx.canvas.width, h = ctx.canvas.height;
    if (RW.usable(it) && w * h <= WORKER_EXPORT_PX) {
      try {
        const bitmap = await RW.render(it, vp, w, h, opts.transform, !it.rendered, opts.intent).promise;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return;
      } catch (e) {
        if (!e || e.name !== 'RenderWorkerError') throw e;
      }
    }
    await it.page.render({
      canvasContext: ctx, viewport: vp, intent: opts.intent || 'display',
      transform: opts.transform || null, background: opts.background
    }).promise;
  }

  /* resolves once no page is being drawn or waiting to be */
  function renderIdle() {
    if (!RQ.busy && !RQ.want.size) return Promise.resolve();
    return new Promise(function (res) { RQ.idle.push(res); });
  }
  function renderItem(it) {
    if (!it) return;
    mountPage(it);
    ensurePageTools(it);
    if (it.rendered || it.task) return;
    RQ.want.add(it);
    pumpRender();
  }
  function pumpRender() {
    while (RQ.busy < 2 && RQ.want.size) {
      let best = null, bestGap = Infinity;
      RQ.want.forEach(function (it) {
        if (!it.box || !it.box.isConnected || it.rendered || it.task) {
          RQ.want.delete(it); return;
        }
        const gap = screenGap(it);
        if (gap > 1400) { RQ.want.delete(it); return; }   /* gone by — scrolling back asks again */
        if (gap < bestGap) { bestGap = gap; best = it; }
      });
      if (!best) break;
      RQ.want.delete(best);
      RQ.busy++;
      const gen = RQ.gen;
      paintItem(best).catch(function () {}).then(function () {
        if (gen !== RQ.gen) return;
        RQ.busy--;
        pumpRender();
      });
    }
    if (!RQ.busy && !RQ.want.size) {
      if (RQ.idle.length) RQ.idle.splice(0).forEach(function (res) { res(); });
      pumpThumbs();
    }
  }

  function sameView(a, b) {
    return a === b || (!!a && !!b && a.scale === b.scale && a.rotation === b.rotation &&
      a.width === b.width && a.height === b.height);
  }
  /* how much of full resolution one page bitmap may have at viewport v */
  function bitmapCap(v) {
    return Math.min(1,
      capSide() / Math.max(v.width * DPR, v.height * DPR),
      Math.sqrt(capPx() / Math.max(1, v.width * DPR * v.height * DPR)));
  }
  async function paintItem(it) {
    await ensurePage(it);
    if (it.rendered || it.task) return;
    const v = it.vp || it.page.getViewport({ scale: S.scale, rotation: it.page.rotate + it.rot });
    /* Zoomed right in, v.width * DPR runs past what a GPU will hold as a texture
       (phones commonly stop at 4096) and costs a fortune to composite. Cap the
       bitmap and let CSS stretch the last bit — far past screen resolution
       anyway, and it keeps panning and pinching on a phone at full speed. */
    let k = bitmapCap(v);
    /* past the cap, the detail layer draws what is on screen sharp: the page's
       own bitmap only fills the edges for a moment while scrolling, so it is
       kept small. A big one cost 90 MB and froze scrolling for 0.4 s while
       the browser stretched it over a page 14,000 pixels wide. */
    if (k < 1 && RW.usable(it)) {
      k = Math.min(k, Math.sqrt(BASE_PX_UNDER_DETAIL / Math.max(1, v.width * DPR * v.height * DPR)));
    }
    const rs = DPR * k;
    /* Painted off screen and swapped in whole: the stretched old picture stays
       up until then, so zooming never flashes white. */
    const fw = gridPx(Math.floor(v.width), rs), fh = gridPx(Math.floor(v.height), rs);
    /* Zooming on past the cap would draw the same bitmap again: the whole
       page at the most pixels allowed. Keep it, stretched to the new size;
       the detail layer makes the part on screen sharp. */
    if (k < 1 && it.canvas && it.canvas.width === fw && it.canvas.height === fh &&
        it.baseRot === v.rotation && it.canvas.isConnected) {
      it.canvas.style.width = fw / rs + 'px';
      it.canvas.style.height = fh / rs + 'px';
      it.rendered = true;
      LIVE.add(it);
      snapSoon();
      buildTextLayer(it, v).then(function () { markAndReveal(it); });
      detailSoon(0);
      return;
    }
    const fresh = document.createElement('canvas');
    fresh.width = fw;
    fresh.height = fh;
    const transform = rs !== 1 ? [rs, 0, 0, rs, 0, 0] : null;
    let inWorker = RW.usable(it);
    for (;;) {
      const task = inWorker
        ? RW.render(it, v, fresh.width, fresh.height, transform)
        : it.page.render({
          canvasContext: fresh.getContext('2d', { alpha: false }),
          viewport: v, transform: transform
        });
      it.task = task;
      let bitmap = null;
      try { bitmap = await task.promise; }
      catch (e) {
        if (it.task === task) it.task = null;
        /* the worker could not draw it: draw it here, unless it was
           called off meanwhile */
        if (inWorker && e && e.name === 'RenderWorkerError' && !it.rendered && !it.task &&
            sameView(v, it.vp || v) && it.box && it.box.isConnected) {
          inWorker = false;
          continue;
        }
        /* cancelled for a newer zoom — and only clear the slot if it is still ours */
        fresh.width = fresh.height = 0;
        return;
      }
      if (it.task !== task || !sameView(v, it.vp || v)) {
        if (bitmap) bitmap.close();
        fresh.width = fresh.height = 0;
        return;
      }
      if (bitmap) {
        fresh.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0);
        bitmap.close();
      }
      /* which drew it: pdf.js, or PDFium for a page of many lines */
      it.engine = inWorker ? task.engine || 'pdfjs' : 'pdfjs';
      break;
    }
    it.task = null;
    const old = it.canvas;
    /* exactly the bitmap's own pixels (see gridPx); the page's box, which
       clips, stays on whole CSS pixels */
    fresh.style.width = fw / rs + 'px';
    fresh.style.height = fh / rs + 'px';
    if (old && old.parentNode) {
      old.parentNode.replaceChild(fresh, old);
      old.width = old.height = 0;                  /* hand the old bitmap back now */
    }
    it.canvas = fresh;
    snapBitmap(fresh);
    it.baseRot = v.rotation;
    it.rendered = true;
    LIVE.add(it);
    if (PERF.open && PERF.open.first == null) PERF.open.first = performance.now() - PERF.open.t0;
    if (it.src.blank && !it.blankMark) {
      it.blankMark = document.createElement('div');
      it.blankMark.className = 'blankmark';
      it.blankMark.textContent = 'BLANK PAGE';
      it.inner.appendChild(it.blankMark);
    }
    /* the words come after the picture and do not hold up the next page */
    buildTextLayer(it, v).then(function () { markAndReveal(it); });
    /* zoomed past what one bitmap holds: the part on screen, sharp */
    if (k < 1) detailSoon(0);
  }

  /* ---------------- the detail layer ----------------
     Zoomed right in, a page's bitmap is capped (MAX_CANVAS_SIDE / _PX) and
     CSS stretches it: fine lines go soft. Once scrolling or zooming settles,
     each page on screen whose bitmap is capped gets a second canvas over it,
     drawn sharp for just the part on screen (and a margin round it). It is
     drawn in the render worker; without the worker there is none, and the
     stretched bitmap stays as before. */
  const DETAIL_MARGIN = 0.25;         /* of the screen, each side */
  const BASE_PX_UNDER_DETAIL = 4e6;   /* a page's own bitmap, once a detail covers it */
  let detailTimer = 0;
  /* ---------------- bitmaps on the screen's pixel grid ----------------
     At 125% or 150% Windows scaling one CSS pixel is 1.25 or 1.5 screen
     pixels, so a page laid out on whole CSS pixels still starts between two
     screen pixels, and so does every page after a hand-pan by an odd amount.
     The browser then resamples the bitmap on its way to the screen and every
     line of text comes out soft. Each page bitmap (and its detail layer) is
     moved by the fraction of a screen pixel that puts it back on the grid:
     less than one screen pixel, so the marks, the text layer and the pointer
     maths, which all go by the page and not the bitmap, are untouched. */

  /* A bitmap is copied 1:1 only if its CSS size is exact in the browser's
     layout units (1/64 of a CSS pixel). 1674 pixels at 125% is 1339.2 CSS
     pixels, which is not, and the browser scales the page by a hair and
     filters every line. So a bitmap's side is a whole number of steps: 5
     pixels (4 CSS pixels) at 125%, 3 at 150%, 1 at 100% and 200%. Rounded
     up; the page's box (overflow hidden) trims the sliver past its edge. */
  function gridPx(len, r) {
    let q = 1;
    for (let n = 1; n <= 16; n++) {
      const u = n * 64 / r;
      if (Math.abs(u - Math.round(u)) < 1e-6) { q = n; break; }
    }
    return Math.max(q, Math.ceil(Math.round(len * r) / q) * q);
  }
  const SNAP = new WeakMap();
  function snapBitmap(c) {
    if (!c || !c.isConnected) return;
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    const d = window.devicePixelRatio || 1;
    const was = SNAP.get(c) || [0, 0];
    /* measured from the scroller, not the window: the stage scrolls on its own
       compositor layer, which is put on whole screen pixels however its box
       falls (196.25 down under a 157px header at 125%), so it is the bitmap's
       place inside the stage that has to be whole... */
    const o = stage.getBoundingClientRect();
    let x = r.left - was[0] - o.left, y = r.top - was[1] - o.top;
    /* ...and while the pages float (navigate.js moves them with a transform)
       the scroll position is put on whole pixels too, so then it is the
       bitmap's place in the scrolled content */
    if (stage.classList.contains('floated')) { x += stage.scrollLeft; y += stage.scrollTop; }
    const dx = (Math.round(x * d) - x * d) / d, dy = (Math.round(y * d) - y * d) / d;
    if (Math.abs(dx - was[0]) < 1e-3 && Math.abs(dy - was[1]) < 1e-3) return;
    SNAP.set(c, [dx, dy]);
    c.style.transform = Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3 ? ''
      : 'translate(' + dx.toFixed(4) + 'px,' + dy.toFixed(4) + 'px)';
  }
  /* every position is read in the same frame, after layout has settled;
     a bitmap already on the grid is not written to at all */
  let snapRaf = 0;
  function snapSoon() {
    if (snapRaf) return;
    snapRaf = requestAnimationFrame(function () {
      snapRaf = 0;
      LIVE.forEach(function (it) { snapBitmap(it.canvas); snapBitmap(it.detail); });
    });
  }
  EXT.snapPages = snapSoon;
  /* the page column re-centres when a side panel opens or closes */
  if (window.ResizeObserver) new ResizeObserver(snapSoon).observe(stage);

  function detailSoon(delay) {
    clearTimeout(detailTimer);
    detailTimer = setTimeout(updateDetails, delay == null ? 160 : delay);
  }
  function dropDetail(it) {
    if (it.detailTask) { try { it.detailTask.cancel(); } catch (e) {} it.detailTask = null; }
    if (it.detail) {
      it.detail.width = it.detail.height = 0;
      if (it.detail.parentNode) it.detail.parentNode.removeChild(it.detail);
      it.detail = null;
    }
    it.detailKey = '';
    DETAILED.delete(it);
  }
  const DETAILED = new Set();         /* pages with a detail canvas or one on the way */
  /* a bigger window shows more of the page than the detail covers */
  window.addEventListener('resize', function () { detailSoon(); });
  function updateDetails() {
    if (!S.items.length || document.body.classList.contains('zooming')) return;
    const sr = stage.getBoundingClientRect();
    const mx = sr.width * DETAIL_MARGIN, my = sr.height * DETAIL_MARGIN;
    const view = { l: sr.left - mx, t: sr.top - my, r: sr.right + mx, b: sr.bottom + my };
    /* read every position first, then write */
    const plan = [];
    /* not waiting for the page's own bitmap: after a zoom the old one stays
       up, stretched, while it is redrawn, and the detail can land first */
    LIVE.forEach(function (it) {
      if (!it.vp || !it.mounted || !it.inner || !RW.usable(it)) return;
      const v = it.vp;
      if (bitmapCap(v) >= 1) return;                   /* its bitmap will be sharp */
      const ir = it.inner.getBoundingClientRect();
      const wr = it.wrap.getBoundingClientRect();        /* the part shown, after a crop */
      const l = Math.max(view.l, wr.left, ir.left), t = Math.max(view.t, wr.top, ir.top);
      const r = Math.min(view.r, wr.right, ir.right), b = Math.min(view.b, wr.bottom, ir.bottom);
      if (r - l < 2 || b - t < 2) return;
      /* in the page's own CSS pixels, where the canvas sits */
      const x = Math.floor(l - ir.left), y = Math.floor(t - ir.top);
      const w = Math.ceil(r - ir.left) - x, h = Math.ceil(b - ir.top) - y;
      /* on screen now, without the margin: redrawn only once that leaves
         what the current detail covers */
      const sx = Math.max(sr.left, wr.left) - ir.left, sy = Math.max(sr.top, wr.top) - ir.top;
      const ex = Math.min(sr.right, wr.right) - ir.left, ey = Math.min(sr.bottom, wr.bottom) - ir.top;
      plan.push({ it: it, x: x, y: y, w: w, h: h, sx: sx, sy: sy, ex: ex, ey: ey });
    });
    const keep = new Set();
    plan.forEach(function (p) {
      const it = p.it, v = it.vp;
      keep.add(it);
      const key = v.scale + '/' + v.rotation;
      const d = it.detailRect;
      if (it.detailKey === key && d && p.sx >= d.x && p.sy >= d.y && p.ex <= d.x + d.w && p.ey <= d.y + d.h) return;
      drawDetail(it, v, key, p);
    });
    DETAILED.forEach(function (it) { if (!keep.has(it)) dropDetail(it); });
  }
  function drawDetail(it, v, key, p) {
    if (it.detailTask) { try { it.detailTask.cancel(); } catch (e) {} }
    const pw = gridPx(p.w, DPR), ph = gridPx(p.h, DPR);
    const task = RW.render(it, v, pw, ph, [DPR, 0, 0, DPR, -p.x * DPR, -p.y * DPR], false, null, true);
    it.detailTask = task;
    DETAILED.add(it);
    task.promise.then(function (bitmap) {
      if (it.detailTask !== task) { bitmap.close(); return; }
      it.detailTask = null;
      /* the zoom or the page changed while it was drawn */
      if (!it.vp || !LIVE.has(it) || it.vp.scale + '/' + it.vp.rotation !== key) { bitmap.close(); return; }
      let c = it.detail;
      if (!c) {
        c = document.createElement('canvas');
        c.className = 'detail';
        it.detail = c;
      }
      c.width = pw; c.height = ph;
      c.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0);
      bitmap.close();
      c.style.left = p.x + 'px'; c.style.top = p.y + 'px';
      c.style.width = pw / DPR + 'px'; c.style.height = ph / DPR + 'px';
      if (c.parentNode !== it.inner) it.inner.insertBefore(c, it.tl);
      it.detailKey = key;
      it.detailRect = { x: p.x, y: p.y, w: p.w, h: p.h };
      it.detailEngine = task.engine;
    }, function () {
      if (it.detailTask === task) it.detailTask = null;
    });
  }

  /* The words are laid out once per turn of the page, at 100%, in units the
     layer's --sf (its zoom) scales: a zoom changes one CSS variable instead
     of asking pdf.js for the text again and rebuilding and re-measuring every
     word. The fit to each word's width (fitTextLayer) holds at any zoom. */
  async function buildTextLayer(it, viewport) {
    setTextScale(it, viewport.scale);
    if (it.tl.firstChild && it.tlRot === viewport.rotation) {
      it.tl.style.visibility = '';
      return;
    }
    const gen = it.tlGen = (it.tlGen || 0) + 1;
    let tc;
    try { tc = await it.page.getTextContent(); } catch (e) { return; }
    if (gen !== it.tlGen || (it.vp && it.vp.rotation !== viewport.rotation)) return;   /* turned again meanwhile */
    const unit = it.page.getViewport({ scale: 1, rotation: viewport.rotation });
    const spans = [], boxes = [];
    tc.items.forEach(function (item) {
      if (!item.str || !item.str.trim()) return;
      const tx = pdfjsLib.Util.transform(unit.transform, item.transform);
      const fh = Math.hypot(tx[2], tx[3]);
      const st = tc.styles ? tc.styles[item.fontName] : null;
      let asc = fh;
      if (st && st.ascent) asc = st.ascent * fh;
      else if (st && st.descent) asc = (1 + st.descent) * fh;
      const el = document.createElement('span');
      el.textContent = item.str;
      el.style.left = 'calc(var(--sf) * ' + tx[4] + 'px)';
      el.style.top = 'calc(var(--sf) * ' + (tx[5] - asc) + 'px)';
      el.style.fontSize = 'calc(var(--sf) * ' + fh + 'px)';
      el.style.fontFamily = (st && st.fontFamily) || 'sans-serif';
      /* at 100%: multiply by the zoom for screen pixels */
      el.dataset.top = tx[5] - asc; el.dataset.asc = asc; el.dataset.fh = fh;
      el.dataset.tw = item.width;
      el.dataset.x = tx[4];
      const flat = tx[0] > 0 && Math.abs(tx[1]) < 1e-6 && Math.abs(tx[2]) < 1e-6;
      if (!flat) el.dataset.turned = '1';
      /* the file's order: search counts its matches in it */
      el.dataset.i = spans.length;
      spans.push(el);
      boxes.push({ x: tx[4], top: tx[5] - asc, w: item.width, h: fh, base: tx[5],
        horiz: flat });
    });
    /* laid out in reading order, so a drag down one column stays in it */
    const frag = document.createDocumentFragment();
    E.readingOrder(boxes).forEach(function (i) { frag.appendChild(spans[i]); });
    frag.appendChild(selectionEnd(it));
    it.tl.innerHTML = '';
    it.tl.appendChild(frag);
    it.tlRot = viewport.rotation;
    it.tl.style.visibility = '';
    /* the words are stretched to their width on the page; that needs them
       measured, so a page out of the document fits them when it comes back */
    if (it.mounted) fitTextLayer(it); else it.tlFit = true;
  }
  function setTextScale(it, s) {
    if (it.tl && it.tlScale !== s) { it.tl.style.setProperty('--sf', s); it.tlScale = s; }
  }
  function fitTextLayer(it) {
    it.tlFit = false;
    const spans = Array.from(it.tl.querySelectorAll('span'));
    const ws = spans.map(function (el) { return el.getBoundingClientRect().width; });
    const sf = it.tlScale || 1;
    spans.forEach(function (el, i) {
      const target = +el.dataset.tw * sf;
      if (ws[i] > 0 && target > 0) el.style.transform = 'scaleX(' + (target / ws[i]) + ')';
    });
  }

  /* ---- selecting the words ----
     Between words the pointer is over the layer itself, which the browser
     reads as the layer's start: the selection jumped back to the page's first
     word. While a drag selects, a blank box under the words covers the layer,
     kept just after the end being dragged (as pdf.js does), so a gap leaves
     the selection where it was. */
  function selectionEnd(it) {
    if (!it.selEnd) {
      it.selEnd = document.createElement('div');
      it.selEnd.className = 'selEnd';
    }
    return it.selEnd;
  }
  function selectingDone() {
    document.querySelectorAll('.textLayer.selecting').forEach(function (tl) { tl.classList.remove('selecting'); });
  }
  document.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || !e.target.closest) return;
    const span = e.target.closest('.textLayer > span');
    if (span) span.parentNode.classList.add('selecting');
  }, true);
  document.addEventListener('pointerup', selectingDone, true);
  document.addEventListener('pointercancel', selectingDone, true);
  window.addEventListener('blur', selectingDone);
  document.addEventListener('selectionchange', function () {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.focusNode || !document.querySelector('.textLayer.selecting')) return;
    const f = sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement;
    const span = f && f.closest ? f.closest('.textLayer > span') : null;
    if (!span) return;
    const tl = span.parentNode, end = tl.querySelector(':scope > .selEnd');
    if (!end) return;
    const range = sel.getRangeAt(0);
    const back = !sel.isCollapsed && range.startContainer === sel.focusNode && range.startOffset === sel.focusOffset;
    if (back) { if (span.previousSibling !== end) tl.insertBefore(end, span); }
    else if (span.nextSibling !== end) tl.insertBefore(end, span.nextSibling);
  });

  /* A copy gives the words as they read: the runs of text are separate boxes,
     so their text alone runs together ("line 2line 3"); the space or line
     break between two is read from where they sit on the page. */
  function offsetIn(span, node, off) {
    const r = document.createRange();
    r.setStart(span, 0);
    r.setEnd(node, off);
    return r.toString().length;
  }
  function runBox(span) {
    const d = span.dataset, top = +d.top;
    return { x: +d.x, top: top, w: +d.tw, h: +d.fh, base: top + +d.asc, horiz: !d.turned };
  }
  function selectedText() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const a = document.activeElement;
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA)$/.test(a.tagName))) return null;
    const range = sel.getRangeAt(0);
    const c = range.commonAncestorContainer;
    const el = c.nodeType === 1 ? c : c.parentElement;
    if (!el || !(el.closest('.textLayer') || el.contains(stage) || stage.contains(el))) return null;
    const pages = [];
    S.items.forEach(function (it) {
      if (!it.tl || !it.tl.firstChild || !range.intersectsNode(it.tl)) return;
      const runs = [];
      it.tl.querySelectorAll(':scope > span').forEach(function (span) {
        if (!range.intersectsNode(span)) return;
        const t = span.textContent;
        const from = span.contains(range.startContainer) ? offsetIn(span, range.startContainer, range.startOffset) : 0;
        const to = span.contains(range.endContainer) ? offsetIn(span, range.endContainer, range.endOffset) : t.length;
        if (to > from) runs.push({ text: t.slice(from, to), box: runBox(span) });
      });
      if (runs.length) pages.push(E.joinRuns(runs));
    });
    return pages.length ? pages.join('\n\n') : null;
  }
  document.addEventListener('copy', function (e) {
    const t = selectedText();
    if (t == null || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', t);
    e.preventDefault();
  });

  /* ---------------- thumbnails ----------------
     Drawn only while no page is being drawn, one at a time, nearest the
     visible part of the rail first, so they never hold up the page being
     read. A page already on screen is copied from its own bitmap, which costs
     pdf.js nothing; the rest are rendered small. Far off ones give their
     bitmap back. */
  const TQ = { want: new Set(), busy: false, gen: 0, task: null, it: null, timer: 0, lastScroll: 0, hold: 0, slow: false };
  /* A reader scrolling the pages comes first: thumbnails wait until the page
     has been still a moment, and one being drawn is called off. */
  function thumbsYield() {
    TQ.lastScroll = performance.now();
    if (TQ.task) {
      try { TQ.task.cancel(); } catch (e) {}
      if (TQ.it) TQ.want.add(TQ.it);
    }
  }
  /* Saving and searching come first too: no thumbnail starts while they run.
     Pages of heavy drawings take a second or more each, even small. */
  function thumbsPause() { TQ.hold++; thumbsYield(); }
  function thumbsResume() { TQ.hold = Math.max(0, TQ.hold - 1); TQ.lastScroll = performance.now(); pumpThumbs(); }
  const TLIVE = new Set();
  function firstThumbAt(y) {
    let lo = 0, hi = S.items.length - 1, ans = S.items.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, th = S.items[mid].thumb;
      if (th && th.offsetTop + th.offsetHeight >= y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return ans;
  }
  function drawVisibleThumbs() {
    if (rail.hidden || !S.items.length) return;
    const host = $('railPages');
    /* not laid out (another panel shows in the rail, or it is opening):
       every thumbnail reads as at the top, and all of them were mounted,
       tools and all (46,000 elements for 2,000 pages) */
    if (!host.clientHeight) return;
    const top = host.scrollTop - 500, bot = host.scrollTop + host.clientHeight + 500;
    const hold = MEM.tight() ? 1500 : 4000;
    const keepTop = host.scrollTop - hold, keepBot = host.scrollTop + host.clientHeight + hold;
    /* read every position first, then write */
    let chrome = 0;
    if (!thumbChrome) {
      TMOUNTED.forEach(function (it) {
        if (!chrome && it.thumb.isConnected && it.thumbShell.style.height) {
          chrome = it.thumb.offsetHeight - parseFloat(it.thumbShell.style.height);
        }
      });
    }
    const near = [];
    for (let i = firstThumbAt(top); i < S.items.length; i++) {
      const it = S.items[i];
      if (!it.thumb) continue;
      if (it.thumb.offsetTop > bot) break;
      /* a new file's thumbnails before the layout sizes them all stand at
         one spot, all "near": they wait for their size (relayout calls
         back). And never more than a screenful or two at once. */
      if (!it.thumb.offsetHeight) continue;
      near.push(it);
      if (near.length >= 60) break;
    }
    const drop = [], away = [];
    TLIVE.forEach(function (it) {
      const th = it.thumb;
      if (!th || !th.isConnected || th.offsetTop + th.offsetHeight < keepTop || th.offsetTop > keepBot) drop.push(it);
    });
    TMOUNTED.forEach(function (it) {
      const th = it.thumb;
      if (!th || !th.isConnected) { TMOUNTED.delete(it); return; }
      if (th.offsetTop + th.offsetHeight < keepTop || th.offsetTop > keepBot) away.push([it, th.offsetHeight]);
    });
    /* the measured chrome replaces the guess on every thumbnail still held */
    if (chrome > 0 && chrome !== thumbChrome) {
      thumbChrome = chrome;
      S.items.forEach(function (it) {
        if (!it.thumbMounted && it.thumbShell && it.thumbShell.style.height) {
          it.thumb.style.height = (parseFloat(it.thumbShell.style.height) + chrome) + 'px';
        }
      });
    }
    drop.forEach(function (it) {
      it.thumbCanvas.width = it.thumbCanvas.height = 1;
      it.thumbDone = false;
      TLIVE.delete(it);
    });
    away.forEach(function (x) { unmountThumb(x[0], x[1]); });
    near.forEach(function (it) {
      mountThumb(it);
      ensureThumbTools(it);
      if (!it.thumbDone) TQ.want.add(it);
    });
    /* first thumbnails in: measure their chrome next frame */
    if (!thumbChrome && near.length) requestAnimationFrame(drawVisibleThumbs);
    pumpThumbs();
  }
  $('railPages').addEventListener('scroll', drawVisibleThumbs);

  /* asks for a page's thumbnail; it is drawn when its turn comes. Called
     again after a mark changes: drawn again if it shows marks, or should */
  function drawThumb(it) {
    if (!it || !it.thumb) return;
    if (it.thumbDone) {
      if (!it.thumbMarked && !(S.thumbMarks && it.shapes && it.shapes.length)) return;
      it.thumbDone = false;
    }
    TQ.want.add(it);
    pumpThumbs();
  }
  function setThumbMarks(on) {
    S.thumbMarks = !!on;
    try { localStorage.setItem('adpdf.thumbMarks', S.thumbMarks ? '1' : '0'); } catch (e) { /* this time only */ }
    const box = $('thumbMarks'); if (box) box.checked = S.thumbMarks;
    S.items.forEach(drawThumb);
  }
  function pumpThumbs() {
    if (TQ.busy || !TQ.want.size || rail.hidden) return;
    if (RQ.busy || RQ.want.size || TQ.hold) return;  /* pages first: pumpRender calls back when idle */
    /* a document whose thumbnails are slow to draw waits for a longer pause */
    const quiet = TQ.slow ? 500 : 120;
    const still = performance.now() - TQ.lastScroll;
    if (still < quiet) {
      clearTimeout(TQ.timer);
      TQ.timer = setTimeout(pumpThumbs, quiet + 20 - still);
      return;
    }
    const host = $('railPages');
    const mid = host.scrollTop + host.clientHeight / 2;
    let best = null, bestGap = Infinity;
    TQ.want.forEach(function (it) {
      if (!it.thumb || !it.thumb.isConnected || it.thumbDone) { TQ.want.delete(it); return; }
      const gap = Math.abs(it.thumb.offsetTop - mid);
      if (gap < bestGap) { bestGap = gap; best = it; }
    });
    if (!best) return;
    TQ.want.delete(best);
    TQ.busy = true;
    const gen = TQ.gen;
    paintThumb(best).catch(function () {}).then(function () {
      if (gen !== TQ.gen) return;
      TQ.busy = false;
      pumpThumbs();
    });
  }

  const THUMB_RES = 0.6;
  async function paintThumb(it) {
    if (it.thumbDone) return;
    it.thumbDone = true;
    TLIVE.delete(it);      /* its bitmap is about to be cleared: see pagePreview */
    await ensurePage(it);
    const rot = it.page.rotate + it.rot;
    const v1 = it.page.getViewport({ scale: 1, rotation: rot });
    const c1 = cropRectIn(v1, it.crop);
    const shown = c1 ? c1.width : v1.width;
    const sc = 176 / shown;
    const v = it.page.getViewport({ scale: sc, rotation: rot });
    const c = cropRectIn(v, it.crop);
    /* drawn at a fraction of its size and stretched to fit: a thumbnail
       only has to say which page it is, and a smaller bitmap draws in a
       fraction of the time */
    /* ...but on a screen of 1.25x or more that read as blurry. Drawn at the
       screen's density instead (2x at most); low-memory mode keeps the small
       one. */
    const tk = MEM.tight() ? THUMB_RES : Math.min(DPR, 2);
    const vr = it.page.getViewport({ scale: sc * tk, rotation: rot });
    /* the marks first, as a picture: the page drawn from the screen's
       bitmap then goes in with them at once, without a blank frame */
    if (S.thumbMarks && it.shapes && it.shapes.length) await textArtReady(it, vr);
    const marks = S.thumbMarks && it.shapes && it.shapes.length ? annoSvg(it, vr, false) : null;
    const marksImg = marks ? await svgImage(marks) : null;
    it.thumbMarked = !!marksImg;
    const addMarks = function () {
      if (marksImg) ctx.drawImage(marksImg, 0, 0, it.thumbCanvas.width, it.thumbCanvas.height);
    };
    it.thumbCanvas.width = Math.max(1, Math.round(Math.floor(v.width) * tk));
    it.thumbCanvas.height = Math.max(1, Math.round(Math.floor(v.height) * tk));
    it.thumbCanvas.style.width = it.thumbCanvas.width / tk + 'px';
    it.thumbCanvas.style.height = it.thumbCanvas.height / tk + 'px';
    it.thumbCanvas.style.left = (c ? -c.left : 0) + 'px';
    it.thumbCanvas.style.top = (c ? -c.top : 0) + 'px';
    it.thumbShell.style.height = Math.floor(c ? c.height : v.height) + 'px';
    const ctx = it.thumbCanvas.getContext('2d');
    /* the page is on screen, sharp and turned the same way: shrink its bitmap */
    if (it.rendered && !it.task && it.canvas && it.canvas.width > 1 && it.vp &&
        it.vp.rotation === v.rotation) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(it.canvas, 0, 0, it.thumbCanvas.width, it.thumbCanvas.height);
      addMarks();
      TLIVE.add(it);
      return;
    }
    let inWorker = RW.usable(it);
    const t0 = performance.now();
    for (;;) {
      const task = inWorker
        /* a page not on screen will not be drawn again soon: free it after */
        ? RW.render(it, vr, it.thumbCanvas.width, it.thumbCanvas.height, null, !it.rendered)
        : it.page.render({ canvasContext: ctx, viewport: vr });
      TQ.task = task; TQ.it = it;
      try {
        const bitmap = await task.promise;
        if (bitmap) { ctx.drawImage(bitmap, 0, 0); bitmap.close(); }
        addMarks();
        TLIVE.add(it);
        if (performance.now() - t0 > 300) TQ.slow = true;
      } catch (e) {
        /* the worker could not draw it: draw it here */
        if (inWorker && e && e.name === 'RenderWorkerError' && TQ.task === task) { inWorker = false; continue; }
        it.thumbDone = false;
      } finally { if (TQ.task === task) { TQ.task = null; TQ.it = null; } }
      break;
    }
  }

  /* A page as a small canvas of its own, cropped, for a view that shows pages
     apart from the rail (the Organize grid). The rail may not be drawing this
     page: it may be closed, or the page far along it. A bitmap already drawn,
     the rail's or the page's, is copied, which costs pdf.js nothing; the rest
     are rendered. boxW, boxH: the space it has to fit. */
  async function pagePreview(it, boxW, boxH) {
    await ensurePage(it);
    const rot = it.page.rotate + it.rot;
    const v1 = it.page.getViewport({ scale: 1, rotation: rot });
    const c1 = cropRectIn(v1, it.crop);
    const k = MEM.tight() ? THUMB_RES : Math.min(DPR, 2);
    const sc = k * Math.min(boxW / (c1 ? c1.width : v1.width), boxH / (c1 ? c1.height : v1.height));
    const v = it.page.getViewport({ scale: sc, rotation: rot });
    const c = cropRectIn(v, it.crop);
    const full = document.createElement('canvas');
    full.width = Math.max(1, Math.floor(v.width));
    full.height = Math.max(1, Math.floor(v.height));
    const ctx = full.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    if (it.thumbDone && TLIVE.has(it) && it.thumbCanvas.width > 1) {
      ctx.drawImage(it.thumbCanvas, 0, 0, full.width, full.height);
    } else {
      if (it.rendered && !it.task && it.canvas && it.canvas.width > 1 && it.vp && it.vp.rotation === v.rotation) {
        ctx.drawImage(it.canvas, 0, 0, full.width, full.height);
      } else {
        await drawPageInto(it, v, ctx);
      }
      if (S.thumbMarks && it.shapes && it.shapes.length) {
        await textArtReady(it, v);
        ctx.drawImage(await svgImage(annoSvg(it, v, false)), 0, 0, full.width, full.height);
      }
    }
    if (!c) return full;
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(c.width));
    out.height = Math.max(1, Math.round(c.height));
    out.getContext('2d').drawImage(full, -c.left, -c.top);
    return out;
  }

  /* ---------------- shapes ---------------- */
  function drawShapes(it, ghost) {
    /* dimensions held to the geometry they measure follow it (engine
       dimension.ts): whatever just moved, resized or turned, they are
       brought back onto it before anything is drawn */
    if (it.shapes && it.shapes.length) E.resolveDims(it.shapes);
    if (!it.anno) return;
    while (it.anno.firstChild) it.anno.removeChild(it.anno.firstChild);
    const vp = it.vp;
    if (!vp) return;
    it.shapes.forEach(function (s, idx) {
      const el = shapeEl(it, s, vp, idx);
      if (s.hide) el.style.display = 'none';
      it.anno.appendChild(el);
    });
    if (ghost) it.anno.appendChild(shapeEl(it, ghost, vp, -1));
    /* the text being typed into has its editor's own frame round it, as in
       Illustrator: no selection box or grips of the mark's as well (they
       would only frame the first letters, its text being hidden meanwhile) */
    const typing = S.editing && S.editing.it === it && S.editing.idx >= 0 && S.sel && S.sel.i === S.editing.idx;
    if (!ghost && !typing && S.tool === 'select' && S.sel && S.sel.it === it) {
      const list = selList();
      if (list.length > 1) {
        /* a group: one frame round the whole thing first, as its own drag
           handle — the gap between two members had nothing to grab before,
           so a group only moved together if the drag happened to start
           right on one of them — then a dashed box round each member on
           top of it, no grips, since you resize a group's marks one at a
           time */
        let ux1 = Infinity, uy1 = Infinity, ux2 = -Infinity, uy2 = -Infinity;
        list.forEach(function (i) {
          const el = it.anno.children[i];
          if (!el || !el.getBBox) return;
          let b;
          try { b = el.getBBox(); } catch (e) { return; }
          ux1 = Math.min(ux1, b.x); uy1 = Math.min(uy1, b.y);
          ux2 = Math.max(ux2, b.x + b.width); uy2 = Math.max(uy2, b.y + b.height);
        });
        /* the members' own elements, read before anything is added in
           front of them and shifts the indexes */
        const members = list.map(function (i) { return { i: i, el: it.anno.children[i] }; });
        if (ux2 > ux1) {
          const frame = document.createElementNS(SVGNS, 'rect');
          frame.setAttribute('class', 'multi-frame');
          frame.setAttribute('x', ux1); frame.setAttribute('y', uy1);
          frame.setAttribute('width', ux2 - ux1); frame.setAttribute('height', uy2 - uy1);
          frame.addEventListener('pointerdown', function (e) { beginDrag(it, S.sel.i, e, 'move'); });
          /* under every mark (first child, SVG's own paint order), so one
             still catches its own click first — Ctrl+click to drop it out
             of the group included — and the frame only ever answers for
             the gap between members, where nothing else is there to */
          it.anno.insertBefore(frame, it.anno.firstChild);
        }
        /* As Illustrator shows a selection of several objects: each one's
           own outline traced in blue with a dot at its centre, and one
           bounding box round them all with eight square grips that scale
           the whole selection together. */
        const over = document.createElementNS(SVGNS, 'g');
        over.setAttribute('class', 'msel');
        members.forEach(function (m) {
          const el = m.el, sh = it.shapes[m.i];
          if (!el || !el.getBBox || !sh) return;
          let b;
          try { b = el.getBBox(); } catch (e) { return; }
          /* a drawn line or shape: its own path, in blue; text, a picture
             or anything else without a line to trace: the box round it */
          const traced = sh.t !== 'text' && !el.querySelector('foreignObject, image, text');
          if (traced) {
            const c = el.cloneNode(true);
            c.removeAttribute('id');
            c.setAttribute('class', 'mtrace');
            c.style.display = '';
            over.appendChild(c);
          } else {
            const r = document.createElementNS(SVGNS, 'rect');
            r.setAttribute('class', 'mtrace-box');
            r.setAttribute('x', b.x); r.setAttribute('y', b.y);
            r.setAttribute('width', b.width); r.setAttribute('height', b.height);
            over.appendChild(r);
          }
          const dot = document.createElementNS(SVGNS, 'rect');
          dot.setAttribute('class', 'mcenter');
          dot.setAttribute('x', b.x + b.width / 2 - 3); dot.setAttribute('y', b.y + b.height / 2 - 3);
          dot.setAttribute('width', 6); dot.setAttribute('height', 6);
          over.appendChild(dot);
        });
        it.anno.appendChild(over);
        it.anno.appendChild(groupHandlesEl(it, vp, list));
      } else {
        const sel = it.shapes[S.sel.i];
        if (sel && sel.t !== 'pin') {
          const el = it.anno.children[S.sel.i];
          if (el && el.classList) el.classList.add('picked');      /* the move cursor */
          it.anno.appendChild(handlesEl(it, sel, vp, S.sel.i));
        }
      }
    }
    /* a mark further out than the pasteboard reaches: more of it */
    if (!ghost && S.board) boardLater(it);
    /* what a module draws over the marks (the Rotate tool's pivot, js/rotate.js) */
    if (!ghost) EXT.afterDraw.forEach(function (fn) { try { fn(it); } catch (e) { console.error('[afterDraw]', e); } });
  }

  /* ---- a closed shape's fill: a colour, or a gradient (engine gradient.ts)
     drawn as an SVG gradient over the same steps the saved PDF blends
     through, so the two agree. The gradient's <defs> go first in the mark's
     own group: the marks layer keeps one child per mark. ---- */
  let gradSeq = 0;
  function gradCss(g) {
    /* a freeform gradient as a swatch: a soft spot of each point's colour where it is */
    if (g && g.k === 'freeform') {
      const pts = E.freePoints(g);
      return pts.map(function (q) {
        return 'radial-gradient(circle at ' + Math.round(q.p[0] * 100) + '% ' + Math.round((1 - q.p[1]) * 100) + '%, ' +
          q.c + ' 0, ' + q.c + '00 ' + Math.round(40 + q.s * 60) + '%)';
      }).join(',') + ',' + pts[0].c;
    }
    /* the gradient as CSS, left to right, for a swatch */
    return 'linear-gradient(90deg,' + E.gradRamp(g).map(function (r) {
      return 'rgba(' + Math.round(r.rgb[0] * 255) + ',' + Math.round(r.rgb[1] * 255) + ',' + Math.round(r.rgb[2] * 255) + ',' +
        (Math.round(r.o * 1000) / 1000) + ') ' + (Math.round(r.p * 10000) / 100) + '%';
    }).join(',') + ')';
  }
  function paintFill(g, el, s, vp, op) {
    if (!s.fill) return;
    if (!s.grad) {
      el.style.fill = s.fill;
      el.style.fillOpacity = op == null ? shOp(s) : op;
      return;
    }
    const grad = s.grad, ends = E.gradEnds(s, grad);
    const a = vp.convertToViewportPoint(ends[0][0], ends[0][1]);
    const b = vp.convertToViewportPoint(ends[1][0], ends[1][1]);
    const radial = grad.k === 'radial';
    const id = 'adgr' + (++gradSeq);
    const defs = document.createElementNS(SVGNS, 'defs');
    if (grad.k === 'freeform') {
      /* freeform: the blend the engine works out (freeColourAt, which the
         saved PDF's mesh reads too), drawn as a small picture over the
         shape's box, the shape's own outline cutting it */
      const pic = freePicture(s, grad, vp);
      const pat = document.createElementNS(SVGNS, 'pattern');
      pat.setAttribute('id', id);
      pat.setAttribute('patternUnits', 'userSpaceOnUse');
      ['x', 'y', 'width', 'height'].forEach(function (k, i) { pat.setAttribute(k, pic.box[i]); });
      const im = document.createElementNS(SVGNS, 'image');
      im.setAttribute('href', pic.url);
      /* inside the tile, which starts at the box's corner */
      im.setAttribute('x', 0); im.setAttribute('y', 0);
      im.setAttribute('width', pic.box[2]); im.setAttribute('height', pic.box[3]);
      im.setAttribute('preserveAspectRatio', 'none');
      pat.appendChild(im);
      defs.appendChild(pat);
      g.insertBefore(defs, g.firstChild);
      el.style.fill = 'url(#' + id + ')';
      el.style.fillOpacity = op == null ? shOp(s) : op;
      return;
    }
    /* an elliptical radial, or one with its focal point moved: drawn in its
       own frame (engine radialFrame), the unit circle laid on the page by a
       matrix, as the saved PDF paints it */
    const framed = radial && (grad.fp || (grad.ar != null && Math.abs(E.radialAspect(grad) - 1) > 1e-6));
    const gr = document.createElementNS(SVGNS, radial ? 'radialGradient' : 'linearGradient');
    gr.setAttribute('id', id);
    gr.setAttribute('gradientUnits', 'userSpaceOnUse');
    if (framed) {
      const R = E.radialFrame(s, grad), F = E.radialFocal(s, grad);
      const c = vp.convertToViewportPoint(R.c[0], R.c[1]);
      const u = vp.convertToViewportPoint(R.c[0] + R.u[0], R.c[1] + R.u[1]);
      const v = vp.convertToViewportPoint(R.c[0] + R.v[0], R.c[1] + R.v[1]);
      gr.setAttribute('cx', 0); gr.setAttribute('cy', 0); gr.setAttribute('r', 1);
      gr.setAttribute('fx', F[0]); gr.setAttribute('fy', F[1]);
      gr.setAttribute('gradientTransform', 'matrix(' + [u[0] - c[0], u[1] - c[1], v[0] - c[0], v[1] - c[1], c[0], c[1]].join(' ') + ')');
    } else if (radial) {
      gr.setAttribute('cx', a[0]); gr.setAttribute('cy', a[1]);
      gr.setAttribute('r', Math.max(0.01, Math.hypot(b[0] - a[0], b[1] - a[1])));
    } else {
      gr.setAttribute('x1', a[0]); gr.setAttribute('y1', a[1]);
      gr.setAttribute('x2', b[0]); gr.setAttribute('y2', b[1]);
    }
    E.gradRamp(grad).forEach(function (r) {
      const st = document.createElementNS(SVGNS, 'stop');
      st.setAttribute('offset', r.p);
      st.setAttribute('stop-color', 'rgb(' + Math.round(r.rgb[0] * 255) + ',' + Math.round(r.rgb[1] * 255) + ',' + Math.round(r.rgb[2] * 255) + ')');
      st.setAttribute('stop-opacity', r.o);
      gr.appendChild(st);
    });
    defs.appendChild(gr);
    g.insertBefore(defs, g.firstChild);
    el.style.fill = 'url(#' + id + ')';
    el.style.fillOpacity = op == null ? shOp(s) : op;
  }

  /* A freeform gradient's picture: the shape's box as it shows on screen,
     each cell the colour the engine gives there, at most 160 cells a side
     (the browser smooths it up). Kept, a few dozen at a time, until the
     gradient, the shape or the zoom changes. */
  const FREE_PICS = new Map();
  function freePicture(s, grad, vp) {
    const f = E.gradFrame(s);
    const corners = [[f.x1, f.y1], [f.x2, f.y1], [f.x2, f.y2], [f.x1, f.y2]].map(function (q) {
      const p = f.r ? rotPt(q, f.c, f.r) : q;
      return vp.convertToViewportPoint(p[0], p[1]);
    });
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    corners.forEach(function (v) { x1 = Math.min(x1, v[0]); y1 = Math.min(y1, v[1]); x2 = Math.max(x2, v[0]); y2 = Math.max(y2, v[1]); });
    const bw = Math.max(1, x2 - x1), bh = Math.max(1, y2 - y1);
    const key = JSON.stringify([grad.pts, f, vp.scale, vp.rotation, Math.round(x1), Math.round(y1)]);
    const hit = FREE_PICS.get(key);
    if (hit) return hit;
    const k = Math.min(1, 160 / Math.max(bw, bh));
    const W = Math.max(2, Math.round(bw * k)), H = Math.max(2, Math.round(bh * k));
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(W, H), d = img.data;
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const q = vp.convertToPdfPoint(x1 + (i + 0.5) * bw / W, y1 + (j + 0.5) * bh / H);
        const c = E.freeColourAt(s, grad, q), o = (j * W + i) * 4;
        d[o] = Math.round(c.rgb[0] * 255); d[o + 1] = Math.round(c.rgb[1] * 255);
        d[o + 2] = Math.round(c.rgb[2] * 255); d[o + 3] = Math.round(c.o * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    const pic = { url: cv.toDataURL('image/png'), box: [x1, y1, bw, bh] };
    if (FREE_PICS.size > 48) FREE_PICS.delete(FREE_PICS.keys().next().value);
    FREE_PICS.set(key, pic);
    return pic;
  }

  /* a mark on screen, faded as a whole by its layer's opacity (s.lo, kept
     on each member by js/layers.js), the way the saved PDF fades it */
  function shapeEl(it, s, vp, idx) {
    const el = markEl(it, s, vp, idx);
    if (el && el.style && s.lo != null && s.lo < 1) el.style.opacity = Math.max(0, s.lo);
    return el;
  }
  function markEl(it, s, vp, idx) {
    if (s.t === 'text') return textEl(it, s, vp, idx);
    if (s.t === 'pin') return pinEl(it, s, vp, idx);
    if (EXT.shapeRenderers[s.t]) return EXT.shapeRenderers[s.t](it, s, vp, idx);
    const a = vp.convertToViewportPoint(s.a[0], s.a[1]);
    const b = vp.convertToViewportPoint(s.b[0], s.b[1]);
    const sw = Math.max(0.6, s.w * S.scale);
    const g = document.createElementNS(SVGNS, 'g');
    const selected = S.sel && S.sel.it === it && S.sel.i === idx;

    /* inline styles, because the sheet's .sh rule would win over attributes */
    function stroke(el, noDash) {
      el.setAttribute('class', 'sh');
      el.style.stroke = s.nos ? 'none' : s.c;
      el.style.strokeWidth = sw;
      el.style.strokeOpacity = shOp(s);
      el.style.strokeLinecap = CAP_CSS[shCap(s)];
      el.style.strokeLinejoin = JOIN_CSS[shJoin(s)];
      const da = noDash ? null : dashOf(s, sw);
      el.style.strokeDasharray = da ? da.join(' ') : 'none';
      if (idx >= 0) el.addEventListener('pointerdown', function (e) {
        beginDrag(it, idx, e, 'move');
      });
      return el;
    }

    const aligned = s.t === 'rect' && (s.sa === 'in' || s.sa === 'out') && !s.nos && s.w > 0;
    if (s.t === 'rect' && (aligned || E.rectRounded(s))) {
      /* rounded corners, or the stroke aligned inside or outside: the same
         Bézier outline the saved PDF draws (engine rect.ts). The page's turn
         and zoom are an affine map, which keeps every arc exact on screen. */
      const fillEl = rectPathEl(s, vp);
      stroke(fillEl);
      fillEl.style.fill = 'none';
      if (aligned) fillEl.style.stroke = 'none';
      g.appendChild(fillEl);
      paintFill(g, fillEl, s, vp);
      if (s.fill || s.nos) fillEl.style.pointerEvents = 'all';
      if (aligned) {
        const line = rectPathEl(E.strokeRect(s), vp);
        stroke(line);
        line.style.fill = 'none';
        g.appendChild(line);
      }
    } else if (s.t === 'rect') {
      const q = rectCorners(s).map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
      const r = document.createElementNS(SVGNS, 'polygon');
      r.setAttribute('points', vpts(q));
      stroke(r);
      r.style.fill = 'none';
      g.appendChild(r);
      paintFill(g, r, s, vp);
      if (s.fill) r.style.pointerEvents = 'all';        /* a filled box is grabbable anywhere */
    } else {
      const l = document.createElementNS(SVGNS, 'line');
      l.setAttribute('x1', a[0]); l.setAttribute('y1', a[1]);
      l.setAttribute('x2', b[0]); l.setAttribute('y2', b[1]);
      g.appendChild(stroke(l));
      if (s.t === 'arrow') {
        const h = arrowHead(a[0], a[1], b[0], b[1], sw);
        const p = document.createElementNS(SVGNS, 'polyline');
        p.setAttribute('points', h[0][0] + ',' + h[0][1] + ' ' + b[0] + ',' + b[1] + ' ' + h[1][0] + ',' + h[1][1]);
        g.appendChild(stroke(p, true));
      }
    }
    return g;
  }

  /** A rectangle's outline (E.rectBezier: square or rounded corners, turned)
      as an SVG path on the page as shown. */
  function rectPathEl(s, vp) {
    const P = E.rectBezier(s).map(function (q) { return vp.convertToViewportPoint(q[0], q[1]); });
    let d = 'M' + P[0][0] + ' ' + P[0][1];
    for (let i = 1; i + 2 < P.length; i += 3) {
      d += 'C' + P[i][0] + ' ' + P[i][1] + ' ' + P[i + 1][0] + ' ' + P[i + 1][1] + ' ' + P[i + 2][0] + ' ' + P[i + 2][1];
    }
    const el = document.createElementNS(SVGNS, 'path');
    el.setAttribute('d', d + 'Z');
    return el;
  }

  /* direction of a PDF-space ray once mapped into the viewport (handles page rotation) */
  function dirAngle(vp, x, y, deg) {
    const t = (deg || 0) * Math.PI / 180;
    const o = vp.convertToViewportPoint(x, y);
    const u = vp.convertToViewportPoint(x + 10 * Math.cos(t), y + 10 * Math.sin(t));
    return Math.atan2(u[1] - o[1], u[0] - o[0]) * 180 / Math.PI;
  }
  function baseAngle(vp, x, y) { return dirAngle(vp, x, y, 0); }

  /* ---- mark geometry: every mark is stored in PDF points, so move, resize and
     rotate all happen in PDF space and the screen, the JPGs and the PDF agree ---- */
  function rotPt(p, c, deg) { return E.rotPt(p, c, deg); }
  function boxOf(s) { return E.boxOf(s); }
  function shapeMid(s) { return E.shapeMid(s); }
  /* Marks that are not two points — a highlight's quads, a pen stroke's
     points, a sticky note's one corner — still have a box around them, which
     is what moving and scaling them works from. */
  function markPts(s) {
    if (s.quads) {
      const out = [];
      s.quads.forEach(function (q) { out.push([q[0], q[1]], [q[2], q[3]]); });
      return out;
    }
    if (s.pts && !s.a) return s.pts;
    if (s.a && isPt(s.b)) return [s.a, s.b];
    return s.a ? [s.a] : [];
  }
  function markBox(s) {
    const P = markPts(s);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    P.forEach(function (p) {
      x1 = Math.min(x1, p[0]); y1 = Math.min(y1, p[1]);
      x2 = Math.max(x2, p[0]); y2 = Math.max(y2, p[1]);
    });
    return P.length ? { x1: x1, y1: y1, x2: x2, y2: y2 } : { x1: 0, y1: 0, x2: 0, y2: 0 };
  }
  function twoPoint(s) { return !!(s.a && isPt(s.b) && !s.quads && !(s.pts && !s.a)); }
  /* b is a mark's second point, except on text, where it means bold */
  function isPt(v) { return Array.isArray(v); }
  /* the four corners of a box, turned by its own rotation */
  function rectCorners(s) { return E.rectCorners(s); }
  /* text turns about its own anchor, which is also where pdf-lib turns it */
  function rotCenter(s) {
    if (s.t === 'text' || twoPoint(s)) return E.rotCenter(s);
    const b = markBox(s);
    return [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
  }
  /* a text mark's box as four PDF corners, turned with it */
  function textCorners(s) {
    const r = textRect(s), c = rotCenter(s);
    const q = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
    return s.r ? q.map(function (p) { return rotPt(p, c, s.r); }) : q;
  }
  /* the un-turned footprint of a text mark, in PDF points */
  function textRect(s) { return E.textRect(s, textWidth); }
  /* that footprint as four viewport points, turned */
  function textQuad(s, vp) {
    const r = textRect(s), c = rotCenter(s);
    const q = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
    return (s.r ? q.map(function (p) { return rotPt(p, c, s.r); }) : q)
      .map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
  }
  /* baseline origin of one line of a text mark, turned with the rest.
     lineWidth is that one line's own width — needed to offset centre- and
     right-aligned lines off the box's left edge, which is s.a[0] itself. */
  function lineOrigin(s, li, lineWidth) { return E.lineOrigin(s, li, lineWidth, textWidth); }
  function vpts(q) { return q.map(function (p) { return p[0] + ',' + p[1]; }).join(' '); }

  /** The dashed frame an area text drag draws, from a to b (viewport
      points); kept as one element moved as the drag goes. */
  function frameGhost(it, a, b, fr) {
    if (!fr) {
      const el = document.createElementNS(SVGNS, 'rect');
      el.setAttribute('class', 'txframe');
      it.anno.appendChild(el);
      fr = { el: el };
    }
    fr.left = Math.min(a[0], b[0]); fr.top = Math.min(a[1], b[1]);
    fr.width = Math.abs(b[0] - a[0]); fr.height = Math.abs(b[1] - a[1]);
    fr.el.setAttribute('x', fr.left); fr.el.setAttribute('y', fr.top);
    fr.el.setAttribute('width', fr.width); fr.el.setAttribute('height', fr.height);
    if (fr.el.parentNode !== it.anno) it.anno.appendChild(fr.el);
    return fr;
  }

  function textEl(it, s, vp, idx) {
    const g = document.createElementNS(SVGNS, 'g');
    const selected = S.sel && S.sel.it === it && S.sel.i === idx;
    const ang = dirAngle(vp, s.a[0], s.a[1], s.r || 0);
    /* area text: wrapped in its frame (engine layoutText), as the PDF has it */
    const laid = s.aw && s.ah ? E.layoutText(s, textWidth) : null;
    if (laid) s = laid;

    function clicker(el) {
      if (idx >= 0) {
        el.addEventListener('pointerdown', function (e) {
          beginDrag(it, idx, e, 'move');
        });
        el.addEventListener('click', function (e) {
          if (S.tool !== 'text') return;
          e.stopPropagation();
          openEditor(it, null, idx);
        });
        /* a double-click opens it for editing from Select too, the way any
           other editor treats a text box — no need to pick up the Text tool
           first just to fix a typo */
        el.addEventListener('dblclick', function (e) {
          if (S.tool !== 'select') return;
          e.stopPropagation();
          openEditor(it, null, idx, true);
        });
      }
      return el;
    }

    if (s.bg) {
      const r = document.createElementNS(SVGNS, 'polygon');
      r.setAttribute('class', 'txbg');
      r.setAttribute('points', vpts(textQuad(s, vp)));
      r.setAttribute('fill', s.bg);
      r.style.fillOpacity = s.bgOp == null ? 1 : s.bgOp;
      g.appendChild(clicker(r));
    }
    if (s.patch) {
      const r = document.createElementNS(SVGNS, 'polygon');
      r.setAttribute('class', 'patch');
      r.setAttribute('points', vpts(textQuad(s, vp)));
      r.setAttribute('fill', s.patch.c);
      g.appendChild(clicker(r));
    }

    /* a module may draw the text itself (Edit Object: in the page's own
       font, as pdf.js draws it); the text below until it has */
    /* not the text open in the editor: the editor shows it, and the box is
       see-through, so a second copy under it would read doubled */
    const open = S.editing && S.editing.it === it && S.editing.idx === idx && idx >= 0;
    const art = !open && EXT.textArt ? EXT.textArt(it, s, vp) : null;
    if (art) g.appendChild(clicker(art));
    const lines = art || open ? [] : String(s.text).split('\n');
    lines.forEach(function (line, li) {
      if (!line) return;
      const w = E.lineWidth(s, li, textWidth);
      const lo = lineOrigin(s, li, w);
      const pt = vp.convertToViewportPoint(lo[0], lo[1]);
      /* tracking, and justify all: the space after each character but the
         last, the same the saved PDF puts there (engine charSpacing) */
      const cs = E.charSpacing(s, li, textWidth);
      /* a piece at a time: part of the text can be bold, coloured or
         underlined on its own, as a selection in Word is */
      let dx = 0;
      E.lineSpans(s, li).forEach(function (sp) {
        const ps = sp.s;
        const pw = textWidth(ps, sp.text);
        const nch = Array.from(sp.text).length;
        const t = document.createElementNS(SVGNS, 'text');
        t.setAttribute('class', 'tx');
        t.setAttribute('x', pt[0] + dx * S.scale); t.setAttribute('y', pt[1]);
        t.setAttribute('fill', ps.c);
        t.style.fillOpacity = shOp(s);
        t.setAttribute('font-size', ps.size * S.scale);
        t.setAttribute('font-family', CSS_FONT[ps.f] || CSS_FONT[s.f]);
        if (ps.b) t.setAttribute('font-weight', 'bold');
        if (ps.i) t.setAttribute('font-style', 'italic');
        if (ps.u || ps.k) t.style.textDecoration = textDecoLine(ps);
        if (ang) t.setAttribute('transform', 'rotate(' + ang + ',' + pt[0] + ',' + pt[1] + ')');
        if (pw && cs && nch > 1) {
          /* spaced out: the glyphs keep their shape, the gaps widen */
          t.setAttribute('textLength', (pw + cs * (nch - 1)) * S.scale); t.setAttribute('lengthAdjust', 'spacing');
        } else if (pw) { t.setAttribute('textLength', pw * S.scale); t.setAttribute('lengthAdjust', 'spacingAndGlyphs'); }
        t.textContent = sp.text;
        g.appendChild(clicker(t));
        dx += (pw || sp.text.length * ps.size * 0.5) + cs * nch;
      });
    });

    if (selected && !open && S.tool !== 'select') {
      const h = document.createElementNS(SVGNS, 'polygon');
      h.setAttribute('class', 'halo');
      h.setAttribute('points', vpts(textQuad(s, vp)));
      g.appendChild(h);
    }
    /* area text with more than its frame holds: Illustrator's red plus at the
       frame's foot, the rest hidden until the frame is made bigger */
    if (laid && laid.ovf && !open) {
      const c = textCorners(s)[1], v = vp.convertToViewportPoint(c[0], c[1]);
      const m = document.createElementNS(SVGNS, 'g');
      m.setAttribute('class', 'txovf');
      m.innerHTML = '<title>More text than the frame holds: click to make the frame fit it (Auto Size)</title>' +
        '<rect x="' + (v[0] - 12) + '" y="' + (v[1] - 3) + '" width="9" height="9"/>' +
        '<path d="M' + (v[0] - 7.5) + ' ' + (v[1] - 1) + 'v5M' + (v[0] - 10) + ' ' + (v[1] + 1.5) + 'h5"/>';
      if (idx >= 0) {
        m.style.cursor = 'pointer';
        m.addEventListener('pointerdown', function (e) { e.stopPropagation(); e.preventDefault(); });
        m.addEventListener('click', function (e) {
          e.stopPropagation();
          const sh = it.shapes[idx];
          if (!sh || sh.locked) return;
          snapshot();
          sh.fit = true;
          drawShapes(it); drawThumb(it); updateMeta();
          toast('Auto Size on: the frame fits its text');
        });
      }
      g.appendChild(m);
    }
    return g;
  }

  /* viewport-space bounds of a text item — the box around it however it is turned */
  function textBox(s, vp) {
    const q = textQuad(s, vp);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    q.forEach(function (p) {
      x1 = Math.min(x1, p[0]); y1 = Math.min(y1, p[1]);
      x2 = Math.max(x2, p[0]); y2 = Math.max(y2, p[1]);
    });
    return { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
  }

  /* ---------------- moving, resizing and turning a mark ---------------- */
  /* Marks live in PDF points, so one transform here is enough: the page, the
     JPG export and the vector PDF all read the same numbers back. */
  let dragOn = null;

  function annoPt(it, e) {
    const r = it.anno.getBoundingClientRect();
    return it.vp.convertToPdfPoint(e.clientX - r.left, e.clientY - r.top);
  }
  /* ---- multi-selection ----
     S.sel stays the one mark last touched; S.multi adds the rest of a group on
     the same page: {it, idx: [...], n}. The group only counts while it still
     matches — same page, same number of marks, and S.sel one of them — so any
     code that simply sets S.sel to a single mark ends a group without having
     to know groups exist. */
  const NOT_SELECTABLE = { pin: 1, wm: 1, hf: 1, bates: 1, ocr: 1 };
  function selList() {
    if (!S.sel || !S.sel.it) return [];
    const m = S.multi;
    if (m && m.it === S.sel.it && m.n === S.sel.it.shapes.length && m.idx.indexOf(S.sel.i) >= 0) {
      return m.idx.slice();
    }
    return [S.sel.i];
  }
  function setGroup(it, idx) {
    idx = idx.filter(function (i, k) {
      const s = it.shapes[i];
      return s && !NOT_SELECTABLE[s.t] && !s.wp && !s.locked && !s.hide && idx.indexOf(i) === k;
    });
    if (!idx.length) { S.sel = null; S.multi = null; return; }
    S.sel = { it: it, i: idx[idx.length - 1] };
    S.multi = idx.length > 1 ? { it: it, idx: idx, n: it.shapes.length } : null;
  }
  /* the selected marks moved by an arrow key, `step` points on the page as
     it is seen (turned with it); a run of presses is one undo */
  let nudgedAt = 0, nudgeTop = null;
  /* the Keyboard Increment, as Illustrator's preference: how far one press
     of an arrow moves the selection, in points (Shift: ten of them) */
  let nudgePt = 1;
  try { const v = parseFloat(localStorage.getItem('adpdf.nudge')); if (v > 0 && v < 10000) nudgePt = v; } catch (e) { /* 1 pt */ }
  function nudgeIncrement(v) {
    if (v == null) return nudgePt;
    if (!(v > 0) || !isFinite(v)) return nudgePt;
    nudgePt = Math.round(v * 1e6) / 1e6;
    try { localStorage.setItem('adpdf.nudge', String(nudgePt)); } catch (e) { /* this session only */ }
    return nudgePt;
  }
  /* copy: Alt held, as in Illustrator, a copy of the selection stays behind
     at each press and the selection moves on (one undo each) */
  function nudgeSelected(key, step, copy) {
    const it = S.sel.it, vp = it.vp;
    const idx = selList().filter(function (i) { return it.shapes[i] && !NOT_SELECTABLE[it.shapes[i].t] && !it.shapes[i].locked; });
    if (!idx.length || !vp) return;
    step = step * nudgePt;
    if (copy) {
      snapshot();
      nudgedAt = Date.now();                        /* this press's own undo step, taken just now */
      nudgeTop = S.undo[S.undo.length - 1];
      copiesUnder(it, idx.map(function (i) { return { i: i, s0: copyShape(it.shapes[i]) }; }));
      nudgeSelected(key, step / nudgePt, false);
      nudgedAt = 0;                                 /* the next press is its own step */
      return;
    }
    const dx = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
    const dy = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0;
    /* the screen's direction in page points, whatever the page's turn */
    const o0 = vp.convertToPdfPoint(0, 0), o1 = vp.convertToPdfPoint(dx * vp.scale, dy * vp.scale);
    /* exact steps: the conversion's last-digit noise would build up */
    const r6 = function (n) { return Math.round(n * 1e6) / 1e6; };
    const mx = r6((o1[0] - o0[0]) * step), my = r6((o1[1] - o0[1]) * step);
    /* a run goes on only while its own undo step is still the last one:
       an undo, or any other change, in between starts a new step */
    if (Date.now() - nudgedAt > 800 || S.undo[S.undo.length - 1] !== nudgeTop) snapshot();
    nudgedAt = Date.now();
    nudgeTop = S.undo[S.undo.length - 1];
    idx.forEach(function (i) {
      const s = it.shapes[i];
      moveShape(s, JSON.parse(JSON.stringify(s)), mx, my);
    });
    drawShapes(it);
    drawThumb(it);
    updateMeta();
    syncMarkPop();
  }
  /* ---------------- smart guides, while a mark is being moved ----------------
     Illustrator's own: dragging a mark (or a selected group, as one) compares
     its left/right/centre and top/bottom/middle against every other mark's on
     the same page. Landing within GUIDE_TOL snaps the move to line up with
     the closest one exactly, on each axis separately, and a line is drawn
     through the match — a vertical one for a left/right/centre-x hit, a
     horizontal one for a top/bottom/centre-y hit. */
  const GUIDE_TOL = 6;                    /* px, however the page is zoomed */
  let sgSvg = null, sgV = null, sgH = null;
  function ensureSmartGuide() {
    if (sgSvg) return;
    sgSvg = document.createElementNS(SVGNS, 'svg');
    sgSvg.setAttribute('class', 'smartguide');
    sgSvg.setAttribute('aria-hidden', 'true');
    /* an SVG element: style.display, not .hidden — js/draw.js's own object-
       snap guide learned the hard way that .hidden never reflects to the
       real attribute on one, so [hidden]{display:none} never matched it */
    sgSvg.style.display = 'none';
    sgV = document.createElementNS(SVGNS, 'line');
    sgH = document.createElementNS(SVGNS, 'line');
    sgSvg.appendChild(sgV); sgSvg.appendChild(sgH);
    document.body.appendChild(sgSvg);
  }
  function hideSmartGuide() { if (sgSvg) sgSvg.style.display = 'none'; }
  /** The guide line(s) for a match at PDF x = vx and/or y = hy (either one
      null, for the axis that found nothing), over it's own stage. box is the
      mark's (candidate) position, only to pair with vx/hy for the screen
      conversion — correct wherever the page itself is turned, the same way
      the object-snap guide already does it from a real point rather than a
      bare x or y. */
  function showSmartGuide(it, vx, hy, box) {
    if (vx == null && hy == null) { hideSmartGuide(); return; }
    ensureSmartGuide();
    const stage = $('stage').getBoundingClientRect();
    const r = it.anno.getBoundingClientRect();
    sgSvg.style.left = Math.round(stage.left) + 'px';
    sgSvg.style.top = Math.round(stage.top) + 'px';
    sgSvg.setAttribute('width', Math.round(stage.width));
    sgSvg.setAttribute('height', Math.round(stage.height));
    if (vx != null) {
      const v = it.vp.convertToViewportPoint(vx, (box.y1 + box.y2) / 2);
      const cx = r.left + v[0] - stage.left;
      sgV.setAttribute('x1', cx); sgV.setAttribute('x2', cx);
      sgV.setAttribute('y1', 0); sgV.setAttribute('y2', Math.round(stage.height));
      sgV.style.display = '';
    } else sgV.style.display = 'none';
    if (hy != null) {
      const v = it.vp.convertToViewportPoint((box.x1 + box.x2) / 2, hy);
      const cy = r.top + v[1] - stage.top;
      sgH.setAttribute('y1', cy); sgH.setAttribute('y2', cy);
      sgH.setAttribute('x1', 0); sgH.setAttribute('x2', Math.round(stage.width));
      sgH.style.display = '';
    } else sgH.style.display = 'none';
    sgSvg.style.display = '';
  }
  function offsetBox(b, mx, my) {
    return { x1: b.x1 + mx, y1: b.y1 + my, x2: b.x2 + mx, y2: b.y2 + my };
  }
  function unionBox(boxes) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    boxes.forEach(function (b) {
      x1 = Math.min(x1, b.x1); y1 = Math.min(y1, b.y1);
      x2 = Math.max(x2, b.x2); y2 = Math.max(y2, b.y2);
    });
    return { x1: x1, y1: y1, x2: x2, y2: y2 };
  }
  /** Where box — the dragged mark's (or group's combined) box, already offset
      to its candidate position — comes within GUIDE_TOL of lining up with
      another mark on it, on either axis: its left, right or centre against
      theirs, its top, bottom or middle against theirs. The nudge that lines
      it up exactly, on whichever axis (axes) found a match, and the PDF-point
      x/y the guide line for each runs through (null where neither did). */
  function smartGuide(it, box, skip) {
    const tol = GUIDE_TOL / Math.max(0.05, S.scale);
    const mine = { L: box.x1, R: box.x2, Cx: (box.x1 + box.x2) / 2,
                   T: box.y1, B: box.y2, Cy: (box.y1 + box.y2) / 2 };
    let bestXD = tol, bestX = null, bestYD = tol, bestY = null;
    const XK = ['L', 'R', 'Cx'], YK = ['T', 'B', 'Cy'];
    it.shapes.forEach(function (sh, i) {
      if (skip[i] || NOT_SELECTABLE[sh.t]) return;
      const b = markBox(sh);
      const theirs = { L: b.x1, R: b.x2, Cx: (b.x1 + b.x2) / 2,
                        T: b.y1, B: b.y2, Cy: (b.y1 + b.y2) / 2 };
      XK.forEach(function (k) {
        XK.forEach(function (k2) {
          const d = Math.abs(mine[k] - theirs[k2]);
          if (d < bestXD) { bestXD = d; bestX = { from: k, to: theirs[k2] }; }
        });
      });
      YK.forEach(function (k) {
        YK.forEach(function (k2) {
          const d = Math.abs(mine[k] - theirs[k2]);
          if (d < bestYD) { bestYD = d; bestY = { from: k, to: theirs[k2] }; }
        });
      });
    });
    return {
      dx: bestX ? bestX.to - mine[bestX.from] : 0,
      dy: bestY ? bestY.to - mine[bestY.from] : 0,
      vx: bestX ? bestX.to : null,
      hy: bestY ? bestY.to : null
    };
  }
  /* ---------------- the live dX/dY reading, while a mark is moved ---------- */
  let moveHud = null;
  function ensureMoveHud() {
    if (moveHud) return;
    moveHud = document.createElement('div');
    moveHud.className = 'movehud';
    moveHud.hidden = true;                /* a plain div: .hidden is fine here,
                                              unlike the SVG guides above */
    document.body.appendChild(moveHud);
  }
  function hideMoveHud() { if (moveHud) moveHud.hidden = true; }
  /** How far a move has gone, in the document's own measurement unit (the
      Dimension tool's own scale, EXT.saveState — a plain + or − sign rather
      than a length going negative, which formatLength never does). */
  function fmtDelta(v) {
    const sc = EXT.saveState && EXT.saveState.scale && EXT.saveState.scale();
    const text = E.formatLength(Math.abs(v), sc);
    return (v < -0.005 ? '−' : v > 0.005 ? '+' : '±') + text;
  }
  function fmtLen(v) {
    const sc = EXT.saveState && EXT.saveState.scale && EXT.saveState.scale();
    return E.formatLength(Math.abs(v), sc);
  }
  function fmtAngle(v) {
    let a = ((v % 360) + 360) % 360;
    if (a > 180) a -= 360;
    return (Math.round(a * 10) / 10) + '°';
  }
  function showHudText(e, text) {
    ensureMoveHud();
    moveHud.textContent = text;
    moveHud.style.transform = 'translate(' + Math.round(e.clientX + 16) + 'px,' + Math.round(e.clientY + 22) + 'px)';
    moveHud.hidden = false;
  }
  function showMoveHud(e, mx, my) {
    ensureMoveHud();
    moveHud.textContent = 'x ' + fmtDelta(mx) + '   y ' + fmtDelta(my);
    moveHud.style.transform = 'translate(' + Math.round(e.clientX + 16) + 'px,' + Math.round(e.clientY + 22) + 'px)';
    moveHud.hidden = false;
  }

  /* ---------------- the gap to a near neighbour, while moving --------------
     Figma's and Illustrator's own: the space a mark's edge has cleared to
     whatever else sits beyond it, left/right/above/below, labelled with how
     far that is — only where the two actually share some of the other axis,
     so a mark on a completely different row or column never measures as
     "near" just because it happens to be the closest thing on the page. */
  let distHuds = [];
  function ensureDistHuds(n) {
    while (distHuds.length < n) {
      const d = document.createElement('div');
      d.className = 'movehud disthud'; d.hidden = true;
      document.body.appendChild(d);
      distHuds.push(d);
    }
  }
  function hideDistHuds() { distHuds.forEach(function (h) { h.hidden = true; }); }
  /** The closest other mark beyond box's own edge in one screen direction
      (L/R/T/B), sharing at least some of the other axis with it — its
      screen-space box and the gap to it in px, or null. box and every
      mark considered are both already in screen pixels. */
  function nearestGap(it, box, skip, dir) {
    /* box (showDistanceHuds) is already in real screen pixels — every other
       mark's own has to be too, or "shares the other axis" and "which one
       is closest" would be comparing an offset box against an unoffset one */
    const r = it.anno.getBoundingClientRect();
    let best = null, bestGap = Infinity;
    it.shapes.forEach(function (sh, i) {
      if (skip[i] || NOT_SELECTABLE[sh.t]) return;
      const b = markBox(sh);
      const p1 = it.vp.convertToViewportPoint(b.x1, b.y1), p2 = it.vp.convertToViewportPoint(b.x2, b.y2);
      const theirs = { x1: r.left + Math.min(p1[0], p2[0]), x2: r.left + Math.max(p1[0], p2[0]),
                        y1: r.top + Math.min(p1[1], p2[1]), y2: r.top + Math.max(p1[1], p2[1]) };
      let gap = null, shares = false;
      if (dir === 'L' && theirs.x2 <= box.x1) { gap = box.x1 - theirs.x2; shares = theirs.y1 < box.y2 && theirs.y2 > box.y1; }
      else if (dir === 'R' && theirs.x1 >= box.x2) { gap = theirs.x1 - box.x2; shares = theirs.y1 < box.y2 && theirs.y2 > box.y1; }
      else if (dir === 'T' && theirs.y2 <= box.y1) { gap = box.y1 - theirs.y2; shares = theirs.x1 < box.x2 && theirs.x2 > box.x1; }
      else if (dir === 'B' && theirs.y1 >= box.y2) { gap = theirs.y1 - box.y2; shares = theirs.x1 < box.x2 && theirs.x2 > box.x1; }
      if (gap != null && shares && gap < bestGap) { bestGap = gap; best = theirs; }
    });
    return best ? { px: bestGap, box: best } : null;
  }
  /** Up to one label a side, for boxPdf (the dragged mark's candidate box,
      in PDF points) against every other mark on it. */
  function showDistanceHuds(it, boxPdf, skip) {
    /* convertToViewportPoint is relative to the page's own corner, not the
       real screen — position: fixed needs it.anno's own corner added in,
       the same offset showMoveHud/showSmartGuide already carry */
    const r = it.anno.getBoundingClientRect();
    const p1 = it.vp.convertToViewportPoint(boxPdf.x1, boxPdf.y1), p2 = it.vp.convertToViewportPoint(boxPdf.x2, boxPdf.y2);
    const box = { x1: r.left + Math.min(p1[0], p2[0]), x2: r.left + Math.max(p1[0], p2[0]),
                  y1: r.top + Math.min(p1[1], p2[1]), y2: r.top + Math.max(p1[1], p2[1]) };
    const sc = EXT.saveState && EXT.saveState.scale && EXT.saveState.scale();
    const found = [];
    ['L', 'R', 'T', 'B'].forEach(function (dir) {
      const g = nearestGap(it, box, skip, dir);
      if (g) found.push({ dir: dir, g: g });
    });
    ensureDistHuds(found.length);
    found.forEach(function (f, i) {
      const h = distHuds[i], g = f.g, dir = f.dir;
      const mid = (dir === 'L' || dir === 'R')
        ? [dir === 'L' ? (g.box.x2 + box.x1) / 2 : (box.x2 + g.box.x1) / 2,
           (Math.max(box.y1, g.box.y1) + Math.min(box.y2, g.box.y2)) / 2]
        : [(Math.max(box.x1, g.box.x1) + Math.min(box.x2, g.box.x2)) / 2,
           dir === 'T' ? (g.box.y2 + box.y1) / 2 : (box.y2 + g.box.y1) / 2];
      h.textContent = E.formatLength(g.px / Math.max(0.05, S.scale), sc);
      h.style.transform = 'translate(' + Math.round(mid[0]) + 'px,' + Math.round(mid[1]) + 'px) translate(-50%,-50%)';
      h.hidden = false;
    });
    for (let i = found.length; i < distHuds.length; i++) distHuds[i].hidden = true;
  }
  /** Move one mark by (mx, my) from its state o — every kind of point it has. */
  function moveShape(s, o, mx, my) {
    if (o.a) s.a = [o.a[0] + mx, o.a[1] + my];
    if (isPt(o.b)) s.b = [o.b[0] + mx, o.b[1] + my];
    if (o.m) s.m = [o.m[0] + mx, o.m[1] + my];    /* a third point, e.g. a Leader's elbow */
    if (o.patch) s.patch = Object.assign({}, o.patch, { x: o.patch.x + mx, y: o.patch.y + my });
    if (o.pts && !o.a) s.pts = o.pts.map(function (q) { return [q[0] + mx, q[1] + my]; });
    if (o.quads) s.quads = o.quads.map(function (q) { return [q[0] + mx, q[1] + my, q[2] + mx, q[3] + my]; });
  }
  /* scale a mark's points from the corner opposite the one pulled (ci: 0 top-
     left … 3 bottom-left of its box, in PDF space); Shift keeps the shape */
  /* A mark made of points (a line, a path, a Continuous Line) remembers the
     angle it was last turned to (s.fr), as Illustrator keeps a turned
     object's box turned: its box, its grips and their pulls then run along
     that angle, not the page's. inFrame works out a scale in that frame:
     the points turned back level about the box's middle, scaled, and
     turned again. */
  function frameOf(o) { return o && o.fr && !o.quads && (o.pts && !o.a || twoPoint(o)) ? o.fr : 0; }
  function frameMid(o) { const b = markBox(o); return [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2]; }
  function turnPts(o, c, deg) {
    const t = Object.assign({}, o);
    if (o.a) t.a = rotPt(o.a, c, deg);
    if (isPt(o.b)) t.b = rotPt(o.b, c, deg);
    if (o.m) t.m = rotPt(o.m, c, deg);
    if (o.pts && !o.a) t.pts = o.pts.map(function (q) { return rotPt(q, c, deg); });
    return t;
  }
  function inFrame(s, o, p, fn) {
    const fr = frameOf(o);
    if (!fr) { fn(s, o, p); return; }
    const c = frameMid(o), lev = turnPts(o, c, -fr);
    lev.fr = 0;
    const out = Object.assign({}, lev);
    fn(out, lev, rotPt(p, c, -fr));
    const back = turnPts(out, c, fr);
    ['a', 'b', 'm', 'pts'].forEach(function (k) { if (o[k] != null && back[k] != null) s[k] = back[k]; });
  }
  /** a point mark's box in its own frame, as four PDF corners (top-left …
      bottom-left of the frame), in the order the grips use */
  function frameCorners(s) {
    const fr = frameOf(s);
    if (!fr) { const b = markBox(s); return [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]]; }
    const c = frameMid(s), b = markBox(turnPts(s, c, -fr));
    return [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]].map(function (q) { return rotPt(q, c, fr); });
  }
  function scaleMark(s, o, ci, p, uniform, mid) {
    if (frameOf(o)) { inFrame(s, o, p, function (s2, o2, p2) { scaleMark(s2, o2, ci, p2, uniform, mid); }); return; }
    const b = markBox(o);
    const C = [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];
    const pull = C[ci], fix = mid ? [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2] : C[(ci + 2) % 4];
    const w = pull[0] - fix[0], h = pull[1] - fix[1];
    let sx = w ? (p[0] - fix[0]) / w : 1, sy = h ? (p[1] - fix[1]) / h : 1;
    sx = Math.max(0.05, sx); sy = Math.max(0.05, sy);
    if (uniform) sx = sy = Math.max(sx, sy);
    scaleBy(s, o, fix, sx, sy);
  }
  /* A side's grip stretches one way only, the far side staying put. Sides
     go round as the corners do: 0 the one at y1, 1 at x2, 2 at y2, 3 at x1. */
  function scaleSide(s, o, side, p, mid) {
    if (frameOf(o)) { inFrame(s, o, p, function (s2, o2, p2) { scaleSide(s2, o2, side, p2, mid); }); return; }
    const b = markBox(o);
    if (side === 0 || side === 2) {
      const pull = side === 0 ? b.y1 : b.y2, f = mid ? (b.y1 + b.y2) / 2 : side === 0 ? b.y2 : b.y1, h = pull - f;
      scaleBy(s, o, [b.x1, f], 1, h ? Math.max(0.05, (p[1] - f) / h) : 1);
    } else {
      const pull = side === 1 ? b.x2 : b.x1, f = mid ? (b.x1 + b.x2) / 2 : side === 1 ? b.x1 : b.x2, w = pull - f;
      scaleBy(s, o, [f, b.y1], w ? Math.max(0.05, (p[0] - f) / w) : 1, 1);
    }
  }
  function scaleBy(s, o, fix, sx, sy) {
    function f(q) { return [fix[0] + (q[0] - fix[0]) * sx, fix[1] + (q[1] - fix[1]) * sy]; }
    if (o.quads) {
      s.quads = o.quads.map(function (q) {
        const a = f([q[0], q[1]]), c = f([q[2], q[3]]);
        return [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])];
      });
    }
    if (o.pts && !o.a) s.pts = o.pts.map(f);
    if (o.a) s.a = f(o.a);
    if (isPt(o.b)) s.b = f(o.b);
  }

  function copyShape(s) {
    return Object.assign({}, s, {
      a: s.a ? s.a.slice() : null,
      b: isPt(s.b) ? s.b.slice() : s.b,
      patch: s.patch ? Object.assign({}, s.patch) : null
    });
  }

  /* ---- Shift constrains, as in any drawing program ----
     A line snaps to horizontal, vertical or 45°, a box to a square. Page
     rotation is always a multiple of 90°, so snapping in PDF space is the
     same as snapping on screen. */
  function snapLine(a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    if (!dx && !dy) return [b[0], b[1]];
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (adx > ady * 2.414) return [b[0], a[1]];              /* under 22.5°: level */
    if (ady > adx * 2.414) return [a[0], b[1]];              /* over 67.5°: plumb */
    const m = (adx + ady) / 2;                                /* otherwise a true 45° */
    return [a[0] + Math.sign(dx) * m, a[1] + Math.sign(dy) * m];
  }
  function snapBox(a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const r = Math.max(Math.abs(dx), Math.abs(dy));
    return [a[0] + Math.sign(dx || 1) * r, a[1] + Math.sign(dy || 1) * r];
  }
  const LINE_KINDS = { line: 1, arrow: 1, dim: 1, arc: 1 };
  const BOX_KINDS = { rect: 1, ellipse: 1, cloud: 1 };
  /** b as Shift would have it, for a two-point mark of kind t drawn from a. */
  function constrainPt(t, a, b) {
    if (LINE_KINDS[t]) return snapLine(a, b);
    if (BOX_KINDS[t]) return snapBox(a, b);
    return [b[0], b[1]];
  }

  function beginDrag(it, idx, e, mode, extra) {
    /* a right-click on a mark selects it, for the menu (js/pagemenu.js) */
    if (e.button === 2 && S.tool === 'select' && it.vp && it.shapes[idx] && it.shapes[idx].t !== 'pin') {
      if (!S.sel || S.sel.it !== it || selList().indexOf(idx) < 0) {
        const s0 = it.shapes[idx];
        S.sel = { it: it, i: idx };
        S.multi = null;
        if (s0 && s0.grp != null) setGroup(it, groupMembers(it, idx));
        redrawAll();
      }
      return;
    }
    if (S.tool !== 'select' || !it.vp || e.button > 0) return;
    const s = it.shapes[idx];
    if (!s || s.t === 'pin') return;             /* pins have their own tool */
    if (s.locked) return;                        /* a locked mark neither selects nor drags */
    e.preventDefault(); e.stopPropagation();
    /* A finger would otherwise start the page scrolling, and the browser then
       cancels the drag — the resize springs back. The touch lands on this very
       element even once the redraw below has replaced it, so hold it there.
       A second finger still pinches. */
    if (e.pointerType === 'touch' && e.target) {
      e.target.addEventListener('touchstart', function (te) {
        if (te.touches.length === 1) te.preventDefault();
      }, { passive: false, once: true });
    }
    const at = annoPt(it, e), c = rotCenter(s);
    /* a grouped mark, clicked fresh (not already the whole group selected),
       pulls in the rest of its group — so grabbing any one of them moves
       them all, the way a plain multi-selection already does below */
    if (mode === 'move' && s.grp != null) {
      const have = S.multi && S.multi.it === it && S.multi.n === it.shapes.length &&
        S.multi.idx.indexOf(idx) >= 0;
      if (!have) setGroup(it, groupMembers(it, idx));
    }
    /* grabbing a member of a group moves the whole group */
    const list = selList();
    const group = (mode === 'move' || mode === 'gscale' || mode === 'gturn') && list.length > 1 && S.sel.it === it && list.indexOf(idx) >= 0
      ? list.map(function (i) { return { i: i, s0: copyShape(it.shapes[i]) }; }) : null;
    dragOn = {
      it: it, idx: idx, mode: mode, extra: extra, from: at, s0: copyShape(s),
      moved: false, snapped: false, group: group,
      a0: Math.atan2(at[1] - c[1], at[0] - c[0]) * 180 / Math.PI,
      d0: Math.hypot(at[0] - c[0], at[1] - c[1])
    };
    const fresh = !S.sel || S.sel.it !== it || S.sel.i !== idx;
    if (!group && mode === 'move') S.multi = null;
    /* the point that leads a move onto anchors, guides and the grid (dragMove) */
    if (mode === 'move') dragOn.ref = moveRef(it, group ? group.map(function (m) { return m.i; }) : [idx], at);
    S.sel = { it: it, i: idx };
    try { it.anno.setPointerCapture(e.pointerId); } catch (err) { /* mouse works without it */ }
    if (fresh) redrawAll(); else drawShapes(it);
    /* floating over the page it would be in the way of the drag, so it comes
       back when the drag ends; docked in the Properties panel on the right
       (js/toolprops.js) it covers nothing and stays, showing what is dragged */
    if (markPopDocked()) syncMarkPop(); else hideMarkPop();
  }

  /* ratio: keep the box's own proportions (a signature or a picture), the
     pulled corner deciding how big */
  function resizeBox(s, o, ci, p, square, ratio, mid) {
    const b = boxOf(o), c0 = [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2], r = o.r || 0;
    if (mid) {
      /* Alt: from the middle, which stays put; worked as the half box from
         the middle to the pointer, then mirrored */
      const half = { a: [c0[0], c0[1]], b: [c0[0] + (b.x2 - b.x1) / 2, c0[1] + (b.y2 - b.y1) / 2], r: 0 };
      const loc0 = rotPt(p, c0, -r), q = [c0[0] + Math.abs(loc0[0] - c0[0]), c0[1] + Math.abs(loc0[1] - c0[1])];
      const t = {};
      resizeBox(t, half, 2, q, square, ratio, false);
      const w = Math.max(1, (t.b[0] - c0[0]) * 2), h = Math.max(1, (t.b[1] - c0[1]) * 2);
      s.a = [c0[0] - w / 2, c0[1] - h / 2];
      s.b = [c0[0] + w / 2, c0[1] + h / 2];
      return;
    }
    const corners = [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];
    const fix = corners[(ci + 2) % 4];
    const loc = rotPt(p, c0, -r);                /* the pointer in the box's own frame */
    let x1 = Math.min(fix[0], loc[0]), x2 = Math.max(fix[0], loc[0]);
    let y1 = Math.min(fix[1], loc[1]), y2 = Math.max(fix[1], loc[1]);
    if (square) {
      const side = Math.max(x2 - x1, y2 - y1);
      if (loc[0] < fix[0]) x1 = fix[0] - side; else x2 = fix[0] + side;
      if (loc[1] < fix[1]) y1 = fix[1] - side; else y2 = fix[1] + side;
    } else if (ratio) {
      const w0 = Math.max(1, b.x2 - b.x1), h0 = Math.max(1, b.y2 - b.y1);
      const k = Math.max(4 / Math.min(w0, h0), (x2 - x1) / w0, (y2 - y1) / h0);
      const w = w0 * k, h = h0 * k;
      if (loc[0] < fix[0]) { x1 = fix[0] - w; x2 = fix[0]; } else { x1 = fix[0]; x2 = fix[0] + w; }
      if (loc[1] < fix[1]) { y1 = fix[1] - h; y2 = fix[1]; } else { y1 = fix[1]; y2 = fix[1] + h; }
    }
    const w = Math.max(1, x2 - x1), h = Math.max(1, y2 - y1);
    const c1 = rotPt([(x1 + x2) / 2, (y1 + y2) / 2], c0, r);
    s.a = [c1[0] - w / 2, c1[1] - h / 2];
    s.b = [c1[0] + w / 2, c1[1] + h / 2];
  }

  /* a box's side pulled out or in, the opposite side fixed, turned or not */
  function stretchBox(s, o, side, p, mid) {
    const b = boxOf(o), c0 = [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2], r = o.r || 0;
    const loc = rotPt(p, c0, -r);
    let x1 = b.x1, x2 = b.x2, y1 = b.y1, y2 = b.y2;
    if (mid) {
      /* Alt: both sides move, the middle stays */
      if (side === 0 || side === 2) { const hh = Math.max(0.5, Math.abs(loc[1] - c0[1])); y1 = c0[1] - hh; y2 = c0[1] + hh; }
      else { const hw = Math.max(0.5, Math.abs(loc[0] - c0[0])); x1 = c0[0] - hw; x2 = c0[0] + hw; }
      const w0 = x2 - x1, h0 = y2 - y1;
      s.a = [c0[0] - w0 / 2, c0[1] - h0 / 2]; s.b = [c0[0] + w0 / 2, c0[1] + h0 / 2];
      return;
    }
    if (side === 0) y1 = Math.min(loc[1], y2 - 1);
    else if (side === 1) x2 = Math.max(loc[0], x1 + 1);
    else if (side === 2) y2 = Math.max(loc[1], y1 + 1);
    else x1 = Math.min(loc[0], x2 - 1);
    const w = x2 - x1, h = y2 - y1;
    const c1 = rotPt([(x1 + x2) / 2, (y1 + y2) / 2], c0, r);
    s.a = [c1[0] - w / 2, c1[1] - h / 2];
    s.b = [c1[0] + w / 2, c1[1] + h / 2];
  }

  /* the angle a point mark's box keeps after a turn: where it was, plus this one */
  function setFrame(s, o, delta) {
    const fr = ((((o.fr || 0) + delta) % 360) + 360) % 360;
    if (fr < 1e-6 || fr > 360 - 1e-6) delete s.fr; else s.fr = Math.round(fr * 1e6) / 1e6;
  }
  function turnShape(s, o, d, p, snap) {
    const c = rotCenter(o);
    let delta = Math.atan2(p[1] - c[1], p[0] - c[0]) * 180 / Math.PI - d.a0;
    if (o.pts && !o.a) {
      /* a mark made of points (a path, ink, a Continuous Line) turns them all */
      if (snap) delta = Math.round(delta / 15) * 15;
      s.pts = o.pts.map(function (q) { return rotPt(q, c, delta); });
      setFrame(s, o, delta);
      d.turned = delta;
      return;
    }
    if (turnsByEnds(o.t)) {
      if (snap) delta = Math.round(delta / 15) * 15;
      s.a = rotPt(o.a, c, delta);
      s.b = rotPt(o.b, c, delta);
      setFrame(s, o, delta);
      d.turned = delta;
    } else {
      let deg = (o.r || 0) + delta;
      if (snap) deg = Math.round(deg / 15) * 15;
      s.r = ((deg % 360) + 360) % 360;
      if (!s.r) delete s.r;
      d.turned = s.r || 0;                       /* its angle, as the Angle field shows it */
    }
  }

  /* The point next to i that Shift runs it level, plumb or at 45° off of —
     the one before it, wrapping past a closed line's own start to the point
     before that (its last point is i itself); the one after, for the first
     point of a line still open. Read from o, the drag's own snapshot, so
     dragging the first point of a closed line does not chase a far end that
     this same drag just moved. */
  function polyShiftRef(o, i) {
    const n = o.pts.length;
    if (i > 0) return o.pts[i - 1];
    const closed = n > 2 && o.pts[0][0] === o.pts[n - 1][0] && o.pts[0][1] === o.pts[n - 1][1];
    return closed ? o.pts[n - 2] : (o.pts[1] || o.pts[0]);
  }
  /* One point of a pts-only mark (a Continuous Line) dragged to p. If it was
     closed — its first and last point the same, before this drag touched it
     — dragging either end keeps the loop shut by moving the other end with
     it, the way dragging one corner of a closed shape should. */
  function setVertex(s, o, i, p) {
    /* o.pts is s.pts itself (copyShape never clones it), so whether it was
       closed has to be read before this tick's own write touches it —
       otherwise the far end is being compared against the near end's new
       value, not its own old one */
    const n = o.pts.length;
    const closed = n > 2 && o.pts[0][0] === o.pts[n - 1][0] && o.pts[0][1] === o.pts[n - 1][1];
    /* and never written where it lies: the undo snapshot shares that same
       list, so changing it in place left Undo with nothing to go back to */
    if (s.pts === o.pts) s.pts = o.pts.map(function (q) { return [q[0], q[1]]; });
    s.pts[i] = [p[0], p[1]];
    if (closed) {
      if (i === 0) s.pts[n - 1] = [p[0], p[1]];
      else if (i === n - 1) s.pts[0] = [p[0], p[1]];
    }
  }

  /** The point of what is being moved that snaps, as Illustrator's Snap
      to Point has it: the anchor, centre or box corner of the selection
      nearest where it was grabbed, when one is close; otherwise the very
      point grabbed. */
  function moveRef(it, list, at) {
    const reach = 12 / Math.max(0.05, S.scale);
    let best = null, bd = reach;
    const take = function (q) {
      const d = Math.hypot(q[0] - at[0], q[1] - at[1]);
      if (d <= bd) { bd = d; best = [q[0], q[1]]; }
    };
    const boxes = [];
    list.forEach(function (i) {
      const s = it.shapes[i];
      if (!s) return;
      if (EXT.markPoints) EXT.markPoints(s).forEach(function (m) { take(m[0]); });
      boxes.push(markBox(s));
    });
    if (boxes.length) {
      const b = unionBox(boxes);
      [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2], [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2]].forEach(take);
    }
    return best || [at[0], at[1]];
  }
  /* how far the pointer goes before a press on a mark becomes a move: a
     click that wobbles a pixel never shifts anything (more for a finger) */
  const MOVE_DEAD_PX = 3, MOVE_DEAD_TOUCH = 8;

  function dragMove(e) {
    const d = dragOn; if (!d) return;
    const s = d.it.shapes[d.idx];
    if (!s || !d.it.vp) { dragOn = null; return; }
    let p = annoPt(d.it, e);
    const dx = p[0] - d.from[0], dy = p[1] - d.from[1];
    if (!d.moved) {
      if (Math.abs(dx) < 0.7 && Math.abs(dy) < 0.7) return;   /* a tap, not a drag */
      if (d.mode === 'move' && Math.hypot(dx, dy) * S.scale < (e.pointerType === 'touch' ? MOVE_DEAD_TOUCH : MOVE_DEAD_PX)) return;
      d.moved = true;
      if (!d.snapped) { snapshot(); d.snapped = true; }        /* nothing is changed yet */
    }
    const o = d.s0;
    /* a grip being pulled to resize lands on the anchors of the other marks
       (and the page's own lines), or lines up with them along a smart guide,
       as a line's end does when it is dragged (js/draw.js snapPt). The grip
       is where the pointer is, so the edge lands exactly there. */
    if (RESIZE_SNAP[d.mode] && EXT.snapPt) {
      const sp = EXT.snapPt(d.it, p, e, { skip: d.group ? d.group.map(function (m) { return m.i; }) : d.idx, axis: resizeAxis(d, o) });
      if (sp) p = [sp[0], sp[1]];
    }
    if (d.mode === 'move') {
      let mx = dx, my = dy;
      if (e.shiftKey) {
        /* Shift: along 0°, 45° or 90°, as Illustrator keeps a move */
        const len = Math.hypot(dx, dy), ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        mx = Math.round(Math.cos(ang) * len * 1e6) / 1e6; my = Math.round(Math.sin(ang) * len * 1e6) / 1e6;
      }
      const skip = {};
      if (d.group) d.group.forEach(function (m) { skip[m.i] = 1; }); else skip[d.idx] = 1;
      /* the point grabbed lands on an anchor, a guide or the grid (object
         snap, F3; Snap to Grid): that wins over lining the box up. Not with
         Shift, whose angle comes first. */
      let pinned = null;
      if (EXT.snapPt && d.ref && !e.shiftKey) {
        pinned = EXT.snapPt(d.it, [d.ref[0] + mx, d.ref[1] + my], e, { skip: Object.keys(skip).map(Number), move: true });
        if (pinned) { mx = pinned[0] - d.ref[0]; my = pinned[1] - d.ref[1]; }
      }
      const movedBox = d.group
        ? unionBox(d.group.map(function (m) { return offsetBox(markBox(m.s0), mx, my); }))
        : offsetBox(markBox(o), mx, my);
      const guide = pinned ? { dx: 0, dy: 0, vx: null, hy: null } : smartGuide(d.it, movedBox, skip);
      mx += guide.dx; my += guide.dy;
      const snappedBox = offsetBox(movedBox, guide.dx, guide.dy);
      showSmartGuide(d.it, guide.vx, guide.hy, snappedBox);
      showDistanceHuds(d.it, snappedBox, skip);
      showMoveHud(e, mx, my);
      d.mv = [mx, my];
      /* held at drop, Ctrl (or Cmd) leaves a copy where the drag started and
         keeps dragging a new one — a plain cursor says so as it is held */
      document.body.classList.toggle('dragdup', dupKey(e));
      if (d.group) {
        d.group.forEach(function (m) {
          const sh = d.it.shapes[m.i];
          if (sh) moveShape(sh, m.s0, mx, my);
        });
      } else {
        moveShape(s, o, mx, my);
      }
    } else if (d.mode === 'gscale') {
      if (!d.group) return;
      const k = d.extra;
      /* Alt: about the middle of the selection, the far side moving too */
      const f = e.altKey ? [(k.f[0] + k.h[0]) / 2, (k.f[1] + k.h[1]) / 2] : k.f;
      let sx = k.ax ? (p[0] - f[0]) / (k.h[0] - f[0]) : 1;
      let sy = k.ay ? (p[1] - f[1]) / (k.h[1] - f[1]) : 1;
      /* never flat: a grip pulled right through the far side flips the
         selection over, as in Illustrator, but always keeps some size */
      const keep = function (v) { return Math.abs(v) < 0.02 ? (v < 0 ? -0.02 : 0.02) : v; };
      sx = keep(sx); sy = keep(sy);
      if (e.shiftKey && k.corner) {
        const m = Math.max(Math.abs(sx), Math.abs(sy));
        sx = sx < 0 ? -m : m; sy = sy < 0 ? -m : m;
      }
      scaleGroup(d.it, d.group, f, sx, sy);
    } else if (d.mode === 'gturn') {
      /* the whole selection turned about the middle of its box, each mark
         the way it turns (js/rotate.js) */
      if (!d.group || !EXT.turnMark) return;
      const c = d.extra.c;
      if (d.ga0 == null) d.ga0 = Math.atan2(d.from[1] - c[1], d.from[0] - c[0]) * 180 / Math.PI;
      let deg = Math.atan2(p[1] - c[1], p[0] - c[0]) * 180 / Math.PI - d.ga0;
      if (e.shiftKey) deg = Math.round(deg / 15) * 15;
      d.group.forEach(function (m) {
        const sh = d.it.shapes[m.i];
        if (sh) EXT.turnMark(sh, m.s0, c, deg);
      });
      d.turned = deg;
    } else if ((d.mode === 'pv' || ((d.mode === 'pa' || d.mode === 'pb') && o.t === 'line')) && EXT.vxJoinAt &&
               (d.join = EXT.vxJoinAt(d.it, d.idx, d.mode === 'pv' ? d.extra : d.mode === 'pa' ? 0 : 1, p, o))) {
      /* a point dragged near another point of a line or shape lands on it,
         and an open end there joins up on release (js/vertex.js) */
      if (EXT.snapHide) EXT.snapHide();
      if (d.mode === 'pv') setVertex(s, o, d.extra, d.join.p);
      else s[d.mode === 'pa' ? 'a' : 'b'] = [d.join.p[0], d.join.p[1]];
    } else if ((d.mode === 'pa' || d.mode === 'pb') && EXT.snapPt &&
               (d.snapTo = EXT.snapPt(d.it, p, e, { skip: d.idx }))) {
      /* an end dragged onto a snap point lands exactly on it */
      s[d.mode === 'pa' ? 'a' : 'b'] = d.snapTo;
    } else if (d.mode === 'pa' && e.shiftKey && o.b && LINE_KINDS[o.t]) {
      s.a = snapLine(o.b, p);
    } else if (d.mode === 'pb' && e.shiftKey && LINE_KINDS[o.t]) {
      s.b = snapLine(o.a, p);
    } else if (d.mode === 'pa') {
      s.a = [p[0], p[1]];
    } else if (d.mode === 'pb') {
      s.b = [p[0], p[1]];
    } else if (d.mode === 'pv' && EXT.snapPt && (d.snapTo = EXT.snapPt(d.it, p, e, { skip: d.idx }))) {
      setVertex(s, o, d.extra, d.snapTo);
    } else if (d.mode === 'pv' && e.shiftKey) {
      setVertex(s, o, d.extra, snapLine(polyShiftRef(o, d.extra), p));
    } else if (d.mode === 'pv') {
      setVertex(s, o, d.extra, p);
    } else if (d.mode === 'corner') {
      /* a mark that keeps its proportions (EXT.keepRatio) frees them with
         Shift; any other box keeps its proportions with Shift, as in
         Illustrator (a square stays a square) */
      const kr = EXT.keepRatio[o.t] ? !!EXT.keepRatio[o.t](o) : false;
      if (EXT.keepRatio[o.t]) resizeBox(s, o, d.extra, p, false, kr !== e.shiftKey, e.altKey);
      else resizeBox(s, o, d.extra, p, false, e.shiftKey, e.altKey);
    } else if (d.mode === 'bscale') {
      scaleMark(s, o, d.extra, p, e.shiftKey, e.altKey);
    } else if (d.mode === 'bside') {
      scaleSide(s, o, d.extra, p, e.altKey);
    } else if (d.mode === 'side') {
      stretchBox(s, o, d.extra, p, e.altKey);
    } else if (d.mode === 'turn') {
      turnShape(s, o, d, p, e.shiftKey);
    } else if (d.mode === 'tsize') {
      /* the type sized from the grip opposite, which stays where it is: the
         pull is the pointer's distance along the line from that grip */
      const f = d.extra.f, h = d.extra.h;
      const vx = h[0] - f[0], vy = h[1] - f[1], l2 = vx * vx + vy * vy;
      if (l2 > 1e-6) {
        let k = ((p[0] - f[0]) * vx + (p[1] - f[1]) * vy) / l2;
        const size = Math.max(1, Math.min(1296, o.size * Math.max(0.02, k)));
        k = size / o.size;
        s.size = Math.round(size * 100) / 100;
        k = s.size / o.size;
        s.a = [f[0] + (o.a[0] - f[0]) * k, f[1] + (o.a[1] - f[1]) * k];
        if (o.lh) s.lh = Math.round(o.lh * k * 100) / 100;
      }
    } else if (d.mode === 'tframe') {
      /* the frame from the grip opposite, which stays put, to the pointer,
         in the text's own frame (it turns about s.a); the text reflows */
      const c = o.a, r = o.r || 0;
      const un = function (q) { return r ? rotPt(q, c, -r) : q; };
      const loc = un(p), f = un(d.extra.f), h = un(d.extra.h), R = textRect(o);
      let x1 = R.x, x2 = R.x + R.w, y1 = R.y, y2 = R.y + R.h;
      if (Math.abs(h[0] - f[0]) > 1e-6) { x1 = Math.min(f[0], loc[0]); x2 = Math.max(f[0], loc[0]); }
      if (Math.abs(h[1] - f[1]) > 1e-6) { y1 = Math.min(f[1], loc[1]); y2 = Math.max(f[1], loc[1]); }
      const w = Math.max(x2 - x1, o.size * 0.6), hh = Math.max(y2 - y1, o.size * 1.2);
      if (x1 === f[0] || Math.abs(x1 - f[0]) < 1e-6) x2 = x1 + w; else x1 = x2 - w;
      if (Math.abs(y1 - f[1]) < 1e-6) y2 = y1 + hh; else y1 = y2 - hh;
      const aU = [x1, y2 - o.size];
      s.a = r ? rotPt(aU, c, r) : aU;
      s.aw = Math.round(w * 100) / 100; s.ah = Math.round(hh * 100) / 100;
      /* the height sized by hand turns Auto Size off, as in Illustrator; a
         side grip (the width only) keeps it, the frame growing as it reflows */
      if (Math.abs(h[1] - f[1]) > 1e-6) delete s.fit;
    } else if (d.mode === 'size') {
      const c = rotCenter(o);
      const d1 = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (d.d0 > 1) s.size = Math.max(4, Math.min(300, o.size * (d1 / d.d0)));
    }
    /* by the pointer, as Illustrator shows it: the size while a grip is
       pulled, the angle while the mark turns */
    if (d.mode === 'turn' || d.mode === 'gturn') showHudText(e, 'Angle ' + fmtAngle(d.turned || 0));
    else if (d.mode === 'tsize' || (d.mode === 'size' && s.t === 'text')) showHudText(e, 'Size ' + (Math.round(s.size * 10) / 10) + ' pt');
    else if (SIZE_MODES[d.mode]) {
      const vb = d.group ? unionBox(d.group.map(function (m) { return visBox(d.it.shapes[m.i]); })) : visBox(s);
      showHudText(e, 'W ' + fmtLen(vb.x2 - vb.x1) + '   H ' + fmtLen(vb.y2 - vb.y1));
    }
    drawShapes(d.it);
  }
  const SIZE_MODES = { corner: 1, side: 1, bscale: 1, bside: 1, gscale: 1, size: 1, tsize: 1, tframe: 1 };
  const RESIZE_SNAP = { corner: 1, side: 1, bscale: 1, bside: 1, gscale: 1, tframe: 1 };
  /* the one page axis a pulled side moves along, where it moves along one */
  function resizeAxis(d, o) {
    if (d.mode === 'gscale') {
      const k = d.extra || {};
      return k.ax && !k.ay ? 'x' : k.ay && !k.ax ? 'y' : null;
    }
    const straight = d.mode === 'side' ? !o.r : d.mode === 'bside' ? !frameOf(o) : false;
    if (!straight) return null;
    return d.extra === 0 || d.extra === 2 ? 'y' : 'x';
  }

  /* held at the drop, Alt (Option) as in Illustrator, or Ctrl (Cmd) as
     before, leaves a copy where the drag started */
  function dupKey(e) { return !!(e && (e.altKey || e.ctrlKey || e.metaKey)); }
  /* Alt held in a drag is for that, not the window's menu bar */
  document.addEventListener('keydown', function (e) { if (dragOn && e.key === 'Alt') e.preventDefault(); });
  document.addEventListener('keyup', function (e) { if (dragOn && e.key === 'Alt') e.preventDefault(); });

  /** An Alt-drag's drop: a copy of each mark moved stays where it was,
      in the very place it held in the stack (its layer and its order), and
      the moved one sits just above it, as Illustrator lays a copy over its
      original. The copy left behind is a new object: the dimensions stay
      with the one moved, and a group's copies are a group of their own. */
  function leaveCopies(d) {
    copiesUnder(d.it, d.group ? d.group.map(function (m) { return { i: m.i, s0: m.s0 }; }) : [{ i: d.idx, s0: d.s0 }]);
  }
  /** moved: [{i, s0}], each mark's index and how it was before it moved */
  function copiesUnder(it, moved) {
    const byI = {};
    moved.forEach(function (m) { byI[m.i] = m.s0; });
    const was = S.sel && S.sel.it === it ? selList() : null, last = was ? S.sel.i : null;
    const grpMap = {}, out = [], map = {};
    const copyOf = function (s0) {
      const c = copyShape(s0);
      delete c.gid;
      if (c.grp != null) { if (!grpMap[c.grp]) grpMap[c.grp] = newGroupId(); c.grp = grpMap[c.grp]; }
      return c;
    };
    /* a run of marks next to one another in the stack (a group drawn
       together) gets its copies as one run just under it, not each one
       threaded between, so the copy stacks as a whole as Illustrator's does */
    it.shapes.forEach(function (s, i) {
      if (byI[i] && !byI[i - 1]) {
        for (let k = i; byI[k]; k++) out.push(copyOf(byI[k]));
      }
      map[i] = out.length;
      out.push(s);
    });
    it.shapes.splice.apply(it.shapes, [0, it.shapes.length].concat(out));
    if (was) {
      const idx = was.map(function (i) { return map[i]; });
      S.sel = { it: it, i: map[last] };
      S.multi = idx.length > 1 ? { it: it, idx: idx, n: it.shapes.length } : null;
    }
  }

  function dragEnd(e) {
    const d = dragOn; if (!d) return;
    dragOn = null;
    if (d.moved) S.draggedAt = Date.now();
    if (EXT.snapHide) EXT.snapHide();
    hideSmartGuide();
    hideMoveHud();
    hideDistHuds();
    document.body.classList.remove('dragdup');
    /* Ctrl (or Cmd) still held at the drop: what was dragged is the new
       copy, left where it landed, and the mark(s) it came from go back —
       a fresh shape pushed on top at their old place, not a move at all */
    if (d.moved && d.mode === 'move' && e && dupKey(e)) leaveCopies(d);
    /* the Move dialog opens on the last move made (js/move.js), as Illustrator's does */
    if (d.moved && d.mode === 'move' && d.mv) EXT.lastMove = { it: d.it, p: d.mv.slice() };
    if (d.moved && d.join && EXT.vxJoinEnd) {
      EXT.vxJoinEnd(d.it, d.idx, d.mode === 'pv' ? d.extra : d.mode === 'pa' ? 0 : 1, d.join, d.s0);
    }
    if (d.moved) { drawShapes(d.it); updateMeta(); }
    syncMarkPop();
  }
  document.addEventListener('pointermove', dragMove);
  document.addEventListener('pointerup', dragEnd);
  document.addEventListener('pointercancel', function () {
    const d = dragOn; if (!d) return;
    dragOn = null;
    hideSmartGuide();
    hideMoveHud();
    hideDistHuds();
    document.body.classList.remove('dragdup');
    if (d.moved) {
      if (d.group) d.group.forEach(function (m) { d.it.shapes[m.i] = m.s0; });
      else d.it.shapes[d.idx] = d.s0;
      drawShapes(d.it);
    }
  });

  /* ---- properties of the selected mark ---- */
  /* The panel edits the mark in place: every control writes straight onto the
     shape and redraws, so what is on screen is what gets exported. */
  /* the modules' own marks are named here too, so the popover never has to
     fall back to the bare word "Mark" */
  const MARK_NAME = {
    rect: 'Rectangle', line: 'Line', arrow: 'Arrow', text: 'Text',
    ellipse: 'Ellipse', cloud: 'Cloud', arc: 'Arc', dim: 'Dimension',
    dimr: 'Radius', dimd: 'Diameter', dima: 'Angle', dimx: 'Dimension',
    markup: 'Markup', ink: 'Ink', note: 'Note', stamp: 'Stamp', sig: 'Signature',
    redact: 'Redaction', wm: 'Watermark', hf: 'Header / footer', bates: 'Bates',
    image: 'Image', video: 'Video', link: 'Link', table: 'Table', leader: 'Leader',
    vpath: 'Shape', poly: 'Continuous Line', pen: 'Pen path'
  };
  let mpBuilt = false;

  function selShape() {
    if (S.tool !== 'select' || !S.sel) return null;
    const it = S.sel.it, s = it && it.shapes ? it.shapes[S.sel.i] : null;
    return s && s.t !== 'pin' ? s : null;
  }
  function markEdit(fn) {
    const s = selShape(); if (!s) return;
    /* the text open in its box: on the words selected in it (editOpenText) */
    if (editingSel() && editOpenText(fn)) { syncMarkPop(); return; }
    snapshot();
    /* a change made with a group selected goes to every member */
    const it = S.sel.it;
    selList().forEach(function (i) { const m = it.shapes[i]; if (m) fn(m); });
    /* a phone has no tool bar to choose these on: the next shape takes them from this one */
    if (isMobile() && (s.t === 'rect' || s.t === 'line' || s.t === 'arrow')) {
      if (!s.nos) pickToolColor(s.c);
      S.width = s.w;
    }
    drawShapes(it); updateMeta(); syncMarkPop();
  }

  function buildMarkPop() {
    if (mpBuilt) return;
    mpBuilt = true;
    $('mpFillBtn').addEventListener('click', function (e) {
      e.stopPropagation(); openSwatches('fill', this);
    });
    $('mpStrokeBtn').addEventListener('click', function (e) {
      e.stopPropagation(); openSwatches('c', this);
    });
    $('mpBgBtn').addEventListener('click', function (e) {
      e.stopPropagation(); openSwatches('bg', this);
    });
    $('mpOpacity').addEventListener('change', function () {
      const v = parseFloat(this.value);
      if (isNaN(v)) { syncMarkPop(); return; }
      const o = Math.max(0, Math.min(100, v)) / 100;
      markEdit(function (s) { if (o >= 1) delete s.o; else s.o = o; });
    });
    $('mpWidth').addEventListener('change', function () {
      const v = parseFloat(this.value);
      if (isNaN(v)) { syncMarkPop(); return; }
      markEdit(function (s) { s.w = Math.max(0.2, Math.min(72, v)); });
    });
    $('mpStyle').addEventListener('change', function () {
      const v = +this.value; markEdit(function (s) { if (v) s.d = v; else delete s.d; });
    });
    $('mpCap').addEventListener('change', function () {
      const v = +this.value; markEdit(function (s) { if (v === 1) delete s.cap; else s.cap = v; });
    });
    $('mpJoin').addEventListener('change', function () {
      const v = +this.value; markEdit(function (s) { if (v === 1) delete s.j; else s.j = v; });
    });
    $('mpFont').addEventListener('change', function () {
      const v = this.value; markEdit(function (s) { s.f = v; dropRuns(s, ['f']); });
    });
    /* with some bold and some not, the first press makes them all bold */
    const allOf = function (k) {
      const it = S.sel && S.sel.it;
      return !!it && selList().every(function (i) { const m = it.shapes[i]; return !m || m.t !== 'text' || !!m[k]; });
    };
    const allOrSel = function (k) { const look = editingSel() ? textLook() : null; return look ? !!look[k] : allOf(k); };
    $('mpBold').addEventListener('click', function () { const on = !allOrSel('b'); markEdit(function (s) { s.b = on; dropRuns(s, ['b']); }); });
    $('mpItal').addEventListener('click', function () { const on = !allOrSel('i'); markEdit(function (s) { s.i = on; dropRuns(s, ['i']); }); });
    $('mpSize').addEventListener('change', function () {
      const v = parseFloat(this.value);
      if (isNaN(v)) { syncMarkPop(); return; }
      markEdit(function (s) { s.size = Math.max(4, Math.min(300, v)); dropRuns(s, ['size']); });
    });
    $('mpAngle').addEventListener('change', function () {
      const v = parseFloat(this.value);
      if (isNaN(v)) { syncMarkPop(); return; }
      /* several: they turn together by the number typed (it reads 0 again after) */
      if (selList().length > 1) { turnSelection(v); return; }
      markEdit(function (s) { setMarkAngle(s, v); });
    });
    ['mpOpacity', 'mpWidth', 'mpSize', 'mpAngle'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Escape') this.blur();
      });
    });
    $('mpDel').addEventListener('click', function () { deleteSelected(); });
    $('mpFront').addEventListener('click', function () { stackSelected('front'); });
    $('mpBack').addEventListener('click', function () { stackSelected('back'); });
  }

  /* ---------------- the colour palette ----------------
     Laid out like Office's: each theme colour over five of its own tints and
     shades, then the standard row, the colours used lately, and a custom
     picker. Square swatches, so a grid of sixty still reads at a glance. */
  function mixHex(hex, to, k) {           /* k of the way from hex to the colour `to` */
    function rgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
    const a = rgb(hex), b = rgb(to);
    function ch(x, y) { return Math.round(x + (y - x) * k); }
    return '#' + [ch(a[0], b[0]), ch(a[1], b[1]), ch(a[2], b[2])]
      .map(function (v) { return v.toString(16).padStart(2, '0'); }).join('').toUpperCase();
  }
  function shadesOf(c) {
    if (c === '#FFFFFF') return [0.05, 0.15, 0.25, 0.35, 0.5].map(function (k) { return mixHex(c, '#000000', k); });
    if (c === '#000000') return [0.5, 0.35, 0.25, 0.15, 0.05].map(function (k) { return mixHex(c, '#FFFFFF', 1 - k); });
    return [mixHex(c, '#FFFFFF', 0.8), mixHex(c, '#FFFFFF', 0.6), mixHex(c, '#FFFFFF', 0.4),
            mixHex(c, '#000000', 0.25), mixHex(c, '#000000', 0.5)];
  }
  const RECENT_KEY = 'adpdf.recentColors';
  function recentColors() {
    try { return (JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') || []).slice(0, 10); } catch (e) { return []; }
  }
  function noteRecent(c) {
    c = String(c).toUpperCase();
    const list = recentColors().filter(function (x) { return x !== c; });
    list.unshift(c);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 10))); } catch (e) { /* private window */ }
  }
  /** Fill host with the full palette; onPick(colour) is called with the choice. */
  function buildPalette(host, current, onPick) {
    const cur = String(current || '').toUpperCase();
    function sq(c) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'psq'; b.style.background = c; b.title = c;
      b.dataset.c = c;
      if (c.toUpperCase() === cur) b.classList.add('on');
      b.addEventListener('click', function (e) { e.stopPropagation(); noteRecent(c); onPick(c); });
      return b;
    }
    function head(t) { const h = document.createElement('div'); h.className = 'phead'; h.textContent = t; host.appendChild(h); }
    function grid(list, cls) {
      const g = document.createElement('div'); g.className = 'pgrid' + (cls ? ' ' + cls : '');
      list.forEach(function (c) { g.appendChild(sq(c)); });
      host.appendChild(g);
    }
    head('Theme colours');
    grid(COLORS, 'base');
    const cols = COLORS.map(shadesOf);
    const shades = [];
    for (let r = 0; r < 5; r++) cols.forEach(function (s) { shades.push(s[r]); });
    grid(shades, 'shades');
    head('Standard colours');
    grid(STD_COLORS);
    const rec = recentColors();
    if (rec.length) { head('Recent'); grid(rec); }
    /* anything else: the system picker, or a hex code typed straight in */
    const row = document.createElement('div'); row.className = 'pcustom';
    const pick = document.createElement('input'); pick.type = 'color';
    pick.value = /^#[0-9A-F]{6}$/i.test(cur) ? cur.toLowerCase() : '#e2483d';
    pick.title = 'Custom colour';
    const hex = document.createElement('input'); hex.type = 'text'; hex.maxLength = 7;
    hex.value = /^#[0-9A-F]{6}$/i.test(cur) ? cur : ''; hex.placeholder = '#RRGGBB';
    hex.setAttribute('aria-label', 'Hex colour');
    const ok = document.createElement('button'); ok.type = 'button'; ok.className = 'btn'; ok.textContent = 'Use';
    function useHex(v) {
      v = String(v).trim(); if (v[0] !== '#') v = '#' + v;
      if (!/^#[0-9A-F]{6}$/i.test(v)) { hex.classList.add('bad'); return; }
      v = v.toUpperCase(); noteRecent(v); onPick(v);
    }
    pick.addEventListener('input', function () { hex.value = pick.value.toUpperCase(); hex.classList.remove('bad'); });
    pick.addEventListener('change', function () { useHex(pick.value); });
    hex.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') useHex(hex.value); });
    hex.addEventListener('click', function (e) { e.stopPropagation(); });
    pick.addEventListener('click', function (e) { e.stopPropagation(); });
    ok.addEventListener('click', function (e) { e.stopPropagation(); useHex(hex.value || pick.value); });
    const lab = document.createElement('span'); lab.className = 'plab'; lab.textContent = 'Custom';
    /* or a colour already on the page: the eyedropper (js/colordlg.js) */
    const eye = document.createElement('button');
    eye.type = 'button'; eye.className = 'peye'; eye.title = 'Pick a colour from the page';
    eye.setAttribute('aria-label', 'Pick a colour from the page');
    eye.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 4.5l5 5M4 20l1.5-4.5 9-9 3 3-9 9z"/></svg>';
    eye.addEventListener('click', function (e) {
      e.stopPropagation();
      host.style.visibility = 'hidden';
      window.ADDPDF.pickColour(function (c) {
        host.style.visibility = '';
        if (c) useHex(c);
      });
    });
    row.appendChild(lab); row.appendChild(pick); row.appendChild(eye); row.appendChild(hex); row.appendChild(ok);
    host.appendChild(row);
  }
  /* so any module can offer this same palette — theme colours, shades,
     standard colours, recent, hex, the eyedropper and the full custom
     dialog (js/colordlg.js) behind the browser's <input type="color"> */
  EXT.buildPalette = buildPalette;

  /* the colour picker shared by Fill and Border */
  let swFor = null;
  /** A closed shape, which takes a fill and can do without its outline: a
      box, circle or cloud, a shape from Edit Object or Pathfinder, and a
      Continuous Line or Pen path once closed. */
  function closedShape(s) {
    return s.t === 'rect' || s.t === 'ellipse' || s.t === 'cloud' || s.t === 'vpath' ||
      (s.t === 'poly' && !!EXT.polyClosed && EXT.polyClosed(s)) ||
      (s.t === 'pen' && !!EXT.penClosed && EXT.penClosed(s));
  }
  function openSwatches(key, anchor) {
    const s = selShape(); if (!s) return;
    const pop = $('mpSwatches');
    if (swFor === key && !pop.hidden) { closeSwatches(); return; }
    swFor = key;
    pop.innerHTML = '';
    pop.classList.add('palette');
    if (key === 'fill') {
      const n = document.createElement('button');
      n.type = 'button';
      n.className = 'pnofill' + (s.fill ? '' : ' on');
      n.title = 'No fill'; n.setAttribute('aria-label', 'No fill');
      n.addEventListener('click', function (e) {
        e.stopPropagation(); markEdit(function (x) { delete x.fill; delete x.grad; }); closeSwatches();
      });
      pop.appendChild(n);
    }
    /* any closed shape can drop its outline and keep just the fill */
    /* text: no background, just the letters */
    if (key === 'bg') {
      const n = document.createElement('button');
      n.type = 'button';
      n.className = 'pnofill' + (s.bg ? '' : ' on');
      n.title = 'No background'; n.setAttribute('aria-label', 'No background');
      n.addEventListener('click', function (e) {
        e.stopPropagation(); markEdit(function (x) { delete x.bg; delete x.bgOp; }); closeSwatches();
      });
      pop.appendChild(n);
    }
    if (key === 'c' && closedShape(s)) {
      const n = document.createElement('button');
      n.type = 'button';
      n.className = 'pnofill' + (s.nos ? ' on' : '');
      n.title = 'No border'; n.setAttribute('aria-label', 'No border');
      n.addEventListener('click', function (e) {
        e.stopPropagation(); markEdit(function (x) { x.nos = true; }); closeSwatches();
      });
      pop.appendChild(n);
    }
    const look0 = key === 'c' && editingSel() ? textLook() : null;
    buildPalette(pop, look0 ? (look0.c || '') : s[key], function (c) {
      /* a plain colour picked for the fill takes the place of a gradient */
      markEdit(function (x) { x[key] = c; if (key === 'c') delete x.nos; if (key === 'fill') delete x.grad; });
      closeSwatches();
    });
    pop.hidden = false;
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left)) + 'px';
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    pop.style.top = top + 'px';
  }
  function closeSwatches() { swFor = null; const p = $('mpSwatches'); if (p) p.hidden = true; }
  document.addEventListener('click', function (e) {
    if (!e.target.closest('#mpSwatches') && !e.target.closest('.cbtn')) closeSwatches();
  });

  /* A mark drawn between two points — a line, an arrow, a dimension, an arc —
     turns by turning those points: it has no rotation of its own to set. */
  function turnsByEnds(t) { return t === 'line' || t === 'arrow' || EXT.handleKind[t] === 'line'; }
  /* the angle a mark reads as, and how to set it */
  function markAngle(s) {
    if (turnsByEnds(s.t)) {
      return Math.atan2(s.b[1] - s.a[1], s.b[0] - s.a[0]) * 180 / Math.PI;
    }
    return s.r || 0;
  }
  function setMarkAngle(s, deg) {
    if (turnsByEnds(s.t)) {
      const c = shapeMid(s), turn = deg - markAngle(s);
      s.a = rotPt(s.a, c, turn);
      s.b = rotPt(s.b, c, turn);
      return;
    }
    const v = ((deg % 360) + 360) % 360;
    if (v) s.r = v; else delete s.r;
  }

  function markPopDocked() {
    const p = $('markPop');
    return !!(p && p.closest && p.closest('.rprops'));
  }
  /* a value the selection does not share (syncMarkPop) */
  const MIXED = { mixed: true };
  function sameVal(a, b) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6;
    return false;
  }
  /** an input showing v, or empty with "Mixed" in grey; never while it is
      being typed in */
  function mixedInput(el, v) {
    if (!el) return;
    const mixed = v === MIXED;
    el.classList.toggle('mixed', mixed);
    el.placeholder = mixed ? 'Mixed' : '';
    if (document.activeElement !== el) el.value = mixed ? '' : String(v);
  }
  /** a menu on v, or on a "Mixed" entry of its own that cannot be picked */
  function mixedSelect(el, v) {
    if (!el) return;
    let o = el.querySelector('option[data-mixed]');
    if (v === MIXED) {
      if (!o) {
        o = document.createElement('option');
        o.dataset.mixed = '1'; o.value = ''; o.textContent = 'Mixed'; o.disabled = true; o.hidden = true;
        el.insertBefore(o, el.firstChild);
      }
      el.value = '';
      o.selected = true;
      el.classList.add('mixed');
    } else {
      if (o) o.remove();
      el.classList.remove('mixed');
      el.value = String(v);
    }
  }
  /** the whole selection turned by deg about the middle of its box, each
      mark the way it turns, as Illustrator's Rotate field does for several */
  function turnSelection(deg) {
    if (!S.sel || !EXT.turnMark || !deg) return;
    const it = S.sel.it, list = selList().filter(function (i) { const m = it.shapes[i]; return m && !m.locked; });
    if (!list.length) return;
    const b = unionBox(list.map(function (i) { return visBox(it.shapes[i]); }));
    const c = [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
    snapshot();
    list.forEach(function (i) {
      const m = it.shapes[i], s0 = copyShape(m);
      EXT.turnMark(m, s0, c, deg);
    });
    drawShapes(it); drawThumb(it); updateMeta(); syncMarkPop();
  }
  function syncMarkPop() {
    const pop = $('markPop'), s = selShape();
    if (!s || (dragOn && !markPopDocked())) { pop.hidden = true; closeSwatches(); EXT.emit('markpop', null); return; }
    buildMarkPop();
    /* Everything selected, not only the mark last touched, as Illustrator's
       Properties panel: a control shows only when it means something for
       every one of them, and a value they do not share reads "Mixed". */
    const it0 = S.sel.it;
    const all = selList().map(function (i) { return it0.shapes[i]; }).filter(function (m) { return m && m.t !== 'pin'; });
    if (!all.length) all.push(s);
    const every = function (f) { return all.every(f); };
    const shared = function (f) {
      const v = f(all[0]);
      return all.every(function (m) { return sameVal(f(m), v); }) ? v : MIXED;
    };
    const isText = every(function (m) { return m.t === 'text'; });
    const anyText = all.some(function (m) { return m.t === 'text'; });
    /* a shape off the page fills too — a Continuous Line only once it is
       snapped shut back onto its own first point */
    const isBox = every(closedShape);
    /* a picture: no line to style (a signature, or a stamp made from one) */
    const pic = function (m) { return m.t === 'sig' || m.t === 'istamp'; };
    const isPic = all.some(pic);
    const count = all.length;
    const oneType = every(function (m) { return m.t === s.t; });
    const grouped = count > 1 && s.grp != null && every(function (m) { return m.grp === s.grp; }) &&
      groupMembers(it0, S.sel.i).length === count;
    $('mpTitle').textContent = count === 1 ? (MARK_NAME[s.t] || 'Mark')
      : grouped ? 'Group' : count + ' objects';
    $('markPop').dataset.count = String(count);
    $('markPop').dataset.kind = count === 1 ? s.t : grouped ? 'group' : oneType ? s.t : 'mixed';

    $('mpFillBtn').hidden = !isBox || anyText;
    const fillV = shared(function (m) { return m.fill ? (m.grad ? 'grad' : String(m.fill).toUpperCase()) : null; });
    $('mpFillChip').className = fillV === MIXED ? 'mixed' : s.fill ? '' : 'none';
    $('mpFillChip').style.background = fillV === MIXED ? '' : s.fill ? (s.grad ? gradCss(s.grad) : s.fill) : '';
    const strokeV = shared(function (m) { return m.nos ? null : String(m.c).toUpperCase(); });
    $('mpStrokeChip').style.background = strokeV === MIXED || s.nos ? '' : s.c;
    $('mpStrokeChip').className = strokeV === MIXED ? 'mixed' : s.nos ? 'none' : '';
    $('mpBgBtn').hidden = !isText;
    if (isText) {
      const bgV = shared(function (m) { return m.bg ? String(m.bg).toUpperCase() : null; });
      $('mpBgChip').className = bgV === MIXED ? 'mixed' : s.bg ? '' : 'none';
      $('mpBgChip').style.background = bgV === MIXED || !s.bg ? '' : s.bg;
    }
    $('mpStrokeLbl').textContent = isText ? 'Text' : isBox || every(function (m) { return m.t === 'image'; }) ? 'Border' : 'Colour';

    /* marks with no line of their own to style (a highlight, a note, a
       stamp) and marks that do not turn (those, and a pen stroke) */
    const noLineOf = function (m) { return pic(m) || m.t === 'markup' || m.t === 'note' || m.t === 'stamp' || m.t === 'text'; };
    const noTurnOf = function (m) { return m.t === 'markup' || m.t === 'note' || m.t === 'stamp' || m.t === 'ink' || m.t === 'vpath'; };
    const noLine = all.some(noLineOf);
    const noTurn = all.some(noTurnOf);
    $('mpStrokeBtn').hidden = isPic || all.some(function (m) { return m.t === 'stamp'; }) || (anyText && !isText);
    $('mpStyleWrap').hidden = noLine;
    $('mpWidthWrap').hidden = noLine;
    $('mpCapWrap').hidden = noLine;
    /* several at once turn about the middle of them all (mpAngle's change) */
    $('mpAngle').closest('.mfield').hidden = count === 1 ? noTurn : !EXT.turnMark || noTurn;
    $('mpJoinWrap').hidden = !isBox || noLine;
    $('mpText').hidden = !isText;

    if (!noLine) {
      mixedSelect($('mpStyle'), shared(function (m) { return String(m.d || 0); }));
      mixedSelect($('mpCap'), shared(function (m) { return String(shCap(m)); }));
      mixedInput($('mpWidth'), shared(function (m) { return Math.round(m.w * 10) / 10; }));
      if (isBox) mixedSelect($('mpJoin'), shared(function (m) { return String(shJoin(m)); }));
    }
    if (isText) {
      mixedSelect($('mpFont'), shared(function (m) { return m.f || 'helv'; }));
      $('mpBold').classList.toggle('on', every(function (m) { return !!m.b; }));
      $('mpItal').classList.toggle('on', every(function (m) { return !!m.i; }));
      mixedInput($('mpSize'), shared(function (m) { return Math.round(m.size * 10) / 10; }));
    }
    /* the text open in its box: what the words selected in it have */
    const look = editingSel() ? textLook() : null;
    if (look) {
      $('mpStrokeChip').style.background = look.c || '';
      $('mpStrokeChip').className = look.c ? '' : 'mixed';
      mixedSelect($('mpFont'), look.f || MIXED);
      $('mpBold').classList.toggle('on', !!look.b);
      $('mpItal').classList.toggle('on', !!look.i);
      mixedInput($('mpSize'), look.size ? Math.round(look.size * 10) / 10 : MIXED);
    }
    mixedInput($('mpOpacity'), shared(function (m) { return Math.round(shOp(m) * 100); }));
    /* one: its own angle; several: 0, and a number typed turns them all by it */
    if (count === 1) mixedInput($('mpAngle'), Math.round(markAngle(s) * 10) / 10);
    else mixedInput($('mpAngle'), 0);

    /* whatever the module that owns this mark type wants alongside: for a
       dimension that is the drawing scale, which otherwise leaves with the
       ribbon the moment the tool is put down. Only when everything selected
       is of that one kind: its controls act on each of them. */
    const extra = oneType ? EXT.markPop[s.t] : null;
    $('mpExtDiv').hidden = !extra;
    $('mpExt').hidden = !extra;
    if (extra) {
      if (extra.el && extra.el.parentNode !== $('mpExt')) {
        $('mpExt').innerHTML = '';
        $('mpExt').appendChild(extra.el);
      }
      if (extra.sync) { try { extra.sync(s); } catch (e) { console.error('[markPop ' + s.t + ']', e); } }
    }

    pop.hidden = false;
    placeMarkPop();
    EXT.emit('markpop', s);
  }

  /* park it just clear of the mark, kept inside the window */
  function placeMarkPop() {
    const pop = $('markPop'), s = selShape();
    if (!pop || pop.hidden || !s) return;
    const it = S.sel.it, vp = it.vp;
    if (!vp || !it.anno) { pop.hidden = true; return; }
    const q = s.t === 'text' ? textQuad(s, vp)
            : s.t === 'rect' ? rectCorners(s).map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); })
            : twoPoint(s) ? [vp.convertToViewportPoint(s.a[0], s.a[1]), vp.convertToViewportPoint(s.b[0], s.b[1])]
            : (function () {
                const b = markBox(s);
                return [vp.convertToViewportPoint(b.x1, b.y1), vp.convertToViewportPoint(b.x2, b.y2)];
              })();
    const r = it.anno.getBoundingClientRect();
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    q.forEach(function (p) {
      x1 = Math.min(x1, p[0]); y1 = Math.min(y1, p[1]);
      x2 = Math.max(x2, p[0]); y2 = Math.max(y2, p[1]);
    });
    const w = pop.offsetWidth, h = pop.offsetHeight, pad = 10;
    let left = r.left + (x1 + x2) / 2 - w / 2;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    let top = r.top + y2 + 34;                                  /* clear of the turn grip */
    if (top + h > window.innerHeight - pad) top = r.top + y1 - h - 34;
    top = Math.max(pad, Math.min(window.innerHeight - h - pad, top));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }
  function hideMarkPop() { const p = $('markPop'); if (p) p.hidden = true; closeSwatches(); }

  /** What a mark covers on the page, in PDF points: its points' box, except
      that text covers its whole footprint (not just its anchor) and a box
      turned by its own angle covers its turned corners. */
  function visBox(s) {
    let P = null;
    if (s.t === 'text' && s.a) {
      const r = textRect(s), c = rotCenter(s);
      P = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
      if (s.r) P = P.map(function (p) { return rotPt(p, c, s.r); });
    } else if (s.r && twoPoint(s) && !turnsByEnds(s.t)) {
      P = rectCorners(s);
    }
    if (!P) return markBox(s);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    P.forEach(function (p) {
      x1 = Math.min(x1, p[0]); y1 = Math.min(y1, p[1]);
      x2 = Math.max(x2, p[0]); y2 = Math.max(y2, p[1]);
    });
    return { x1: x1, y1: y1, x2: x2, y2: y2 };
  }

  /** Which way the turn pointer curls, for a zone off a corner whose way out
      from the middle (on screen) is (dx, dy): 'tl', 'tr', 'br' or 'bl'. */
  function cornerOf(dx, dy) { return (dy < 0 ? 't' : 'b') + (dx < 0 ? 'l' : 'r'); }

  /* The box round a selection of several marks and its eight square grips,
     as Illustrator draws them: a corner scales both ways from the corner
     opposite (Shift keeps the proportions), a side's middle one way from
     the side opposite. Each grip carries its own point and the fixed one
     opposite, in PDF points, so a turned page needs nothing special. */
  function groupHandlesEl(it, vp, list) {
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', 'gsel');
    const boxes = list.map(function (i) { return it.shapes[i]; })
      .filter(function (s) { return s && !NOT_SELECTABLE[s.t]; }).map(visBox);
    if (!boxes.length) return g;
    const u = unionBox(boxes);
    const C = [[u.x1, u.y1], [u.x2, u.y1], [u.x2, u.y2], [u.x1, u.y2]];
    const mid = function (p, q) { return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; };
    const grips = [];
    C.forEach(function (p, i) { grips.push({ h: p, f: C[(i + 2) % 4], corner: true }); });
    C.forEach(function (p, i) {
      grips.push({ h: mid(p, C[(i + 1) % 4]), f: mid(C[(i + 2) % 4], C[(i + 3) % 4]), corner: false });
    });
    const V = C.map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
    const box = document.createElementNS(SVGNS, 'polygon');
    box.setAttribute('class', 'gbox');
    box.setAttribute('points', vpts(V));
    g.appendChild(box);
    const vc = [(V[0][0] + V[2][0]) / 2, (V[0][1] + V[2][1]) / 2];
    /* just off each corner the pointer turns, as on one mark: a drag there
       turns the whole selection about the middle of its box. Drawn first,
       under the grips. */
    const mid0 = [(u.x1 + u.x2) / 2, (u.y1 + u.y2) / 2];
    V.forEach(function (v) {
      let dx = v[0] - vc[0], dy = v[1] - vc[1];
      const len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      const z = document.createElementNS(SVGNS, 'circle');
      z.setAttribute('cx', v[0] + dx * 11); z.setAttribute('cy', v[1] + dy * 11);
      z.setAttribute('r', 11);
      z.setAttribute('class', 'rotz');
      z.dataset.cur = cornerOf(dx, dy);
      z.addEventListener('pointerdown', function (e) { beginDrag(it, S.sel.i, e, 'gturn', { c: mid0 }); });
      g.appendChild(z);
    });
    grips.forEach(function (k) {
      const ax = Math.abs(k.h[0] - k.f[0]) > 1e-6, ay = Math.abs(k.h[1] - k.f[1]) > 1e-6;
      const v = vp.convertToViewportPoint(k.h[0], k.h[1]);
      if (COARSE) {
        const pad = document.createElementNS(SVGNS, 'circle');
        pad.setAttribute('cx', v[0]); pad.setAttribute('cy', v[1]); pad.setAttribute('r', 22);
        pad.setAttribute('class', 'knpad');
        pad.addEventListener('pointerdown', function (e) {
          beginDrag(it, S.sel.i, e, 'gscale', { h: k.h, f: k.f, ax: ax, ay: ay, corner: k.corner });
        });
        g.appendChild(pad);
      }
      const el = document.createElementNS(SVGNS, 'rect');
      el.setAttribute('class', 'gkn');
      el.setAttribute('x', v[0] - 3.5); el.setAttribute('y', v[1] - 3.5);
      el.setAttribute('width', 7); el.setAttribute('height', 7);
      const sdx = v[0] - vc[0], sdy = v[1] - vc[1];
      el.dataset.cur = k.corner ? (sdx * sdy > 0 ? 'nwse' : 'nesw')
        : (Math.abs(sdx) > Math.abs(sdy) ? 'ew' : 'ns');
      el.addEventListener('pointerdown', function (e) {
        beginDrag(it, S.sel.i, e, 'gscale', { h: k.h, f: k.f, ax: ax, ay: ay, corner: k.corner });
      });
      g.appendChild(el);
    });
    return g;
  }
  /* every member of a selection scaled by (sx, sy) about the fixed point f,
     each from its state before the drag */
  function scaleGroup(it, group, f, sx, sy) {
    const fp = function (q) { return [f[0] + (q[0] - f[0]) * sx, f[1] + (q[1] - f[1]) * sy]; };
    group.forEach(function (m) {
      const sh = it.shapes[m.i], o = m.s0;
      if (!sh) return;
      scaleBy(sh, o, f, sx, sy);
      if (o.m) sh.m = fp(o.m);
      if (o.patch) {
        const a = fp([o.patch.x, o.patch.y]), b = fp([o.patch.x + o.patch.w, o.patch.y + o.patch.h]);
        sh.patch = Object.assign({}, o.patch, {
          x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1])
        });
      }
      /* text grows with its box, by the mean of the two ways */
      if (o.t === 'text' && o.size) sh.size = Math.max(2, Math.min(600, o.size * Math.sqrt(Math.abs(sx * sy))));
    });
  }

  /* The resize pointer for a grip pulling along screen angle deg: a two-
     headed arrow turned to that angle (to the nearest 15°), so on a turned
     mark it points the way the grip actually pulls, as Illustrator's does.
     At 24 and 48 pixels, sharp on any screen; made once per angle. */
  const SIZE_CUR = {};
  function sizeCursor(deg) {
    const a = ((Math.round(deg / 15) * 15) % 180 + 180) % 180;
    if (SIZE_CUR[a]) return SIZE_CUR[a];
    const d = 'M4.5 12h15M4.5 12l3.4-3.4M4.5 12l3.4 3.4M19.5 12l-3.4-3.4M19.5 12l-3.4 3.4';
    const body = "<g transform='rotate(" + a + " 12 12)'>" +
      "<path d='" + d + "' stroke='white' stroke-width='3.3' stroke-linecap='round' stroke-linejoin='round' fill='none'/>" +
      "<path d='" + d + "' stroke='black' stroke-width='1.1' stroke-linecap='round' stroke-linejoin='round' fill='none'/></g>";
    const url = function (px) {
      return 'url("data:image/svg+xml,' + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='" + px +
        "' height='" + px + "' viewBox='0 0 24 24' shape-rendering='geometricPrecision'>" + body + '</svg>') + '")';
    };
    const fall = a < 22.5 || a >= 157.5 ? 'ew-resize' : a < 67.5 ? 'nwse-resize' : a < 112.5 ? 'ns-resize' : 'nesw-resize';
    return (SIZE_CUR[a] = 'image-set(' + url(24) + ' 1x, ' + url(48) + ' 2x) 12 12, ' + fall);
  }
  /* each resize grip of g wears the arrow for its own pull: out from the
     middle of the grips, through it */
  function aimSizeCursors(g) {
    const ks = Array.prototype.filter.call(g.querySelectorAll('rect.kn'), function (k) {
      return /^(nwse|nesw|ns|ew)$/.test(k.dataset.cur || '');
    });
    if (ks.length < 2) return;
    const at = ks.map(function (k) { return [+k.getAttribute('x') + 3.5, +k.getAttribute('y') + 3.5]; });
    const cx = at.reduce(function (n, p) { return n + p[0]; }, 0) / at.length;
    const cy = at.reduce(function (n, p) { return n + p[1]; }, 0) / at.length;
    ks.forEach(function (k, i) {
      const dx = at[i][0] - cx, dy = at[i][1] - cy;
      if (Math.hypot(dx, dy) < 0.5) return;
      k.style.cursor = sizeCursor(Math.atan2(dy, dx) * 180 / Math.PI);
    });
  }

  /* the grab points drawn on the selected mark */
  function handlesEl(it, s, vp, idx) {
    const g = handlesBare(it, s, vp, idx);
    aimSizeCursors(g);
    return g;
  }
  function handlesBare(it, s, vp, idx) {
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', 'hnd');
    /* As Acrobat draws them: a round grip at each corner, a pill on each
       side lying along it, and the turn grip a blue disc with the turn
       arrow in it. */
    /* a fingertip is far wider than a grip: give it an unseen pad to land on */
    function fingerPad(v, mode, extra) {
      if (!COARSE) return;
      const pad = document.createElementNS(SVGNS, 'circle');
      pad.setAttribute('cx', v[0]); pad.setAttribute('cy', v[1]); pad.setAttribute('r', 22);
      pad.setAttribute('class', 'knpad');
      pad.addEventListener('pointerdown', function (e) { beginDrag(it, idx, e, mode, extra); });
      g.appendChild(pad);
    }
    function knob(v, mode, extra, turn) {
      fingerPad(v, mode, extra);
      /* a small square, as Illustrator draws its grips and anchor points */
      let el;
      if (turn) {
        el = document.createElementNS(SVGNS, 'circle');
        el.setAttribute('cx', v[0]); el.setAttribute('cy', v[1]); el.setAttribute('r', 9);
      } else {
        el = document.createElementNS(SVGNS, 'rect');
        el.setAttribute('x', v[0] - 3.5); el.setAttribute('y', v[1] - 3.5);
        el.setAttribute('width', 7); el.setAttribute('height', 7);
      }
      el.setAttribute('class', 'kn' + (turn ? ' turn' : ''));
      /* which cursor the grip wears: a point to drag, or a size to pull */
      el.dataset.cur = turn ? 'rotate' : (mode === 'pa' || mode === 'pb' || mode === 'pv') ? 'point' : 'nwse';
      /* which point it is, for point editing (js/vertex.js), and whether it
         is the point picked out there */
      el.dataset.mode = mode;
      if (extra != null) el.dataset.v = extra;
      const vs = EXT.vsel;
      if (mode === 'pv' && vs && vs.it === it && vs.idx === idx && vs.i === extra) el.classList.add('vsel');
      el.addEventListener('pointerdown', function (e) { beginDrag(it, idx, e, mode, extra); });
      g.appendChild(el);
      if (turn) {
        const ic = document.createElementNS(SVGNS, 'path');
        ic.setAttribute('class', 'turnic');
        ic.setAttribute('d', 'M' + (v[0] + 3.6) + ' ' + (v[1] - 2.2) + 'A4.2 4.2 0 1 0 ' + (v[0] + 3.9) + ' ' + (v[1] + 1.6) +
          'M' + (v[0] + 3.8) + ' ' + (v[1] - 5) + 'V' + (v[1] - 2) + 'H' + (v[0] + 0.8));
        g.appendChild(ic);
      }
      return el;
    }
    /* the pill on the side from p0 to p1: up and down on a level side,
       across on an upright one */
    function sideGrip(p0, p1, mode, side) {
      const mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
      const ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180 / Math.PI;
      fingerPad([mx, my], mode, side);
      const el = document.createElementNS(SVGNS, 'rect');
      el.setAttribute('x', mx - 3.5); el.setAttribute('y', my - 3.5);
      el.setAttribute('width', 7); el.setAttribute('height', 7);
      el.setAttribute('class', 'kn pill');
      const level = Math.abs(Math.cos(ang * Math.PI / 180)) >= Math.abs(Math.sin(ang * Math.PI / 180));
      el.dataset.cur = level ? 'ns' : 'ew';
      el.addEventListener('pointerdown', function (e) { beginDrag(it, idx, e, mode, side); });
      g.appendChild(el);
    }
    /* No turn grip of its own: as in Illustrator, the pointer just outside
       a corner (or a line's end) becomes the turn pointer, and dragging
       from there turns the mark about its centre. Each zone sits off the
       corner, away from the middle, so the inside of the mark still moves
       it and the grip itself still resizes. Drawn first, under the grips. */
    function turnZones(pts, mid) {
      pts.forEach(function (v) {
        let dx = v[0] - mid[0], dy = v[1] - mid[1];
        const len = Math.hypot(dx, dy) || 1;
        dx /= len; dy /= len;
        const z = document.createElementNS(SVGNS, 'circle');
        z.setAttribute('cx', v[0] + dx * 11); z.setAttribute('cy', v[1] + dy * 11);
        z.setAttribute('r', 11);
        z.setAttribute('class', 'rotz');
        z.dataset.cur = cornerOf(dx, dy);
        z.addEventListener('pointerdown', function (e) { beginDrag(it, idx, e, 'turn'); });
        g.appendChild(z);
      });
    }

    /* A module mark says whether it grips like a box or like a chord; every
       mark here is two points either way, so the drag maths is already right. */
    let kind = EXT.handleKind[s.t] || s.t;
    /* As in Illustrator, Select picks out the object, not its points: a line,
       an arrow, a dimension or a Continuous Line gets the same box with
       eight grips as anything else, and its own points (its ends, its
       corners) are Direct Selection's to drag (js/vertex.js) */
    const byPoints = kind === 'line' || kind === 'arrow' || kind === 'ends' || kind === 'verts';
    if (byPoints) kind = 'bbox';

    if (kind === 'bbox' || kind === 'point') {
      /* a box round it, turned with the mark if it was turned (frameCorners);
         'bbox' corners scale it, a 'point' mark only moves */
      const q = (kind === 'bbox' ? frameCorners(s) : (function () {
        const b = markBox(s);
        return [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];
      })()).map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
      let qx1 = Infinity, qy1 = Infinity, qx2 = -Infinity, qy2 = -Infinity;
      q.forEach(function (v) {
        qx1 = Math.min(qx1, v[0]); qy1 = Math.min(qy1, v[1]);
        qx2 = Math.max(qx2, v[0]); qy2 = Math.max(qy2, v[1]);
      });
      const pad = kind === 'point' ? 4 : 0;
      let out;
      if (pad) {
        out = document.createElementNS(SVGNS, 'rect');
        out.setAttribute('x', qx1 - pad); out.setAttribute('y', qy1 - pad);
        out.setAttribute('width', Math.max(4, qx2 - qx1 + pad * 2));
        out.setAttribute('height', Math.max(4, qy2 - qy1 + pad * 2));
      } else {
        out = document.createElementNS(SVGNS, 'polygon');
        out.setAttribute('points', vpts(q));
      }
      out.setAttribute('class', 'halo');
      g.appendChild(out);
      /* a mark made of points (a path, ink, a Pen path) turns by its points */
      const turns = (s.pts && !s.a && !s.quads) || (byPoints && (EXT.handleKind[s.t] || s.t) !== 'ends');
      if (kind === 'bbox' && turns) turnZones(q, [(qx1 + qx2) / 2, (qy1 + qy2) / 2]);
      if (kind === 'bbox') {
        q.forEach(function (v, i) { sideGrip(v, q[(i + 1) % 4], 'bside', i); });
        q.forEach(function (v, i) {
          knob(v, 'bscale', i).dataset.cur = (v[0] - (qx1 + qx2) / 2) * (v[1] - (qy1 + qy2) / 2) > 0 ? 'nwse' : 'nesw';
        });
      }
      return g;
    }
    if (kind === 'rect' || kind === 'box') {
      const q = rectCorners(s).map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
      const out = document.createElementNS(SVGNS, 'polygon');
      out.setAttribute('class', 'halo'); out.setAttribute('points', vpts(q));
      g.appendChild(out);
      /* each corner pulls along its own diagonal, as it sits on screen */
      const cx = (q[0][0] + q[2][0]) / 2, cy = (q[0][1] + q[2][1]) / 2;
      /* off each corner, as in Illustrator; a 'box' (a stamp) does not turn */
      if (kind === 'rect') turnZones(q, [cx, cy]);
      /* a mark that keeps its proportions (a picture) has no sides to pull */
      if (!(EXT.keepRatio[s.t] && EXT.keepRatio[s.t](s))) {
        q.forEach(function (v, i) { sideGrip(v, q[(i + 1) % 4], 'side', i); });
      }
      q.forEach(function (v, i) {
        knob(v, 'corner', i).dataset.cur = (v[0] - cx) * (v[1] - cy) > 0 ? 'nwse' : 'nesw';
      });
    } else if (kind === 'line' || kind === 'arrow' || kind === 'ends') {
      const a = vp.convertToViewportPoint(s.a[0], s.a[1]);
      const b = vp.convertToViewportPoint(s.b[0], s.b[1]);
      const hl = document.createElementNS(SVGNS, 'line');
      hl.setAttribute('class', 'halo');
      hl.setAttribute('x1', a[0]); hl.setAttribute('y1', a[1]);
      hl.setAttribute('x2', b[0]); hl.setAttribute('y2', b[1]);
      g.appendChild(hl);
      /* 'ends': two grips and nothing to turn — a radius or an angle is
         defined by where its points are, so rotating it means nothing */
      if (kind !== 'ends') turnZones([a, b], [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      knob(a, 'pa'); knob(b, 'pb');
    } else if (kind === 'verts') {
      /* every point of its own line or polygon, each one draggable on its
         own — a Continuous Line adjusts the way a plain Line's two ends do,
         just with as many grips as it has points */
      const vq = (s.pts || []).map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
      const hl = document.createElementNS(SVGNS, 'polyline');
      hl.setAttribute('class', 'halo');
      hl.setAttribute('points', vpts(vq));
      g.appendChild(hl);
      /* the turn pointer off the corners of the box round it */
      if (vq.length > 1) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        vq.forEach(function (v) { x1 = Math.min(x1, v[0]); y1 = Math.min(y1, v[1]); x2 = Math.max(x2, v[0]); y2 = Math.max(y2, v[1]); });
        turnZones([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], [(x1 + x2) / 2, (y1 + y2) / 2]);
      }
      vq.forEach(function (v, i) { knob(v, 'pv', i); });
    } else if (s.t === 'text') {
      /* As Illustrator shows point text: one box with eight grips. Any grip
         sizes the type from the grip opposite, which stays put (mode
         'tsize'); off each corner the pointer turns it. */
      const Q = textCorners(s);
      const q = Q.map(function (p) { return vp.convertToViewportPoint(p[0], p[1]); });
      const out = document.createElementNS(SVGNS, 'polygon');
      out.setAttribute('class', 'halo'); out.setAttribute('points', vpts(q));
      g.appendChild(out);
      const cx = (q[0][0] + q[2][0]) / 2, cy = (q[0][1] + q[2][1]) / 2;
      turnZones(q, [cx, cy]);
      const mid = function (a, b) { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
      /* area text: the grips size the frame and the text reflows in it, the
         type keeping its size (mode 'tframe') */
      const gm = s.aw && s.ah ? 'tframe' : 'tsize';
      Q.forEach(function (P, i) {
        const v = q[i];
        knob(v, gm, { h: P, f: Q[(i + 2) % 4] }).dataset.cur = (v[0] - cx) * (v[1] - cy) > 0 ? 'nwse' : 'nesw';
      });
      Q.forEach(function (P, i) {
        const P2 = Q[(i + 1) % 4], v = mid(q[i], q[(i + 1) % 4]);
        const k = knob(v, gm, { h: mid(P, P2), f: mid(Q[(i + 2) % 4], Q[(i + 3) % 4]) });
        k.classList.add('pill');
        k.dataset.cur = Math.abs(q[(i + 1) % 4][0] - q[i][0]) >= Math.abs(q[(i + 1) % 4][1] - q[i][1]) ? 'ns' : 'ew';
      });
    }
    return g;
  }

  /* ---------------- pointer drawing ---------------- */
  /* Two fingers on the page always mean zoom and pan, never a mark. The second
     one to land throws away whatever the first had started — a ghost shape, a
     pin about to be dropped, a pin mid-drag — and nothing new begins until every
     finger is off again. Pins are placed on release, not on touch, so the first
     finger of a pinch can no longer leave one behind. */
  const capPointers = new Map();
  let capBlock = false, pinDragAbort = null, pendingPin = null;

  function cancelPageGesture() {
    pendingPin = null;
    if (pinDragAbort) { const f = pinDragAbort; pinDragAbort = null; f(); }
  }
  function releasePointer(id) {
    capPointers.delete(id);
    if (!capPointers.size) capBlock = false;
  }
  document.addEventListener('pointerup', function (e) { releasePointer(e.pointerId); }, true);
  document.addEventListener('pointercancel', function (e) { releasePointer(e.pointerId); }, true);

  function bindDraw(it) {
    let start = null, ghost = null;

    /* from the page's own corner: the drawing surface reaches out over the
       pasteboard (applyBoard), the page's coordinates do not move */
    function pt(e) {
      const r = it.wrap.getBoundingClientRect();
      return [e.clientX - r.left + it.off.left, e.clientY - r.top + it.off.top];
    }
    function dropGhost() {
      if (!start && !ghost) return;
      start = null; ghost = null;
      if (EXT.snapOpStart) EXT.snapOpStart(it, null);
      drawShapes(it);
    }

    it.capture.addEventListener('pointerdown', function (e) {
      capPointers.set(e.pointerId, 1);
      if (capPointers.size >= 2) {           /* a pinch, not a mark */
        capBlock = true;
        dropGhost();
        cancelPageGesture();
        const xc = EXT.tools[S.tool];
        if (xc && xc.cancel) xc.cancel(it);   /* throw away, do not commit */
        return;
      }
      if (capBlock) return;                  /* fingers left over from a pinch */
      if (S.tool === 'select' || !it.vp) return;

      const xt = EXT.tools[S.tool];
      if (xt && xt.down) { e.preventDefault(); xt.down(it, pt(e), e); return; }

      if (S.tool === 'pin') {
        e.preventDefault();
        const at = pt(e);
        const hit = pinAt(it, at);
        if (hit >= 0) { pinDrag(it, e, hit); return; }
        /* hold it until the finger lifts, in case a second one is on its way */
        pendingPin = { it: it, at: at, x: e.clientX, y: e.clientY, id: e.pointerId };
        return;
      }
      if (S.tool === 'text') {
        e.preventDefault();
        /* on text already there: type in it, the caret where it was clicked,
           as Illustrator's Type tool does — not a new box on top of it */
        const tp = pt(e), on = textAt(it, it.vp.convertToPdfPoint(tp[0], tp[1]));
        if (on >= 0) { openEditorAt(it, on, e.clientX, e.clientY); return; }
        pendingPin = { it: it, at: tp, x: e.clientX, y: e.clientY, id: e.pointerId, text: true };
        /* a drag draws an area text frame (below): keep the pointer while it does */
        if (!isMobile()) { try { it.capture.setPointerCapture(e.pointerId); } catch (err) { /* a mouse works without it */ } }
        return;
      }
      e.preventDefault();
      try { it.capture.setPointerCapture(e.pointerId); } catch (err) { /* a mouse draws without it */ }
      const p = pt(e);
      start = it.vp.convertToPdfPoint(p[0], p[1]);
      /* object snap: start exactly on the point the marker shows */
      const s0 = S.tool !== 'crop' && EXT.snapPt ? EXT.snapPt(it, start, e) : null;
      if (s0) start = s0;
      /* the point it started from sends its own guides out while it is drawn
         (object snap tracking, js/draw.js) */
      if (S.tool !== 'crop' && EXT.snapOpStart) EXT.snapOpStart(it, start);
      ghost = {
        t: S.tool === 'crop' ? 'rect' : S.tool, a: start, b: start,
        c: S.tool === 'crop' ? '#F2C14E' : S.color,
        w: S.tool === 'crop' ? 1.2 / S.scale : S.width
      };
      drawShapes(it, ghost);
    });

    it.capture.addEventListener('pointermove', function (e) {
      /* the pinch guard has to come first: a module tool must not keep drawing
         while two fingers are zooming the page */
      const xtm = capBlock ? null : EXT.tools[S.tool];
      if (xtm && xtm.move) { xtm.move(it, pt(e), e); return; }
      if (pendingPin && pendingPin.id === e.pointerId) {
        const far = Math.hypot(e.clientX - pendingPin.x, e.clientY - pendingPin.y);
        if (pendingPin.text && !isMobile() && (pendingPin.frame || far > 6)) {
          /* the Type tool dragged: an area text frame, as Illustrator draws one */
          pendingPin.frame = frameGhost(it, pendingPin.at, pt(e), pendingPin.frame);
          return;
        }
        /* a drag, not a tap: let it go so the page can be panned instead */
        if (far > 10) { if (pendingPin.frame) pendingPin.frame.el.remove(); pendingPin = null; }
      }
      if (!start || !ghost || capBlock) return;
      const p = pt(e);
      ghost.raw = it.vp.convertToPdfPoint(p[0], p[1]);
      /* a snap point wins over Shift, as object snap does over ortho in CAD */
      ghost.snap = S.tool !== 'crop' && EXT.snapPt ? EXT.snapPt(it, ghost.raw, e) : null;
      ghost.b = ghost.snap ? ghost.snap
        : (e.shiftKey && S.tool !== 'crop') ? constrainPt(ghost.t, ghost.a, ghost.raw) : ghost.raw;
      drawShapes(it, ghost);
      if (S.tool !== 'crop' && EXT.snapReading) EXT.snapReading(it, ghost.a, ghost.b);
    });

    function finish(e) {
      const xtu = capBlock ? null : EXT.tools[S.tool];
      if (xtu && xtu.up) { xtu.up(it, pt(e), e); return; }
      if (capBlock) {
        /* the gesture was abandoned when the second finger landed; it was
           already cancelled there, and calling up() here would commit it */
        return;
      }
      const pend = pendingPin;
      if (pend && pend.id === e.pointerId && pend.it === it && !capBlock) {
        pendingPin = null;
        if (pend.text && pend.frame) {
          const fr = pend.frame;
          fr.el.remove();
          /* too small to be meant as a frame: a click, point text */
          /* too small to mean a frame: a click, which makes one of its own */
          if (fr.width < 12 || fr.height < 12) openEditor(it, pend.at, -1);
          else openEditor(it, null, -1, false, fr);
        } else if (pend.text) openEditor(it, pend.at, -1);
        else addPinAt(it, pend.at);
      }
      if (!start || !ghost) return;
      if (capBlock) { dropGhost(); return; }
      const g = ghost, shift = e && e.shiftKey;
      start = null; ghost = null;
      /* the drawing is finished: its guides and the points acquired for it go
         back, so none of them carries into the next one */
      if (EXT.snapOpStart) EXT.snapOpStart(it, null);
      if (g.raw && S.tool !== 'crop') g.b = g.snap ? g.snap : shift ? constrainPt(g.t, g.a, g.raw) : g.raw;
      if (EXT.snapHide) EXT.snapHide();
      delete g.raw; delete g.snap;
      const dx = Math.abs(g.b[0] - g.a[0]), dy = Math.abs(g.b[1] - g.a[1]);
      if (S.tool === 'crop') {
        if (dx < 12 || dy < 12) { drawShapes(it); toast('Drag a larger area to crop'); return; }
        applyCrop(it, {
          x: Math.min(g.a[0], g.b[0]), y: Math.min(g.a[1], g.b[1]), w: dx, h: dy
        }, shift);
        return;
      }
      if (dx < 2 && dy < 2) { drawShapes(it); return; }
      snapshot();
      it.shapes.push({ t: g.t, a: g.a, b: g.b, c: g.c, w: g.w });
      drawShapes(it);
      updateMeta();
      if (isMobile()) endToolOn(it);
    }
    it.capture.addEventListener('pointerup', finish);
    it.capture.addEventListener('pointercancel', function () {
      dropGhost();
      if (pendingPin && pendingPin.frame) pendingPin.frame.el.remove();
      pendingPin = null;
    });
  }

  /* On a phone a shape is finished when the finger lifts: no bar and no Done.
     The tool is put down and the new mark stays selected, so its grips and its
     settings are there at once. */
  function endToolOn(it) {
    setTool('select');
    S.sel = { it: it, i: it.shapes.length - 1 }; S.multi = null;
    marqueeDone = true;                            /* swallow the click that follows, if one does */
    setTimeout(function () { marqueeDone = false; }, 400);
    drawShapes(it);
    syncMarkPop();
  }

  stage.addEventListener('click', function (e) {
    if (marqueeDone) { marqueeDone = false; return; }   /* the end of a box drag is not a click */
    if (S.tool === 'select' && S.sel && !e.target.closest('.anno')) {
      S.sel = null; S.multi = null;
      S.items.forEach(function (x) { drawShapes(x); });
      hideMarkPop();
    }
  });

  /* A click outside the pages' space ends the work on a mark too, as in
     Acrobat and Foxit: the side panel, the status bar, or another ribbon tab
     (the Drawing Tool tab and the mark's own panel act on it, and keep it).
     Text being typed is kept and the mark let go of. */
  document.addEventListener('pointerdown', function (e) {
    if ((!S.sel && !S.editing) || !e.target.closest) return;
    /* the Layers panel works on the marks themselves, so it keeps them */
    if (e.target.closest('#railLayers, #railProps, #markPop')) return;
    const tab = e.target.closest('[role="tab"]');
    if (!e.target.closest('#rail') && !e.target.closest('#statusBar') && !(tab && tab.id !== 'ribTool')) return;
    /* text being typed is kept, then let go of */
    if (S.editing) closeEditor(true);
    S.sel = null; S.multi = null;
    S.items.forEach(function (x) { drawShapes(x); });
    hideMarkPop();
  }, true);

  /* ---- picking several marks: Ctrl+click, a box drag, Ctrl+A ---- */

  /* which page and which mark a pointer event landed on, or null */
  /* the marks' own elements, in the order of it.shapes: the frame a
     selection of several puts under them all is not one of them */
  function markKids(anno) {
    return Array.prototype.filter.call(anno.children, function (el) {
      return !(el.classList && el.classList.contains('multi-frame'));
    });
  }
  function markUnder(target) {
    const anno = target && target.closest ? target.closest('.anno') : null;
    if (!anno) return null;
    const it = S.items.filter(function (x) { return x.anno === anno; })[0];
    if (!it) return null;
    let el = target;
    while (el && el.parentNode !== anno) el = el.parentNode;
    const i = el ? markKids(anno).indexOf(el) : -1;
    if (i < 0 || i >= it.shapes.length || NOT_SELECTABLE[it.shapes[i].t] || it.shapes[i].wp || it.shapes[i].locked) return null;
    return { it: it, i: i };
  }

  /* Double-click a text box to type in it again, from Select or Text. The
     first click selects it and redraws the marks, so the element the second
     click lands on is a new one: this looks at what is under the pointer
     now, rather than relying on a listener on the old element. */
  function textUnder(e) {
    const under = document.elementFromPoint(e.clientX, e.clientY) || e.target;
    const hit = markUnder(under) || markUnder(e.target);
    return hit && hit.it.shapes[hit.i].t === 'text' ? hit : null;
  }
  /* The browser only fires dblclick when both clicks land on the same
     element, and a redraw between them gives it a different one — so the
     second press is matched here by itself: same text box, close in time
     and place. Capture, so the press never also starts a drag. */
  let lastPress = null;
  stage.addEventListener('pointerdown', function (e) {
    if ((S.tool !== 'select' && S.tool !== 'text') || S.editing || e.button !== 0) { lastPress = null; return; }
    const hit = textUnder(e);
    if (!hit) { lastPress = null; return; }
    const shape = hit.it.shapes[hit.i], now = Date.now();
    const again = lastPress && lastPress.shape === shape && now - lastPress.t < 500 &&
                  Math.hypot(e.clientX - lastPress.x, e.clientY - lastPress.y) < 6;
    lastPress = again ? null : { shape: shape, t: now, x: e.clientX, y: e.clientY };
    if (!again) return;
    e.preventDefault(); e.stopPropagation();
    openEditorAt(hit.it, hit.i, e.clientX, e.clientY);
  }, true);
  stage.addEventListener('dblclick', function (e) {
    if ((S.tool !== 'select' && S.tool !== 'text') || S.editing) return;
    const hit = textUnder(e);
    if (!hit) return;
    e.preventDefault(); e.stopPropagation();
    openEditorAt(hit.it, hit.i, e.clientX, e.clientY);
  });
  /** the topmost text mark on page it whose box holds PDF point p, or -1 */
  function textAt(it, p) {
    const pad = 3 / Math.max(0.05, S.scale);
    for (let i = it.shapes.length - 1; i >= 0; i--) {
      const s = it.shapes[i];
      if (!s || s.t !== 'text' || s.hide || s.locked) continue;
      const r = textRect(s), q = s.r ? rotPt(p, rotCenter(s), -s.r) : p;
      if (q[0] >= r.x - pad && q[0] <= r.x + r.w + pad && q[1] >= r.y - pad && q[1] <= r.y + r.h + pad) return i;
    }
    return -1;
  }
  /* Open text mark idx for typing with the caret where the pointer is, as a
     click into text does in Illustrator: the editor shows the same text in
     the same place, so the character under the pointer is found in it. */
  function openEditorAt(it, idx, x, y) {
    openEditor(it, null, idx, true);
    const ed = S.editing;
    if (!ed || !ed.el) return;
    let node = null, off = 0;
    if (document.caretPositionFromPoint) {
      const cp = document.caretPositionFromPoint(x, y);
      if (cp) { node = cp.offsetNode; off = cp.offset; }
    } else if (document.caretRangeFromPoint) {
      const cr = document.caretRangeFromPoint(x, y);
      if (cr) { node = cr.startContainer; off = cr.startOffset; }
    }
    if (!node || !ed.el.contains(node)) return;
    try {
      const sel = window.getSelection(), r = document.createRange();
      r.setStart(node, off); r.collapse(true);
      sel.removeAllRanges(); sel.addRange(r);
    } catch (err) { /* the caret stays at the end */ }
  }

  /* Shift+click (as in Illustrator), or Ctrl+click, adds a mark to the
     selection, or takes it out; a grouped mark brings its group. Capture
     phase, so it runs before the mark's own handler starts a drag.
     Shift lets that drag go on, as Illustrator does: the mark is added at
     once and the whole selection moves with it, and one already picked is
     taken out only if the pointer comes up where it went down. */
  let shiftDrop = null;
  stage.addEventListener('pointerdown', function (e) {
    shiftDrop = null;
    const mod = e.ctrlKey || e.metaKey;
    if (S.tool !== 'select' || !(mod || e.shiftKey) || e.button > 0 || S.editing) return;
    if (e.target.closest && e.target.closest('.kn, .rotz')) return;
    const hit = markUnder(e.target);
    if (!hit) return;
    const list = S.sel && S.sel.it === hit.it ? selList() : [];
    const sh = hit.it.shapes[hit.i];
    const mates = sh && sh.grp != null ? groupMembers(hit.it, hit.i) : [hit.i];
    const isIn = list.indexOf(hit.i) >= 0;
    if (!mod) {
      if (!isIn) { setGroup(hit.it, list.concat(mates)); redrawAll(); }
      else shiftDrop = { it: hit.it, mates: mates, at: Date.now() };
      return;
    }
    e.preventDefault(); e.stopPropagation();
    setGroup(hit.it, isIn
      ? list.filter(function (i) { return mates.indexOf(i) < 0; })
      : list.concat(mates));
    redrawAll();
    if (S.sel) syncMarkPop(); else hideMarkPop();
    marqueeDone = true;                            /* swallow the click that follows */
  }, true);
  document.addEventListener('pointerup', function () {
    const d = shiftDrop; shiftDrop = null;
    if (!d || S.draggedAt >= d.at || !S.sel || S.sel.it !== d.it) return;
    setGroup(d.it, selList().filter(function (i) { return d.mates.indexOf(i) < 0; }));
    redrawAll();
    if (S.sel) syncMarkPop(); else hideMarkPop();
  });

  /* A box dragged over empty page selects every mark it touches. Starting on
     the page's own text still selects that text for copying, as before —
     unless Ctrl is held, which always draws the box. */
  let marquee = null, marqueeDone = false;
  const mqBox = document.createElement('div');
  mqBox.className = 'marquee'; mqBox.hidden = true;
  document.body.appendChild(mqBox);

  stage.addEventListener('pointerdown', function (e) {
    if (S.tool !== 'select' || e.button !== 0 || S.editing) return;
    marqueeDone = false;
    const t = e.target;
    const box = t.closest ? t.closest('.pagebox') : null;
    /* on the pasteboard round a page: a box drawn there selects as well */
    const onBoard = !box && t === stage ? boardItemAt(e.clientX, e.clientY) : null;
    if (!box && !onBoard) return;
    if (t.closest('.anno') && markUnder(t)) return;          /* on a mark: that is a drag */
    if (t.closest('.kn, .texted, input, textarea, select, button, a')) return;
    if (!(e.ctrlKey || e.metaKey) && t.closest('.textLayer span')) return;
    const it = onBoard || S.items.filter(function (x) { return x.box === box; })[0];
    if (!it || !it.anno) return;
    e.preventDefault();
    marquee = { it: it, x: e.clientX, y: e.clientY, add: e.ctrlKey || e.metaKey || e.shiftKey, id: e.pointerId };
  });
  document.addEventListener('pointermove', function (e) {
    if (!marquee || e.pointerId !== marquee.id) return;
    const x1 = Math.min(marquee.x, e.clientX), y1 = Math.min(marquee.y, e.clientY);
    const w = Math.abs(e.clientX - marquee.x), h = Math.abs(e.clientY - marquee.y);
    if (!marquee.live && w < 4 && h < 4) return;
    marquee.live = true;
    mqBox.hidden = false;
    mqBox.style.left = x1 + 'px'; mqBox.style.top = y1 + 'px';
    mqBox.style.width = w + 'px'; mqBox.style.height = h + 'px';
  });
  document.addEventListener('pointerup', function (e) {
    if (!marquee || e.pointerId !== marquee.id) return;
    const m = marquee; marquee = null;
    mqBox.hidden = true;
    if (!m.live) return;                                     /* a plain click: let it deselect */
    /* the click this drag may end in is swallowed; when the browser sends
       none (down and up on different things) the next real click still counts */
    marqueeDone = true;
    setTimeout(function () { marqueeDone = false; }, 0);
    const it = m.it, r = it.anno.getBoundingClientRect();
    const bx1 = Math.min(m.x, e.clientX) - r.left, by1 = Math.min(m.y, e.clientY) - r.top;
    const bx2 = Math.max(m.x, e.clientX) - r.left, by2 = Math.max(m.y, e.clientY) - r.top;
    const picked = m.add && S.sel && S.sel.it === it ? selList() : [];
    const kids = markKids(it.anno);
    it.shapes.forEach(function (s, i) {
      if (NOT_SELECTABLE[s.t] || picked.indexOf(i) >= 0) return;
      const el = kids[i];
      if (!el || !el.getBBox) return;
      let b;
      try { b = el.getBBox(); } catch (err) { return; }
      /* touching is enough, as in Illustrator */
      if (b.x <= bx2 && b.x + b.width >= bx1 && b.y <= by2 && b.y + b.height >= by1) picked.push(i);
    });
    /* a group caught in part comes along whole */
    const grouped = [];
    picked.forEach(function (i) {
      groupMembers(it, i).forEach(function (k) { if (grouped.indexOf(k) < 0) grouped.push(k); });
    });
    setGroup(it, grouped);
    redrawAll();
    if (S.sel) syncMarkPop();
    else hideMarkPop();
  });
  document.addEventListener('pointercancel', function () { marquee = null; mqBox.hidden = true; });

  /* Ctrl+A with the Select tool: every mark on the page in view */
  document.addEventListener('keydown', function (e) {
    if (S.tool !== 'select' || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'a') return;
    if (e.target.matches && e.target.matches('input,textarea,select,[contenteditable]')) return;
    const it = S.items[S.current - 1];
    if (!it || !it.shapes.length) return;
    /* first, and alone: plain A is the Arrow tool's shortcut */
    e.preventDefault(); e.stopImmediatePropagation();
    setGroup(it, it.shapes.map(function (s, i) { return NOT_SELECTABLE[s.t] ? -1 : i; })
      .filter(function (i) { return i >= 0; }));
    redrawAll();
    if (S.sel) syncMarkPop();
  }, true);

  /* Ctrl+G groups the selected marks; Ctrl+Shift+G ungroups (js/pagemenu.js
     has the same two on its menu) */
  document.addEventListener('keydown', function (e) {
    if (S.tool !== 'select' || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'g') return;
    if (e.target.matches && e.target.matches('input,textarea,select,[contenteditable]')) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.shiftKey) ungroupSelected(); else groupSelected();
    if (S.sel) syncMarkPop();
  }, true);
  /* the panel floats over the page, so it has to follow it */
  let mpTick = 0;
  function trackMarkPop() {
    if ($('markPop').hidden) return;
    if (mpTick) return;
    mpTick = requestAnimationFrame(function () { mpTick = 0; placeMarkPop(); });
  }
  stage.addEventListener('scroll', trackMarkPop, { passive: true });
  window.addEventListener('resize', trackMarkPop);

  function deleteSelected() {
    if (!S.sel) return false;
    snapshot();
    const it = S.sel.it;
    const list = selList().sort(function (a, b) { return b - a; });   /* from the end, so indexes hold */
    list.forEach(function (i) {
      const gone = it.shapes.splice(i, 1)[0];
      if (gone && gone.t === 'pin' && gone.id === pinSel) pinSel = null;
    });
    S.sel = null; S.multi = null;
    hideMarkPop();
    drawShapes(it); updateMeta(); renderPins();
    toast(list.length > 1 ? list.length + ' marks removed' : 'Mark removed');
    return true;
  }

  /* A copy of each selected mark, a little down and to the right, selected
     in their place (the page menu's Duplicate). */
  /* Copies of marks put onto page `it`, moved by (dx, dy) points, on top:
     each an object of its own (a copied group its own group), and a
     dimension copied along with what it measures measuring the copy; one
     copied on its own stays where it was copied to. Wherever they are, on
     the page or out on the pasteboard. Answers their indexes. */
  function placeCopies(it, list, dx, dy) {
    const grpMap = {}, gidMap = {}, stamp = Date.now().toString(36);
    const made = list.map(function (s0, i) {
      const o = JSON.parse(JSON.stringify(s0));
      const c = JSON.parse(JSON.stringify(o));
      moveShape(c, o, dx, dy);
      if (c.id != null) c.id = String(c.id) + '-' + stamp + i;
      if (c.gid) { gidMap[c.gid] = c.gid + '-' + stamp + i; c.gid = gidMap[c.gid]; }
      if (c.grp != null) {
        if (!grpMap[c.grp]) grpMap[c.grp] = newGroupId();
        c.grp = grpMap[c.grp];
      }
      it.shapes.push(c);
      return it.shapes.length - 1;
    });
    made.forEach(function (i) {
      const c = it.shapes[i];
      if (!c.ref) return;
      c.ref = c.ref.map(function (r) { return r && gidMap[r.g] ? Object.assign({}, r, { g: gidMap[r.g] }) : null; });
      if (!c.ref.some(Boolean)) delete c.ref;
    });
    return made;
  }
  /* A copy of each selected mark, a little down and to the right, selected
     in their place (the page menu's Duplicate, Ctrl+D). */
  function duplicateSelected() {
    if (!S.sel) return false;
    snapshot();
    const it = S.sel.it, list = selList().sort(function (a, b) { return a - b; });
    const off = 12 / Math.max(0.2, S.scale);                          /* 12 screen pixels, in points */
    const made = placeCopies(it, list.map(function (i) { return it.shapes[i]; }), off, -off);
    setGroup(it, made);
    drawShapes(it); updateMeta();
    toast(made.length > 1 ? made.length + ' marks duplicated' : 'Mark duplicated');
    return true;
  }
  /* Copy, cut and paste of marks (Ctrl+C, X, V), on the page and the
     pasteboard alike. A paste lands where they were copied from, each one
     after the first a step further down and right, as Illustrator's does;
     on another page, at the same place on that one. */
  let markClip = null;            /* {shapes, from: item, n} */
  function copySelected(cut) {
    if (!S.sel) return false;
    const it = S.sel.it, list = selList().sort(function (a, b) { return a - b; });
    markClip = { shapes: list.map(function (i) { return JSON.parse(JSON.stringify(it.shapes[i])); }), from: it, n: 0 };
    if (cut) deleteSelected();
    return true;
  }
  function pasteMarks() {
    if (!markClip || !markClip.shapes.length) return false;
    const it = S.items[S.current - 1];
    if (!it) return false;
    if (S.tool !== 'select') setTool('select');
    snapshot();
    const step = markClip.from === it ? ++markClip.n * 12 / Math.max(0.2, S.scale) : 0;
    const made = placeCopies(it, markClip.shapes, step, -step);
    S.sel = { it: it, i: made[made.length - 1] }; S.multi = null;
    setGroup(it, made);
    drawShapes(it); updateMeta(); syncMarkPop();
    return true;
  }
  /* The selected marks restacked on their page: the last drawn is the one
     on top, on screen and in the saved file. `where` is 'front' or 'back'
     (over or under every other mark), or 'up' or 'down' (one place). */
  function stackSelected(where) {
    if (!S.sel) return false;
    const it = S.sel.it, list = selList().sort(function (a, b) { return a - b; });
    const moved = list.map(function (i) { return it.shapes[i]; });
    const rest = it.shapes.filter(function (_, i) { return list.indexOf(i) < 0; });
    /* how many of the other marks stay under the selection */
    const below = list[0];
    const at = where === 'front' ? rest.length : where === 'back' ? 0 :
      where === 'up' ? Math.min(rest.length, below + 1) : Math.max(0, below - 1);
    const next = rest.slice(0, at).concat(moved, rest.slice(at));
    if (next.every(function (m, i) { return m === it.shapes[i]; })) return false;
    snapshot();
    it.shapes = next;
    setGroup(it, moved.map(function (_, k) { return at + k; }));
    drawShapes(it); drawThumb(it);
    return true;
  }
  function frontSelected() { return stackSelected('front'); }

  /* ---- groups ----
     A persistent group, unlike the plain multi-selection S.multi already is
     (above): it survives a click elsewhere and back, the way Illustrator's
     Group does. Each member just carries the same s.grp id; clicking any one
     of them (beginDrag, below) expands the selection to the rest, so moving
     one moves them all — the same "a member of a group moves the whole
     group" machinery multi-selection already has. */
  let groupSeq = 0;
  function newGroupId() { return 'g' + Date.now().toString(36) + (groupSeq++); }
  function groupMembers(it, i) {
    const s = it.shapes[i];
    if (!s || s.grp == null) return [i];
    const out = [];
    it.shapes.forEach(function (sh, k) { if (sh && sh.grp === s.grp) out.push(k); });
    return out;
  }
  function groupSelected() {
    if (!S.sel) return false;
    const it = S.sel.it, list = selList();
    if (list.length < 2) return false;
    snapshot();
    const gid = newGroupId();
    list.forEach(function (i) { const s = it.shapes[i]; if (s) s.grp = gid; });
    setGroup(it, list);
    drawShapes(it); updateMeta();
    toast(list.length + ' marks grouped');
    return true;
  }
  function ungroupSelected() {
    if (!S.sel) return false;
    const it = S.sel.it, s = it.shapes[S.sel.i];
    if (!s || s.grp == null) return false;
    const list = groupMembers(it, S.sel.i);
    snapshot();
    list.forEach(function (i) { const sh = it.shapes[i]; if (sh) delete sh.grp; });
    setGroup(it, list);
    drawShapes(it); updateMeta();
    toast('Ungrouped');
    return true;
  }

  /* ---------------- photo pins (site photo locations) ---------------- */
  /* A pin is a shape {t:'pin', a:[x,y], id} so it moves, rotates, undoes and is
     removed together with its page. The location it points at — number, reference,
     photos — lives in S.locs, so undoing a delete brings the photos back too. */
  const PIN_R = 8;                 /* pin radius in PDF points */
  const PIN_COLOR = '#E03616';
  let pinSel = null;               /* id of the location open in the editor */
  let pinEdFor = null;             /* id the editor fields were last filled from */

  function uid() { return 'L' + Math.random().toString(36).slice(2, 9); }

  /* every pin in reading order: {it, idx, s, L, page} */
  function livePins() {
    const out = [];
    S.items.forEach(function (it, pi) {
      it.shapes.forEach(function (s, idx) {
        if (s.t === 'pin' && S.locs[s.id]) out.push({ it: it, idx: idx, s: s, L: S.locs[s.id], page: pi + 1 });
      });
    });
    return out;
  }
  function findPin(id) {
    const all = livePins();
    for (let i = 0; i < all.length; i++) if (all[i].s.id === id) return all[i];
    return null;
  }
  function nextNum() {
    let m = 0;
    livePins().forEach(function (p) { const v = parseInt(p.L.n, 10); if (!isNaN(v) && v > m) m = v; });
    return String(m + 1);
  }
  function pinRadius() { return Math.max(9, PIN_R * S.scale); }
  /* The pin stands with its tip on the spot; the number sits in its head,
     PIN_LIFT radii above. */
  const PIN_LIFT = 1.8;
  function pinPath(x, y, r) {
    const h = r * PIN_LIFT, t = Math.sqrt(h * h - r * r);
    const dx = t * r / h, dy = t * t / h;
    return 'M' + x + ' ' + y + 'L' + (x - dx) + ' ' + (y - dy) +
      'A' + r + ' ' + r + ' 0 1 1 ' + (x + dx) + ' ' + (y - dy) + 'Z';
  }

  function pinEl(it, s, vp, idx) {
    const L = S.locs[s.id] || { n: '?', ref: '', photos: [] };
    const p = vp.convertToViewportPoint(s.a[0], s.a[1]);
    const r = pinRadius();
    const selected = idx >= 0 && S.sel && S.sel.it === it && S.sel.i === idx;
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', 'pin');
    const lit = selected || (idx >= 0 && pinSel === s.id);
    if (lit) {
      const spot = document.createElementNS(SVGNS, 'ellipse');
      spot.setAttribute('cx', p[0]); spot.setAttribute('cy', p[1]);
      spot.setAttribute('rx', r * 0.8); spot.setAttribute('ry', r * 0.3);
      spot.setAttribute('fill', 'rgba(123,92,255,.35)');
      g.appendChild(spot);
    }
    const c = document.createElementNS(SVGNS, 'path');
    c.setAttribute('d', pinPath(p[0], p[1], r));
    c.setAttribute('fill', PIN_COLOR);
    c.setAttribute('stroke', lit ? '#7B5CFF' : '#FFFFFF');
    c.setAttribute('stroke-width', Math.max(1.5, r * (lit ? 0.26 : 0.18)));
    c.setAttribute('stroke-linejoin', 'round');
    g.appendChild(c);
    const label = String(L.n == null ? '' : L.n);
    const t = document.createElementNS(SVGNS, 'text');
    const fs = r * (label.length <= 2 ? 1.05 : 2.1 / label.length);
    t.setAttribute('x', p[0]); t.setAttribute('y', p[1] - r * PIN_LIFT + fs * 0.36);
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('font-size', fs);
    t.setAttribute('font-weight', '700');
    t.setAttribute('font-family', 'Helvetica, Arial, sans-serif');
    t.setAttribute('fill', '#FFFFFF');
    t.textContent = label;
    g.appendChild(t);
    if (idx >= 0) {
      const tip = document.createElementNS(SVGNS, 'title');
      tip.textContent = (L.ref || 'Location ' + label) + ' — ' + L.photos.length + ' photo(s)';
      g.appendChild(tip);
      g.addEventListener('click', function (e) {
        if (S.tool !== 'select') return;
        e.stopPropagation();
        selectPin(it, idx);
        if (L.photos.length) openLb(s.id, 0);
        else { showPinPanel(); toast('No photos on this pin yet · <b>Add photos</b> in the panel'); }
      });
    }
    return g;
  }

  function redrawAll() { S.items.forEach(function (x) { drawShapes(x); }); }

  function selectPin(it, idx) {
    const s = it.shapes[idx];
    S.sel = { it: it, i: idx };
    pinSel = s ? s.id : null;
    redrawAll(); renderPins();
  }

  /* bring the pin panel forward, ready for the reference to be typed */
  function showPinPanel(focusRef) {
    setRail(true);
    switchTab('pins');
    if (focusRef && pinSel && !isMobile()) {
      setTimeout(function () {
        const f = $('pe_ref');
        if (f && !$('pinEd').hidden) f.focus();
      }, 30);
    }
  }

  /* pin tool: press on a pin to drag it, tap it to edit, tap blank paper to add one */
  function pinAt(it, at) {
    const r = pinRadius();
    for (let i = it.shapes.length - 1; i >= 0; i--) {
      const s = it.shapes[i];
      if (s.t !== 'pin') continue;
      const q = it.vp.convertToViewportPoint(s.a[0], s.a[1]);
      /* its head, or the stem down to the tip */
      if (Math.hypot(q[0] - at[0], q[1] - r * PIN_LIFT - at[1]) <= r + 4 ||
          (Math.abs(q[0] - at[0]) <= r * 0.5 && at[1] <= q[1] + 4 && at[1] >= q[1] - r * PIN_LIFT)) return i;
    }
    return -1;
  }

  function addPinAt(it, at) {
    snapshot();
    const L = { id: uid(), n: nextNum(), ref: '', desc: '', boq: '', note: '', photos: [] };
    S.locs[L.id] = L;
    const vx = Math.max(0, Math.min(it.vp.width, at[0]));
    const vy = Math.max(0, Math.min(it.vp.height, at[1]));
    it.shapes.push({ t: 'pin', a: it.vp.convertToPdfPoint(vx, vy), id: L.id });
    /* one pin per Add pin: the tool lets go, so a stray tap cannot drop another */
    setTool('select');
    selectPin(it, it.shapes.length - 1);
    updateMeta();
    showPinPanel(true);
    toast('Pin <b>' + esc(L.n) + '</b> added');
  }

  /* dragging a pin that is already there — a second finger abandons the move */
  function pinDrag(it, e, hit) {
    const cap = it.capture, s0 = it.shapes[hit];
    const x0 = e.clientX, y0 = e.clientY;
    const q0 = it.vp.convertToViewportPoint(s0.a[0], s0.a[1]);
    let moved = false, dead = false;
    try { cap.setPointerCapture(e.pointerId); } catch (err) { /* mouse works without it */ }
    function move(ev) {
      if (dead || capBlock) return;
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      if (!moved) { moved = true; snapshot(); }
      /* the pin moves by what the pointer moved: it was held by its head */
      const vx = Math.max(0, Math.min(it.vp.width, q0[0] + ev.clientX - x0));
      const vy = Math.max(0, Math.min(it.vp.height, q0[1] + ev.clientY - y0));
      it.shapes[hit] = Object.assign({}, s0, { a: it.vp.convertToPdfPoint(vx, vy) });
      drawShapes(it);
    }
    function detach() {
      cap.removeEventListener('pointermove', move);
      cap.removeEventListener('pointerup', up);
      cap.removeEventListener('pointercancel', up);
      pinDragAbort = null;
    }
    function up() {
      detach();
      if (dead) return;
      selectPin(it, hit);
      if (moved) { updateMeta(); toast('Pin moved'); }
      else showPinPanel(true);
    }
    pinDragAbort = function () {
      dead = true;
      if (moved) { it.shapes[hit] = s0; drawShapes(it); }   /* put it back */
      detach();
    };
    cap.addEventListener('pointermove', move);
    cap.addEventListener('pointerup', up);
    cap.addEventListener('pointercancel', up);
  }

  function deletePin(id) {
    const p = findPin(id);
    if (!p) return;
    snapshot();
    p.it.shapes.splice(p.idx, 1);
    if (S.sel && S.sel.it === p.it) S.sel = null;
    if (pinSel === id) pinSel = null;
    drawShapes(p.it); updateMeta(); renderPins();
    toast('Pin removed');
  }

  /* sidebar list + editor */
  const PIN_CAM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h4l2-3h4l2 3h4v11H4z"/><circle cx="12" cy="13" r="3.500"/></svg>';
  const PIN_BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
  function renderPins() {
    const list = $('pinList');
    if (!list) return;
    const pins = livePins();
    const np = pins.reduce(function (a, p) { return a + p.L.photos.length; }, 0);
    $('pinCount').textContent = pins.length ? pins.length : '';
    $('pinCount').title = np + (np === 1 ? ' photo' : ' photos');
    if (!viewerBusy) $('pinExpGo').disabled = !pins.length;
    if (!pins.length) {
      list.innerHTML = '<div class="pinempty">No pins yet. Choose <b>+ Add pin</b> (or press <b>M</b>) ' +
        'and click the spot on a drawing, then attach site photos to it.<br><br>' +
        'Have a Site Photo project? <b>Load…</b> opens its .json or viewer .html and places its pins on the current page.</div>';
    } else {
      list.innerHTML = pins.map(function (p) {
        const sub = [p.L.desc, p.L.boq ? 'BOQ ' + p.L.boq : '', 'p.' + p.page].filter(Boolean).join(' · ');
        return '<button class="loc' + (p.s.id === pinSel ? ' on' : '') + '" data-id="' + esc(p.s.id) + '">' +
          '<span class="num">' + esc(p.L.n) + '</span>' +
          '<span class="txt"><span class="ref">' + esc(p.L.ref || '(no reference)') + '</span>' +
          '<span class="sub">' + esc(sub) + '</span></span>' +
          '<span class="cnt">' + PIN_CAM + p.L.photos.length + '</span>' +
          (p.s.id === pinSel ? '<span class="rm" data-a="del" title="Delete pin" aria-label="Delete pin">' + PIN_BIN + '</span>' : '') +
          '</button>';
      }).join('');
    }
    fillPinEditor();
  }

  function fillPinEditor() {
    const ed = $('pinEd');
    const p = pinSel ? findPin(pinSel) : null;
    if (!p) { ed.hidden = true; return; }
    ed.hidden = false;
    const L = p.L, same = pinEdFor === L.id;
    pinEdFor = L.id;
    [['pe_n', 'n'], ['pe_ref', 'ref'], ['pe_desc', 'desc'], ['pe_boq', 'boq'], ['pe_note', 'note']]
      .forEach(function (f) {
        /* leave a field alone while it is being typed in for this same pin */
        if (!same || document.activeElement !== $(f[0])) $(f[0]).value = L[f[1]] || '';
      });
    const g = $('pe_ph');
    if (!L.photos.length) {
      g.innerHTML = '';
    } else {
      g.innerHTML = L.photos.map(function (ph, k) {
        return '<figure data-k="' + k + '"><img src="' + esc(ph.src) + '" alt="' + esc(ph.cap || '') + '" title="' +
          esc(ph.cap || '') + '" data-a="view"><div class="ops">' +
          '<span data-a="l" title="Move left">&#8249;</span><span data-a="r" title="Move right">&#8250;</span>' +
          '<span data-a="mark" title="Mark up / measure this photo">&#9998;</span>' +
          '<span data-a="rep" title="Replace">&#8635;</span>' +
          '<span class="del" data-a="del" title="Remove">&times;</span></div></figure>';
      }).join('');
    }
  }

  $('pinList').addEventListener('click', function (e) {
    const b = e.target.closest('.loc'); if (!b) return;
    const p = findPin(b.dataset.id); if (!p) return;
    if (e.target.closest('[data-a="del"]')) { askDeletePin(p); return; }
    selectPin(p.it, p.idx);
    goTo(p.page);
    /* and the pin itself in the middle of the view */
    setTimeout(function () {
      const q = p.it.vp.convertToViewportPoint(p.s.a[0], p.s.a[1]);
      stage.scrollTop = p.it.box.offsetTop + p.it.wrap.offsetTop + q[1] - p.it.off.top - stage.clientHeight / 2;
      stage.scrollLeft = Math.max(0, p.it.box.offsetLeft + q[0] - p.it.off.left - stage.clientWidth / 2);
    }, 40);
  });

  [['pe_n', 'n'], ['pe_ref', 'ref'], ['pe_desc', 'desc'], ['pe_boq', 'boq'], ['pe_note', 'note']]
    .forEach(function (f) {
      $(f[0]).addEventListener('input', function () {
        const p = pinSel ? findPin(pinSel) : null; if (!p) return;
        p.L[f[1]] = this.value;
        if (f[1] === 'n') drawShapes(p.it);
        const row = $('pinList').querySelector('.loc.on');
        if (row) {
          row.querySelector('.num').textContent = p.L.n;
          row.querySelector('.ref').textContent = p.L.ref || '(no reference)';
          row.querySelector('.sub').textContent =
            [p.L.desc, p.L.boq ? 'BOQ ' + p.L.boq : '', 'p.' + p.page].filter(Boolean).join(' · ');
        }
      });
      $(f[0]).addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Escape') this.blur();
      });
    });

  let replaceIdx = -1;
  $('pe_ph').addEventListener('click', function (e) {
    const t = e.target.closest('[data-a]'); if (!t) return;
    const fig = t.closest('figure'); if (!fig) return;
    const p = pinSel ? findPin(pinSel) : null; if (!p) return;
    const k = +fig.dataset.k, ph = p.L.photos, a = t.dataset.a;
    if (a === 'view') { openLb(p.s.id, k); return; }
    if (a === 'mark') { openPm(p.L, k); return; }
    if (a === 'rep') { replaceIdx = k; $('pinOneIn').click(); return; }
    if (a === 'del') ph.splice(k, 1);
    else if (a === 'l' && k > 0) ph.splice(k - 1, 0, ph.splice(k, 1)[0]);
    else if (a === 'r' && k < ph.length - 1) ph.splice(k + 1, 0, ph.splice(k, 1)[0]);
    else return;
    drawShapes(p.it); renderPins();
  });

  /* paint(ctx, w, h) draws on the photo before it is encoded — the camera
     stamp uses it, so the date is part of the picture itself */
  function shrink(file, max, q, paint) {
    return new Promise(function (res, rej) {
      const u = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        let w = im.naturalWidth, h = im.naturalHeight;
        const k = Math.min(1, max / Math.max(w, h));
        w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d');
        g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, w, h);
        g.drawImage(im, 0, 0, w, h);
        if (paint) paint(g, w, h);
        URL.revokeObjectURL(u);
        res({ src: c.toDataURL('image/jpeg', q), cap: (file.name || '').replace(/\.[^.]+$/, '') });
      };
      im.onerror = function () { URL.revokeObjectURL(u); rej(new Error('Could not read ' + file.name)); };
      im.src = u;
    });
  }

  /* stamp: true for shots from the device camera app, which get the same
     date and text as the live camera — stamped with when the file was made */
  async function addPhotoFiles(files, stamp) {
    const p = pinSel ? findPin(pinSel) : null; if (!p || !files.length) return;
    toast('Adding ' + files.length + ' photo(s)…');
    let ok = 0;
    for (const f of files) {
      const when = new Date(f.lastModified || Date.now());
      const lines = stamp ? stampLines(p, when) : [];
      try {
        const ph = await shrink(f, 1500, 0.72, lines.length ? function (g, w, h) { paintStamp(g, w, h, lines); } : null);
        if (stamp) ph.cap = camStamp(when);
        p.L.photos.push(ph); ok++;
      }
      catch (err) { toast(esc(err.message), true); }
    }
    drawShapes(p.it); renderPins(); updateMeta();
    toast('<b>' + ok + '</b> photo(s) added to pin ' + esc(p.L.n));
  }

  $('pe_add').addEventListener('click', function () { if (pinSel) $('pinPhotoIn').click(); });
  $('pinPhotoIn').addEventListener('change', function (e) {
    const files = Array.prototype.slice.call(e.target.files || []); e.target.value = '';
    addPhotoFiles(files);
  });
  $('pinCamIn').addEventListener('change', function (e) {
    const files = Array.prototype.slice.call(e.target.files || []); e.target.value = '';
    addPhotoFiles(files, true);
  });
  $('pinOneIn').addEventListener('change', async function (e) {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    const p = pinSel ? findPin(pinSel) : null;
    if (!f || !p || replaceIdx < 0) return;
    try { p.L.photos[replaceIdx] = await shrink(f, 1500, 0.72); renderPins(); toast('Photo replaced'); }
    catch (err) { toast(esc(err.message), true); }
    replaceIdx = -1;
  });
  const UNIT_END = /[a-z°"']$/i;   /* a size that already names its own unit
                                         is left exactly as typed */
  /* ---- marking up a site photo ----
     Marks are kept in 0..1 coordinates across the photo, so one set of numbers
     draws correctly in the editor, on the thumbnail and at full resolution when
     the photo is flattened. The picture and its canvas are sized here in JS to
     exactly the fitted photo: left to CSS, a portrait photo came out taller
     than its canvas, the marks were stretched to fit, and every mark moved
     when it was saved.
     The flattened image goes in ph.src, which is what the PDF, the viewer and
     the lightbox read. The clean photo and the marks stay in ph.orig/ph.marks,
     so the marks can be picked up and changed again later. */
  const PM = { ph: null, loc: null, k: -1, marks: [], tool: 'dim', color: '#E2483D',
               img: null, src: '', draw: null, pending: null,
               /* Select tool: which mark is picked up, and what the drag is
                  doing to it. editIdx is set while the value box is retyping
                  an existing mark rather than naming a new one. */
               sel: -1, grab: null, editIdx: -1,
               /* every change to the marks or the photo, so it can be undone */
               undo: [], redo: [], dirty: false,
               crop: null };
  const PM_LINE = { dim: 1, arrow: 1, line: 1 };   /* two ends and a turn grip */
  const PM_BOX = { rect: 1, ellipse: 1 };          /* four corner grips */

  function loadImg(src) {
    return new Promise(function (res, rej) {
      const im = new Image();
      im.onload = function () { res(im); };
      im.onerror = function () { rej(new Error('That photo could not be read')); };
      im.src = src;
    });
  }
  function headPts(ax, ay, bx, by, size) {
    const a = Math.atan2(by - ay, bx - ax), w = 0.42;
    return [[bx - size * Math.cos(a - w), by - size * Math.sin(a - w)],
            [bx - size * Math.cos(a + w), by - size * Math.sin(a + w)]];
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);         ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function clamp01(v) { return Math.max(0, Math.min(1, v)); }

  function pmClone(m) {
    const o = Object.assign({}, m, { a: m.a.slice(), b: m.b ? m.b.slice() : null });
    if (m.p) o.p = m.p.map(function (q) { return q.slice(); });
    return o;
  }
  /* run every point of a mark through f — moving, turning and cropping all do this */
  function pmMapMark(m, f) {
    const o = pmClone(m);
    o.a = f(o.a);
    if (o.b) o.b = f(o.b);
    if (o.p) o.p = o.p.map(f);
    return o;
  }
  function pmBounds(m) {
    const pts = m.p ? m.p : (m.b ? [m.a, m.b] : [m.a]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach(function (q) {
      x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]);
      x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);
    });
    return [x0, y0, x1, y1];
  }

  /* Line width and lettering are fractions of the photo, never fixed pixels,
     so the editor, the thumbnail and the full-size copy all look the same. */
  function pmLw(m, base) { return Math.max(base / 1400, (m.w || 3) * base / 1000); }
  function pmLabelBox(ctx, m, W, H) {
    const label = m.v || '';
    if (!label) return null;
    const base = Math.max(W, H), lw = pmLw(m, base);
    const fs = Math.max(base * 0.022, lw * 4.6);
    ctx.font = '700 ' + fs.toFixed(1) + 'px ' + CSS_FONT.helv;
    const tw = ctx.measureText(label).width;
    const pad = fs * 0.42, bw = tw + pad * 2, bh = fs + pad * 1.1;
    const ax = m.a[0] * W, ay = m.a[1] * H;
    const bx = m.b ? m.b[0] * W : ax, by = m.b ? m.b[1] * H : ay;
    return { cx: m.t === 'text' ? ax + bw / 2 : (ax + bx) / 2,
             cy: m.t === 'text' ? ay : (ay + by) / 2,
             w: bw, h: bh, fs: fs, lw: lw, label: label };
  }

  /* draws one set of marks onto any canvas at any size */
  function pmPaint(ctx, marks, W, H) {
    const base = Math.max(W, H);
    marks.forEach(function (m) {
      const lw = pmLw(m, base);
      const ax = m.a[0] * W, ay = m.a[1] * H;
      const bx = m.b ? m.b[0] * W : ax, by = m.b ? m.b[1] * H : ay;
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.strokeStyle = m.c; ctx.fillStyle = m.c; ctx.lineWidth = lw;

      if (PM_LINE[m.t]) {
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
        if (m.t !== 'line') {
          const hs = lw * 4.5;
          const hb = headPts(ax, ay, bx, by, hs);
          ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(hb[0][0], hb[0][1]); ctx.lineTo(hb[1][0], hb[1][1]);
          ctx.closePath(); ctx.fill();
        }
        if (m.t === 'dim') {
          const ha = headPts(bx, by, ax, ay, lw * 4.5);
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ha[0][0], ha[0][1]); ctx.lineTo(ha[1][0], ha[1][1]);
          ctx.closePath(); ctx.fill();
          /* witness ticks square to the run, the way a drawing marks an extent */
          const an = Math.atan2(by - ay, bx - ax);
          const tx = Math.sin(an) * lw * 3.2, ty = -Math.cos(an) * lw * 3.2;
          ctx.beginPath();
          ctx.moveTo(ax - tx, ay - ty); ctx.lineTo(ax + tx, ay + ty);
          ctx.moveTo(bx - tx, by - ty); ctx.lineTo(bx + tx, by + ty);
          ctx.stroke();
        }
      } else if (m.t === 'rect') {
        ctx.lineJoin = 'miter';
        ctx.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
      } else if (m.t === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse((ax + bx) / 2, (ay + by) / 2,
                    Math.max(0.5, Math.abs(bx - ax) / 2), Math.max(0.5, Math.abs(by - ay) / 2),
                    0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (m.t === 'pen' && m.p && m.p.length > 1) {
        /* through the midpoints, so a quick scribble still comes out smooth */
        const P = m.p;
        ctx.beginPath();
        ctx.moveTo(P[0][0] * W, P[0][1] * H);
        for (let i = 1; i < P.length - 1; i++) {
          const x = P[i][0] * W, y = P[i][1] * H;
          ctx.quadraticCurveTo(x, y, (x + P[i + 1][0] * W) / 2, (y + P[i + 1][1] * H) / 2);
        }
        ctx.lineTo(P[P.length - 1][0] * W, P[P.length - 1][1] * H);
        ctx.stroke();
      }

      const box = pmLabelBox(ctx, m, W, H);
      if (box) {
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = '#FFFFFF';
        roundRect(ctx, box.cx - box.w / 2, box.cy - box.h / 2, box.w, box.h, box.fs * 0.28);
        ctx.fill();
        const ink = /^#fff(fff)?$/i.test(m.c) ? '#1C1F24' : m.c;   /* white on white reads as nothing */
        ctx.lineWidth = Math.max(1, lw * 0.5); ctx.strokeStyle = ink; ctx.stroke();
        ctx.fillStyle = ink;
        ctx.fillText(box.label, box.cx, box.cy + box.fs * 0.04);
      }
      ctx.restore();
    });
  }

  /* the canvas's own pixels, and how many of them one screen pixel covers at
     the current zoom — grips and tolerances stay the same size on screen */
  function pmSpace() {
    const cv = $('pmcv'), r = cv.getBoundingClientRect();
    return { W: cv.width || 1, H: cv.height || 1, s: (cv.width || 1) / (r.width || 1) };
  }
  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  /* Which mark is under the pointer. Outlines and labels are tried first, so a
     mark drawn inside a box can still be picked; the inside of a box or circle
     counts only when nothing else is hit, and not at all with outline set, so
     a tool can draw inside a box. Generous, because a fingertip is not precise. */
  function pmHit(p, outline) {
    const sp = pmSpace(), W = sp.W, H = sp.H, tol = 14 * sp.s;
    const ctx = $('pmcv').getContext('2d');
    const px = p[0] * W, py = p[1] * H;
    for (let pass = 0; pass < (outline ? 1 : 2); pass++) {
      for (let i = PM.marks.length - 1; i >= 0; i--) {
        const m = PM.marks[i];
        const ax = m.a[0] * W, ay = m.a[1] * H;
        const bx = m.b ? m.b[0] * W : ax, by = m.b ? m.b[1] * H : ay;
        const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
        const rx = Math.max(1, (x1 - x0) / 2), ry = Math.max(1, (y1 - y0) / 2);
        const d = Math.hypot((px - (x0 + rx)) / rx, (py - (y0 + ry)) / ry);
        if (pass === 1) {
          if (m.t === 'rect' && px > x0 && px < x1 && py > y0 && py < y1) return i;
          if (m.t === 'ellipse' && d < 1) return i;
          continue;
        }
        const box = pmLabelBox(ctx, m, W, H);
        if (box && Math.abs(px - box.cx) <= box.w / 2 + tol / 2 &&
                   Math.abs(py - box.cy) <= box.h / 2 + tol / 2) return i;
        if (m.t === 'text' && Math.hypot(px - ax, py - ay) < tol * 2) return i;
        if (PM_LINE[m.t] && segDist(px, py, ax, ay, bx, by) < tol) return i;
        if (m.t === 'rect' && px > x0 - tol && px < x1 + tol && py > y0 - tol && py < y1 + tol &&
            (Math.abs(px - x0) < tol || Math.abs(px - x1) < tol ||
             Math.abs(py - y0) < tol || Math.abs(py - y1) < tol)) return i;
        if (m.t === 'ellipse' && Math.abs(d - 1) * Math.min(rx, ry) < tol) return i;
        if (m.t === 'pen' && m.p) {
          for (let k = 1; k < m.p.length; k++) {
            if (segDist(px, py, m.p[k - 1][0] * W, m.p[k - 1][1] * H, m.p[k][0] * W, m.p[k][1] * H) < tol) return i;
          }
        }
      }
    }
    return -1;
  }

  /* The turn grip sits off the middle of a line, along its normal. */
  function pmRotPoint(m, sp) {
    const mx = (m.a[0] + m.b[0]) / 2, my = (m.a[1] + m.b[1]) / 2;
    const dx = (m.b[0] - m.a[0]) * sp.W, dy = (m.b[1] - m.a[1]) * sp.H;
    const len = Math.hypot(dx, dy) || 1, off = 30 * sp.s;
    return [mx + (dy / len) * off / sp.W, my - (dx / len) * off / sp.H];
  }
  /* The grips on a picked-up mark. A corner's id says which end gives its x
     and which its y: 'ba' is b's x with a's y. */
  function pmGrips(m, sp) {
    if (PM_LINE[m.t]) {
      const rp = pmRotPoint(m, sp);
      return [{ id: 'a', x: m.a[0], y: m.a[1] }, { id: 'b', x: m.b[0], y: m.b[1] },
              { id: 'rot', x: rp[0], y: rp[1], round: true }];
    }
    if (PM_BOX[m.t]) {
      return [{ id: 'aa', x: m.a[0], y: m.a[1] }, { id: 'bb', x: m.b[0], y: m.b[1] },
              { id: 'ba', x: m.b[0], y: m.a[1] }, { id: 'ab', x: m.a[0], y: m.b[1] }];
    }
    return [];
  }
  function pmGrip(p) {
    const m = PM.marks[PM.sel];
    if (!m) return null;
    const sp = pmSpace();
    const g = pmGrips(m, sp).filter(function (q) {
      return Math.hypot((p[0] - q.x) * sp.W, (p[1] - q.y) * sp.H) < 16 * sp.s;
    });
    return g.length ? g[0].id : null;
  }

  /* Grips for the picked-up mark, drawn over the marks themselves. */
  function pmHandles(ctx, W, H) {
    const m = PM.marks[PM.sel];
    if (!m) return;
    const sp = pmSpace(), k = sp.s;
    ctx.save();
    ctx.setLineDash([6 * k, 4 * k]);
    ctx.lineWidth = 1.5 * k;
    ctx.strokeStyle = '#7B5CFF';
    if (PM_LINE[m.t]) {
      const rp = pmRotPoint(m, sp);
      ctx.beginPath();
      ctx.moveTo(m.a[0] * W, m.a[1] * H); ctx.lineTo(m.b[0] * W, m.b[1] * H);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(((m.a[0] + m.b[0]) / 2) * W, ((m.a[1] + m.b[1]) / 2) * H);
      ctx.lineTo(rp[0] * W, rp[1] * H);
      ctx.stroke();
    } else {
      let bb = pmBounds(m);
      let x0 = bb[0] * W, y0 = bb[1] * H, x1 = bb[2] * W, y1 = bb[3] * H;
      const box = pmLabelBox(ctx, m, W, H);
      if (box) {
        x0 = Math.min(x0, box.cx - box.w / 2); x1 = Math.max(x1, box.cx + box.w / 2);
        y0 = Math.min(y0, box.cy - box.h / 2); y1 = Math.max(y1, box.cy + box.h / 2);
      }
      const pad = PM_BOX[m.t] ? 0 : 6 * k;
      ctx.strokeRect(x0 - pad, y0 - pad, x1 - x0 + pad * 2, y1 - y0 + pad * 2);
    }
    ctx.restore();
    pmGrips(m, sp).forEach(function (q) {
      const x = q.x * W, y = q.y * H, sz = 7 * k;
      ctx.beginPath();
      if (q.round) ctx.arc(x, y, sz, 0, Math.PI * 2);
      else ctx.rect(x - sz, y - sz, sz * 2, sz * 2);
      ctx.fillStyle = '#FFFFFF'; ctx.fill();
      ctx.lineWidth = 2 * k; ctx.strokeStyle = '#7B5CFF'; ctx.stroke();
    });
  }

  /* the box being dragged out with Crop: dim everything that will go */
  function pmCropRect() {
    const c = PM.crop;
    if (!c) return null;
    return [Math.min(c.a[0], c.b[0]), Math.min(c.a[1], c.b[1]),
            Math.max(c.a[0], c.b[0]), Math.max(c.a[1], c.b[1])];
  }
  function pmCropPaint(ctx, W, H) {
    const r = pmCropRect();
    if (!r) return;
    const k = pmSpace().s;
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.6)';
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.rect(r[0] * W, r[1] * H, (r[2] - r[0]) * W, (r[3] - r[1]) * H);
    ctx.fill('evenodd');
    ctx.setLineDash([6 * k, 4 * k]);
    ctx.lineWidth = 1.5 * k; ctx.strokeStyle = '#FFFFFF';
    ctx.strokeRect(r[0] * W, r[1] * H, (r[2] - r[0]) * W, (r[3] - r[1]) * H);
    ctx.restore();
  }

  /* size the picture to fit the stage exactly; the canvas fills the same box */
  function pmFit() {
    const st = $('pmstage'), im = PM.img;
    if (!im) return;
    const cs = getComputedStyle(st);
    const aw = st.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ah = st.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const k = Math.min(aw / im.naturalWidth, ah / im.naturalHeight);
    const wrap = $('pmwrap');
    wrap.style.width = Math.max(1, Math.floor(im.naturalWidth * k)) + 'px';
    wrap.style.height = Math.max(1, Math.floor(im.naturalHeight * k)) + 'px';
  }

  function pmRender() {
    const cv = $('pmcv');
    if (!PM.img) return;
    /* the untransformed size: zooming must not keep growing the backing store */
    const w = $('pmwrap').offsetWidth, h = $('pmwrap').offsetHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.max(1, Math.round(w * dpr));
    cv.height = Math.max(1, Math.round(h * dpr));
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    const list = PM.draw ? PM.marks.concat([PM.draw]) : PM.marks;
    pmPaint(ctx, list, cv.width, cv.height);
    pmHandles(ctx, cv.width, cv.height);
    pmCropPaint(ctx, cv.width, cv.height);
    pmPlaceBar();
  }

  /* The selected mark's own actions sit just clear of it, out of the way
     while it is being drawn, typed on or dragged. */
  function pmPlaceBar() {
    const bar = $('pmmarkbar'), m = PM.marks[PM.sel];
    bar.hidden = !m || !!(PM.pending || PM.draw || PM.crop || pvGesture || (PM.grab && PM.grab.pushed));
    if (bar.hidden) return;
    const r = $('pmcv').getBoundingClientRect(), st = $('pmstage').getBoundingClientRect();
    const bb = pmBounds(m), bw = bar.offsetWidth, bh = bar.offsetHeight;
    const gap = PM_LINE[m.t] ? 46 : 14;           /* clear of a line's turn grip */
    let y = r.top - st.top + bb[1] * r.height - bh - gap;
    if (y < 6) y = r.top - st.top + bb[3] * r.height + gap;
    const x = r.left - st.left + (bb[0] + bb[2]) / 2 * r.width - bw / 2;
    bar.style.left = Math.max(6, Math.min(st.width - bw - 6, x)) + 'px';
    bar.style.top = Math.max(6, Math.min(st.height - bh - 6, y)) + 'px';
  }

  /* burn the marks into a fresh JPEG at the photo's own resolution */
  function pmFlatten(img, marks, q) {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    pmPaint(ctx, marks, c.width, c.height);
    const out = c.toDataURL('image/jpeg', q == null ? 0.82 : q);
    c.width = c.height = 1;
    return out;
  }

  /* ---- undo and redo ----
     A step holds the marks and the photo they sit on, so turning and cropping
     undo just like marks do. The photo is a string, so keeping it costs a
     reference, not a copy. */
  function pmState() { return { marks: PM.marks.map(pmClone), src: PM.src }; }
  function pmPush() {
    PM.undo.push(pmState());
    if (PM.undo.length > 100) PM.undo.shift();
    PM.redo = [];
    PM.dirty = true;
    pmSyncBtns();
  }
  async function pmRestore(st) {
    PM.marks = st.marks.map(pmClone);
    PM.sel = -1; PM.grab = null; PM.draw = null;
    pmCropCancel();
    if (st.src !== PM.src) await pmSetImage(st.src, true);
    pmSyncSel(); pmSyncBtns(); pmRender();
  }
  function pmUndo() {
    if (PM.pending) commitVal(false);
    if (!PM.undo.length) return;
    PM.redo.push(pmState());
    PM.dirty = true;
    pmRestore(PM.undo.pop());
  }
  function pmRedo() {
    if (PM.pending) commitVal(false);
    if (!PM.redo.length) return;
    PM.undo.push(pmState());
    PM.dirty = true;
    pmRestore(PM.redo.pop());
  }
  function pmSyncBtns() {
    $('pmUndo').disabled = !PM.undo.length;
    $('pmRedo').disabled = !PM.redo.length;
    $('pmClear').disabled = !PM.marks.length;
  }

  /* Picking a mark up shows its colour and size, and changing either while it
     is picked up changes the mark. */
  function pmSyncSel() {
    const m = PM.marks[PM.sel];
    $('pmEdit').hidden = !(m && (m.t === 'dim' || m.t === 'text'));
    if (m) {
      PM.color = m.c;
      $('pmSize').value = +(m.w || 3).toFixed(1);
      Array.prototype.forEach.call($('pmswatch').children, function (x) {
        x.classList.toggle('on', x.dataset.c.toLowerCase() === String(m.c).toLowerCase());
      });
    }
    pmSyncBtns();
  }

  /* Retype the selected mark in place, rather than adding another. */
  function pmEditSel() {
    const m = PM.marks[PM.sel];
    if (!m || (m.t !== 'dim' && m.t !== 'text')) return;
    PM.editIdx = PM.sel;
    askVal(m);
    const box = $('pmval');
    box.value = m.v || '';
    box.select();
  }
  function pmDeleteSel() {
    if (!PM.marks[PM.sel]) return;
    pmPush();
    PM.marks.splice(PM.sel, 1);
    PM.sel = -1; PM.grab = null;
    pmSyncSel(); pmRender();
  }
  /* a copy a little down and to the right, picked up ready to drag */
  function pmDupSel() {
    const m = PM.marks[PM.sel];
    if (!m) return;
    pmPush();
    const bb = pmBounds(m), sp = pmSpace();
    const dx = Math.min(24 * sp.s / sp.W, 1 - bb[2]), dy = Math.min(24 * sp.s / sp.H, 1 - bb[3]);
    PM.marks.push(pmMapMark(m, function (q) { return [q[0] + dx, q[1] + dy]; }));
    PM.sel = PM.marks.length - 1;
    pmSyncSel(); pmRender();
  }
  function pmNudge(dx, dy) {
    const m = PM.marks[PM.sel];
    if (!m) return;
    if (!PM.grab || PM.grab.mode !== 'nudge') { pmPush(); PM.grab = { mode: 'nudge' }; }
    const bb = pmBounds(m);
    dx = Math.max(Math.min(-bb[0], 0), Math.min(Math.max(1 - bb[2], 0), dx));
    dy = Math.max(Math.min(-bb[1], 0), Math.min(Math.max(1 - bb[3], 0), dy));
    PM.marks[PM.sel] = pmMapMark(m, function (q) { return [q[0] + dx, q[1] + dy]; });
    pmRender();
  }

  /* ---- turning and cropping the photo ----
     Both make a new clean photo and carry the marks across with it, so
     nothing already marked moves off the thing it was marking. */
  async function pmSetImage(src, keepView) {
    let im;
    try { im = await loadImg(src); }
    catch (err) { toast(esc(err.message), true); return false; }
    PM.img = im; PM.src = src;
    $('pmimg').src = src;
    pmFit();
    if (!keepView || PV.k === 1) pvReset(); else { pvClamp(); pvApply(); }
    pmRender();
    return true;
  }
  async function pmRotate(dir) {             /* 1 turns clockwise, -1 back */
    if (!PM.img) return;
    if (PM.pending) commitVal(true);
    pmCropCancel();
    pmPush();
    const nw = PM.img.naturalWidth, nh = PM.img.naturalHeight;
    const c = document.createElement('canvas');
    c.width = nh; c.height = nw;
    const ctx = c.getContext('2d');
    ctx.translate(dir > 0 ? nh : 0, dir > 0 ? 0 : nw);
    ctx.rotate(dir * Math.PI / 2);
    ctx.drawImage(PM.img, 0, 0);
    const src = c.toDataURL('image/jpeg', 0.92);
    c.width = c.height = 1;
    PM.marks = PM.marks.map(function (m) {
      return pmMapMark(m, dir > 0 ? function (q) { return [1 - q[1], q[0]]; }
                                  : function (q) { return [q[1], 1 - q[0]]; });
    });
    PM.sel = -1; pmSyncSel();
    await pmSetImage(src);
  }
  function pmCropCancel() {
    PM.crop = null;
    const bar = $('pmcrop');
    if (bar) bar.hidden = true;
  }
  async function pmApplyCrop() {
    const r = pmCropRect();
    pmCropCancel();
    if (!r || !PM.img) { pmRender(); return; }
    const nw = PM.img.naturalWidth, nh = PM.img.naturalHeight;
    const x0 = Math.floor(r[0] * nw), y0 = Math.floor(r[1] * nh);
    const w = Math.ceil(r[2] * nw) - x0, h = Math.ceil(r[3] * nh) - y0;
    if (w < 24 || h < 24) { toast('That crop is too small'); pmRender(); return; }
    pmPush();
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(PM.img, x0, y0, w, h, 0, 0, w, h);
    const src = c.toDataURL('image/jpeg', 0.92);
    c.width = c.height = 1;
    const fx = x0 / nw, fy = y0 / nh, fw = w / nw, fh = h / nh;
    /* widths are a fraction of the photo, which just got smaller */
    const grow = Math.max(nw, nh) / Math.max(w, h);
    PM.marks = PM.marks.filter(function (m) {
      const bb = pmBounds(m);
      return bb[2] >= fx && bb[0] <= fx + fw && bb[3] >= fy && bb[1] <= fy + fh;
    }).map(function (m) {
      const o = pmMapMark(m, function (q) { return [(q[0] - fx) / fw, (q[1] - fy) / fh]; });
      o.w = +((m.w || 3) * grow).toFixed(2);
      return o;
    });
    PM.sel = -1; pmSyncSel();
    await pmSetImage(src);
    toast('Photo cropped · <b>Undo</b> brings it back');
  }

  /* ---- moving and zooming the photo while marking it ----
     Two fingers always mean zoom and pan, never a mark: the moment a second
     finger lands, any half-drawn mark is dropped and nothing new can start
     until every finger is off again. One finger draws, or pans with the Pan
     tool. The wrap carries a CSS transform, so the canvas keeps its own
     resolution and marks stay in 0..1 photo coordinates either way. */
  const PV = { k: 1, tx: 0, ty: 0 };
  const pvPointers = new Map();
  let pvGesture = null;      /* live two-finger pinch */
  let pvPan = null;          /* one-finger drag with the Pan tool */
  let pvBlock = false;       /* fingers still down after a pinch */

  function pvApply() {
    $('pmwrap').style.transform =
      'translate(' + PV.tx.toFixed(2) + 'px,' + PV.ty.toFixed(2) + 'px) scale(' + PV.k.toFixed(4) + ')';
    $('pmLvl').textContent = Math.round(PV.k * 100) + '%';
    if (PM.img) pmPlaceBar();
  }
  function pvReset() {
    PV.k = 1; PV.tx = 0; PV.ty = 0;
    pvApply();
  }
  /* the wrap's position with no transform on it */
  function pvLayout() {
    const r = $('pmwrap').getBoundingClientRect();
    return { left: r.left - PV.tx, top: r.top - PV.ty,
             w: $('pmwrap').offsetWidth || 1, h: $('pmwrap').offsetHeight || 1 };
  }
  /* keep at least a corner of the photo on screen */
  function pvClamp() {
    const L = pvLayout(), st = $('pmstage').getBoundingClientRect();
    const w = L.w * PV.k, h = L.h * PV.k;
    const minX = st.left - L.left - w + 60, maxX = st.right - L.left - 60;
    const minY = st.top - L.top - h + 60, maxY = st.bottom - L.top - 60;
    PV.tx = Math.max(minX, Math.min(maxX, PV.tx));
    PV.ty = Math.max(minY, Math.min(maxY, PV.ty));
  }
  /* scale about a point on the screen, so it stays under the finger */
  function pvZoomAt(next, cx, cy) {
    next = Math.max(1, Math.min(8, next));
    const L = pvLayout();
    const u = (cx - L.left - PV.tx) / (L.w * PV.k);
    const v = (cy - L.top - PV.ty) / (L.h * PV.k);
    PV.k = next;
    PV.tx = cx - L.left - u * L.w * PV.k;
    PV.ty = cy - L.top - v * L.h * PV.k;
    if (PV.k === 1) { PV.tx = 0; PV.ty = 0; } else pvClamp();
    pvApply();
    pmRender();                /* grips keep their size on screen */
  }
  function pvZoomCentre(mult) {
    const st = $('pmstage').getBoundingClientRect();
    pvZoomAt(PV.k * mult, st.left + st.width / 2, st.top + st.height / 2);
  }

  function pvSpan(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function pvTwo() {
    const it = pvPointers.values();
    return [it.next().value, it.next().value];
  }
  function pvStartPinch() {
    const t = pvTwo();
    const mid = { x: (t[0].x + t[1].x) / 2, y: (t[0].y + t[1].y) / 2 };
    const L = pvLayout();
    pvGesture = {
      span: pvSpan(t[0], t[1]) || 1, k: PV.k, L: L,
      u: (mid.x - L.left - PV.tx) / (L.w * PV.k),
      v: (mid.y - L.top - PV.ty) / (L.h * PV.k)
    };
  }
  function pvMovePinch() {
    if (!pvGesture || pvPointers.size < 2) return;
    const t = pvTwo();
    const mid = { x: (t[0].x + t[1].x) / 2, y: (t[0].y + t[1].y) / 2 };
    const g = pvGesture;
    PV.k = Math.max(1, Math.min(8, g.k * (pvSpan(t[0], t[1]) / g.span)));
    PV.tx = mid.x - g.L.left - g.u * g.L.w * PV.k;
    PV.ty = mid.y - g.L.top - g.v * g.L.h * PV.k;
    if (PV.k === 1) { PV.tx = 0; PV.ty = 0; } else pvClamp();
    pvApply();
  }

  const PM_TOOLS = { pmPan: 'pan', pmDim: 'dim', pmArrow: 'arrow', pmLine: 'line',
                     pmRect: 'rect', pmEllipse: 'ellipse', pmPen: 'pen', pmText: 'text', pmCrop: 'crop' };
  const PM_KEYS = { h: 'pan', d: 'dim', a: 'arrow', l: 'line', b: 'rect',
                    e: 'ellipse', p: 'pen', t: 'text', c: 'crop' };
  const PM_HINT = {
    dim: 'Drag across what you are measuring, then type the size · Shift keeps it straight',
    arrow: 'Drag to point at something · Shift keeps it straight',
    line: 'Drag to draw a straight line · Shift keeps it straight',
    rect: 'Drag to box something in · Shift makes a square',
    ellipse: 'Drag to ring something · Shift makes a circle',
    pen: 'Draw freehand',
    text: 'Tap where the note belongs, then type it',
    pan: 'Drag to move the photo · two fingers zoom at any time',
    crop: 'Drag a box around the part of the photo to keep'
  };
  function pmSetTool(t) {
    if (PM.pending) commitVal(true);
    /* taking another tool finishes the work in hand: a crop drawn is a crop made */
    if (PM.crop && !PM.crop.live) pmApplyCrop(); else pmCropCancel();
    PM.tool = t;
    Object.keys(PM_TOOLS).forEach(function (id) { $(id).classList.toggle('on', PM_TOOLS[id] === t); });
    document.body.classList.toggle('pmpan', t === 'pan');
    const hint = $('pmhint');
    hint.textContent = PM_HINT[t];
    hint.classList.remove('gone');
    clearTimeout(pmSetTool.fade);
    pmSetTool.fade = setTimeout(function () { hint.classList.add('gone'); }, 3500);
    PM.sel = -1;                       /* another tool lets go of the mark */
    PM.grab = null;
    pmSyncSel();
    pmRender();
  }

  let pmBuilt = false;
  function pmBuild() {
    if (pmBuilt) return;
    pmBuilt = true;
    COLORS.forEach(function (c) {
      const b = document.createElement('button');
      b.style.background = c; b.title = c; b.dataset.c = c;
      if (c === PM.color) b.classList.add('on');
      b.addEventListener('click', function () {
        PM.color = c;
        Array.prototype.forEach.call($('pmswatch').children, function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        const m = PM.marks[PM.sel];
        if (m && m.c !== c) { pmPush(); m.c = c; pmRender(); }
      });
      $('pmswatch').appendChild(b);
    });
    /* any other colour, from the Edit colours dialog */
    const more = document.createElement('input');
    more.type = 'color'; more.title = 'More colours'; more.value = PM.color.toLowerCase();
    more.addEventListener('change', function () {
      const c = more.value.toUpperCase();
      PM.color = c;
      Array.prototype.forEach.call($('pmswatch').children, function (x) { x.classList.remove('on'); });
      const m = PM.marks[PM.sel];
      if (m && m.c !== c) { pmPush(); m.c = c; pmRender(); }
    });
    $('pmswatch').appendChild(more);
    Object.keys(PM_TOOLS).forEach(function (id) {
      $(id).addEventListener('click', function () { pmSetTool(PM_TOOLS[id]); });
    });
    $('pmSize').addEventListener('change', function () {
      const m = PM.marks[PM.sel];
      const w = Math.max(0.5, Math.min(40, parseFloat(this.value) || 3));
      this.value = w;
      if (m && m.w !== w) { pmPush(); m.w = w; pmRender(); }
    });
    $('pmUndo').addEventListener('click', pmUndo);
    $('pmRedo').addEventListener('click', pmRedo);
    $('pmClear').addEventListener('click', function () {
      if (!PM.marks.length) return;
      pmPush();
      PM.marks = []; PM.sel = -1; PM.grab = null;
      pmSyncSel(); pmRender();
      toast('All marks removed · <b>Undo</b> brings them back');
    });
    $('pmRotL').addEventListener('click', function () { pmRotate(-1); });
    $('pmRotR').addEventListener('click', function () { pmRotate(1); });
    $('pmCropOk').addEventListener('click', pmApplyCrop);
    $('pmCropNo').addEventListener('click', function () { pmCropCancel(); pmRender(); });
    $('pmEdit').addEventListener('click', pmEditSel);
    $('pmDel').addEventListener('click', pmDeleteSel);
    $('pmDup').addEventListener('click', pmDupSel);
    $('pmCancel').addEventListener('click', function () { closePm(); });
    $('pmSave').addEventListener('click', savePm);
    $('pmval').addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitVal(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commitVal(false); }
    });
    $('pmval').addEventListener('blur', function () { if (PM.pending) commitVal(true); });
    bindPmCanvas();
    window.addEventListener('resize', function () {
      if ($('pm').hidden) return;
      pmFit();
      if (PV.k > 1) pvClamp();
      pvApply();
      pmRender();
      if (PM.pending) placeVal(PM.pending);
    });
  }

  function pmPt(e) {
    const r = $('pmcv').getBoundingClientRect();
    return [clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height)];
  }
  /* Shift: lines snap to 45°, boxes and rings come out square */
  function pmConstrain(d, on) {
    if (!on || (!PM_LINE[d.t] && !PM_BOX[d.t])) return;
    const sp = pmSpace();
    let dx = (d.b[0] - d.a[0]) * sp.W, dy = (d.b[1] - d.a[1]) * sp.H;
    if (PM_LINE[d.t]) {
      const len = Math.hypot(dx, dy), ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      dx = Math.cos(ang) * len; dy = Math.sin(ang) * len;
    } else {
      const s = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx < 0 ? -1 : 1) * s; dy = (dy < 0 ? -1 : 1) * s;
    }
    d.b = [clamp01(d.a[0] + dx / sp.W), clamp01(d.a[1] + dy / sp.H)];
  }

  function bindPmCanvas() {
    const cv = $('pmcv');
    let lastTap = 0;

    cv.addEventListener('pointerdown', function (e) {
      pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* mouse works without it */ }

      if (pvPointers.size >= 2) {
        /* a second finger landed: throw away anything half-drawn and pinch instead */
        if (PM.grab && PM.grab.pushed) {        /* put a half-moved mark back */
          PM.marks[PM.sel] = PM.grab.orig;
          PM.undo.pop(); pmSyncBtns();
        }
        PM.draw = null;
        PM.grab = null;
        pvPan = null;
        pvBlock = true;
        if (PM.crop && PM.crop.live) pmCropCancel();
        if (PM.pending) commitVal(false);
        pvStartPinch();
        pmRender();
        return;
      }
      if (pvBlock) return;                       /* fingers left over from a pinch */
      e.preventDefault();
      /* a size is finished by the next touch, which can start the next mark;
         that same touch on a note only finishes it, or every tap would open another */
      const typed = PM.pending;
      if (typed) {
        commitVal(true);
        if (typed.t === 'text') return;
      }

      if (PM.tool === 'pan') {
        pvPan = { x: e.clientX, y: e.clientY, tx: PV.tx, ty: PV.ty };
        return;
      }
      const p = pmPt(e);

      if (PM.tool === 'crop') {
        $('pmcrop').hidden = true;
        PM.crop = { a: p, b: p, live: true };
        pmRender();
        return;
      }

      /* As on a PDF page, whatever the tool: a mark is picked up by clicking
         it, a grip on the one in hand winning over the rest. Anywhere else
         on the photo lets go of it, and a drag there starts the next mark. */
      const grip = pmGrip(p);
      if (grip || pmHit(p, true) >= 0) {
        /* a second tap on the same mark retypes it — dblclick is unreliable on touch */
        const now = Date.now(), again = now - lastTap < 350;
        lastTap = now;
        const hit = grip ? PM.sel : pmHit(p, true);
        if (again && hit >= 0 && hit === PM.sel && !grip) {
          PM.grab = null;
          pmEditSel();
          return;
        }
        PM.sel = hit;
        const m = PM.marks[hit];
        PM.grab = m ? { mode: grip || 'move', from: p, orig: pmClone(m), bb: pmBounds(m), pushed: false } : null;
        pmSyncSel();
        pmRender();
        return;
      }

      const held = PM.sel >= 0;
      if (!typed) { PM.sel = -1; pmSyncSel(); }
      const w = Math.max(0.5, parseFloat($('pmSize').value) || 3);
      if (PM.tool === 'text') {
        PM.draw = null;
        if (held) { pmRender(); return; }   /* a click away only lets go */
        askVal({ t: 'text', a: p, b: p, c: PM.color, w: w, v: '' });
        return;
      }
      PM.draw = { t: PM.tool, a: p, b: p, c: PM.color, w: w, v: '' };
      if (PM.tool === 'pen') PM.draw.p = [p];
      pmRender();
    });

    cv.addEventListener('pointermove', function (e) {
      if (pvPointers.has(e.pointerId)) pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pvGesture) { e.preventDefault(); pvMovePinch(); return; }
      if (pvPan) {
        e.preventDefault();
        PV.tx = pvPan.tx + (e.clientX - pvPan.x);
        PV.ty = pvPan.ty + (e.clientY - pvPan.y);
        pvClamp(); pvApply();
        return;
      }
      if (PM.crop && PM.crop.live) {
        e.preventDefault();
        PM.crop.b = pmPt(e);
        pmRender();
        return;
      }
      if (PM.grab && PM.grab.orig) {
        e.preventDefault();
        const g = PM.grab, o = g.orig, p = pmPt(e), sp = pmSpace();
        if (!g.pushed) {
          /* a tap that barely moves is a pick, not a move */
          if (Math.hypot((p[0] - g.from[0]) * sp.W, (p[1] - g.from[1]) * sp.H) < 3 * sp.s) return;
          g.pushed = true;
          pmPush();
        }
        let m;
        if (g.mode === 'move') {
          const bb = g.bb;
          const dx = Math.max(Math.min(-bb[0], 0), Math.min(Math.max(1 - bb[2], 0), p[0] - g.from[0]));
          const dy = Math.max(Math.min(-bb[1], 0), Math.min(Math.max(1 - bb[3], 0), p[1] - g.from[1]));
          m = pmMapMark(o, function (q) { return [q[0] + dx, q[1] + dy]; });
        } else if (g.mode === 'a' || g.mode === 'b') {
          m = pmClone(o);
          m[g.mode] = p;
          if (e.shiftKey) {                    /* keep the other end fixed, snap the angle */
            const fixed = g.mode === 'a' ? 'b' : 'a';
            const d = { t: m.t, a: m[fixed], b: p };
            pmConstrain(d, true);
            m[g.mode] = d.b;
          }
        } else if (g.mode === 'rot') {
          /* turn about the middle, keeping the length — dragging an end
             would stretch it, and sometimes you only want the angle */
          const mx = (o.a[0] + o.b[0]) / 2, my = (o.a[1] + o.b[1]) / 2;
          const half = Math.hypot((o.b[0] - o.a[0]) * sp.W, (o.b[1] - o.a[1]) * sp.H) / 2;
          /* the grip leads the line by a quarter turn, so take that back off */
          let ang = Math.atan2((p[1] - my) * sp.H, (p[0] - mx) * sp.W) + Math.PI / 2;
          if (e.shiftKey) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
          const ox = Math.cos(ang) * half / sp.W, oy = Math.sin(ang) * half / sp.H;
          m = pmClone(o);
          m.a = [clamp01(mx - ox), clamp01(my - oy)];
          m.b = [clamp01(mx + ox), clamp01(my + oy)];
        } else {                               /* a box corner: 'ba' = b's x, a's y */
          m = pmClone(o);
          m[g.mode[0]][0] = p[0];
          m[g.mode[1]][1] = p[1];
        }
        PM.marks[PM.sel] = m;
        pmRender();
        return;
      }

      if (!PM.draw) return;
      e.preventDefault();
      const p = pmPt(e);
      if (PM.draw.t === 'pen') {
        const P = PM.draw.p, last = P[P.length - 1], sp = pmSpace();
        if (Math.hypot((p[0] - last[0]) * sp.W, (p[1] - last[1]) * sp.H) < 2 * sp.s) return;
        P.push(p);
        PM.draw.b = p;
      } else {
        PM.draw.b = p;
        pmConstrain(PM.draw, e.shiftKey);
      }
      pmRender();
    });

    function lift(e) {
      pvPointers.delete(e.pointerId);
      if (pvPointers.size < 2 && pvGesture) pvGesture = null;
      if (!pvPointers.size) pvBlock = false;
      if (pvPan && !pvPointers.size) { pvPan = null; return; }
      if (PM.crop && PM.crop.live) {
        PM.crop.live = false;
        const r = pmCropRect(), sp = pmSpace();
        if ((r[2] - r[0]) * sp.W < 20 * sp.s || (r[3] - r[1]) * sp.H < 20 * sp.s) { pmCropCancel(); }
        else $('pmcrop').hidden = false;
        pmRender();
        return;
      }
      if (PM.grab) { PM.grab = null; pmSyncSel(); pmRender(); return; }
      if (pvGesture || pvBlock) return;
      const d = PM.draw; if (!d) return;
      PM.draw = null;
      const sp = pmSpace();
      if (d.t === 'pen') {
        if (d.p.length < 2) { pmRender(); return; }
      } else {
        const dx = (d.b[0] - d.a[0]) * sp.W, dy = (d.b[1] - d.a[1]) * sp.H;
        if (Math.hypot(dx, dy) < 8 * sp.s) { pmRender(); return; }
      }
      if (d.t === 'dim') { PM.sel = -1; askVal(d); return; }
      pmPush();
      PM.marks.push(d);
      PM.sel = PM.marks.length - 1;       /* finished, and ready to adjust */
      pmSyncSel();
      pmRender();
    }
    cv.addEventListener('pointerup', lift);
    cv.addEventListener('pointercancel', function (e) {
      pvPointers.delete(e.pointerId);
      if (pvPointers.size < 2) pvGesture = null;
      if (!pvPointers.size) { pvBlock = false; pvPan = null; }
      if (PM.crop && PM.crop.live) pmCropCancel();
      PM.draw = null; PM.grab = null; pmRender();
    });
    /* the dark space round the photo finishes the work in hand and lets go of the mark */
    $('pmstage').addEventListener('pointerdown', function (e) {
      if (e.target !== this) return;
      if (PM.pending) commitVal(true);
      if (PM.crop && !PM.crop.live) pmApplyCrop();
      PM.sel = -1; PM.grab = null;
      pmSyncSel(); pmRender();
    });
    cv.addEventListener('dblclick', function (e) {
      const hit = pmHit(pmPt(e));
      if (hit < 0) return;
      e.preventDefault();
      PM.sel = hit; pmSyncSel();
      if (!PM.pending) pmEditSel();
    });

    /* wheel zooms on a mouse, anchored at the pointer */
    $('pmstage').addEventListener('wheel', function (e) {
      if ($('pm').hidden) return;
      e.preventDefault();
      pvZoomAt(PV.k * Math.exp(-e.deltaY * 0.0022), e.clientX, e.clientY);
    }, { passive: false });

    $('pmIn').addEventListener('click', function () { pvZoomCentre(1.25); });
    $('pmOut').addEventListener('click', function () { pvZoomCentre(1 / 1.25); });
    $('pmFit').addEventListener('click', function () { pvReset(); pmRender(); });
  }

  /* the little box that asks for the measurement, parked on the mark */
  function placeVal(m) {
    const box = $('pmval');
    const r = $('pmcv').getBoundingClientRect(), st = $('pmstage').getBoundingClientRect();
    const bw = box.offsetWidth || 104, bh = box.offsetHeight || 30;
    /* a note's text starts where it was tapped; a size sits on the middle of its line */
    const x = m.t === 'text' ? (r.left - st.left) + m.a[0] * r.width - 6
                             : (r.left - st.left) + (m.a[0] + m.b[0]) / 2 * r.width - bw / 2;
    const y = (r.top - st.top) + (m.t === 'text' ? m.a[1] : (m.a[1] + m.b[1]) / 2) * r.height - bh / 2;
    box.style.left = Math.max(4, Math.min(st.width - bw - 4, x)) + 'px';
    box.style.top = Math.max(4, Math.min(st.height - bh - 4, y)) + 'px';
  }
  function askVal(m) {
    PM.pending = m;
    const box = $('pmval');
    box.hidden = false;
    box.value = '';
    box.placeholder = m.t === 'text' ? 'note' : 'size';
    placeVal(m);
    box.focus();
    pmRender();
  }
  function withUnit(raw) {
    const unit = ($('pmUnit').value || '').trim();
    return raw ? (unit && !UNIT_END.test(raw) ? raw + ' ' + unit : raw) : '';
  }
  function commitVal(keep) {
    const m = PM.pending; if (!m) return;
    PM.pending = null;
    const box = $('pmval');
    const raw = box.value.trim();
    box.hidden = true; box.value = '';

    /* Retyping an existing mark: change it where it is, and never append. */
    if (PM.editIdx >= 0) {
      const idx = PM.editIdx;
      PM.editIdx = -1;
      const cur = PM.marks[idx];
      if (keep && cur) {
        const v = cur.t === 'text' ? raw : withUnit(raw);
        if (cur.t === 'text' && !v) {
          pmPush(); PM.marks.splice(idx, 1); PM.sel = -1;   /* an emptied note is gone */
        } else if (v !== (cur.v || '')) {
          pmPush(); cur.v = v;
        }
      }
      pmSyncSel();
      pmRender();
      return;
    }

    if (keep) {
      if (m.t === 'text') {
        if (raw) { pmPush(); m.v = raw; PM.marks.push(m); PM.sel = PM.marks.length - 1; }
      } else {
        pmPush();
        m.v = withUnit(raw);
        PM.marks.push(m);
        PM.sel = PM.marks.length - 1;
      }
    }
    pmSyncSel();
    pmRender();
  }

  async function openPm(L, k) {
    const ph = L && L.photos ? L.photos[k] : null;
    if (!ph) return;
    pmBuild();
    PM.loc = L; PM.k = k; PM.ph = ph;
    PM.marks = (ph.marks || []).map(pmClone);
    PM.draw = null; PM.pending = null;
    PM.sel = -1; PM.grab = null; PM.editIdx = -1;
    PM.undo = []; PM.redo = []; PM.dirty = false;
    pmCropCancel();
    pvPointers.clear(); pvGesture = null; pvPan = null; pvBlock = false;
    $('pmval').hidden = true;
    $('pmHeadTitle').textContent = (L.ref || 'Location ' + L.n) + (ph.cap ? '  ·  ' + ph.cap : '');
    const src = ph.orig || ph.src;
    try { PM.img = await loadImg(src); }
    catch (err) { toast(esc(err.message), true); return; }
    PM.src = src;
    $('pmimg').src = src;
    $('pm').hidden = false;
    pmSetTool(PM.tool);
    pmFit();                         /* reading the stage's size lays it out now */
    pvReset();
    pmRender();
  }
  /* force skips the question — Save uses it once the work is kept */
  function closePm(force) {
    const pm = $('pm');
    if (!pm || pm.hidden) return false;
    if (force !== true && PM.dirty && PM.undo.length &&
        !confirm('Discard the changes to this photo?')) return true;
    PM.pending = null; PM.draw = null; PM.img = null; PM.src = '';
    PM.sel = -1; PM.grab = null; PM.editIdx = -1;
    PM.undo = []; PM.redo = []; PM.dirty = false;
    pmCropCancel();
    pvPointers.clear(); pvGesture = null; pvPan = null; pvBlock = false;
    document.body.classList.remove('pmpan');
    $('pmval').hidden = true;
    $('pmmarkbar').hidden = true;
    $('pmimg').removeAttribute('src');
    pm.hidden = true;
    return true;
  }
  async function savePm() {
    const ph = PM.ph;
    if (!ph || !PM.img) { closePm(true); return; }
    if (PM.pending) commitVal(true);
    if (PM.crop && !PM.crop.live) await pmApplyCrop(); else pmCropCancel();
    const n = PM.marks.length;
    const changedPhoto = PM.src !== (ph.orig || ph.src);
    if (!n) {
      ph.src = PM.src; delete ph.orig; delete ph.marks;
    } else {
      ph.orig = PM.src;
      ph.marks = PM.marks.map(pmClone);
      ph.src = pmFlatten(PM.img, PM.marks, 0.85);
    }
    closePm(true);
    renderPins(); updateMeta();
    toast(n ? '<b>' + n + '</b> mark(s) saved onto the photo'
            : changedPhoto ? 'Photo saved' : 'Marks cleared from the photo');
  }
  document.addEventListener('keydown', function (e) {
    if ($('pm').hidden) return;
    if (e.target === $('pmval') || e.target === $('pmUnit') || e.target === $('pmSize')) return;
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    e.stopImmediatePropagation();
    if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) pmRedo(); else pmUndo(); return; }
    if (mod && key === 'y') { e.preventDefault(); pmRedo(); return; }
    if (mod && key === 'd') { e.preventDefault(); pmDupSel(); return; }
    if (mod && key === 's') { e.preventDefault(); savePm(); return; }
    if (e.key === 'Enter' && PM.crop && !PM.crop.live) { e.preventDefault(); pmApplyCrop(); return; }
    const sel = PM.sel >= 0 && !PM.pending;
    if (sel && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); pmDeleteSel(); return; }
    if (sel && e.key.indexOf('Arrow') === 0) {
      e.preventDefault();
      const sp = pmSpace(), step = (e.shiftKey ? 10 : 1) * sp.s;
      pmNudge(e.key === 'ArrowLeft' ? -step / sp.W : e.key === 'ArrowRight' ? step / sp.W : 0,
              e.key === 'ArrowUp' ? -step / sp.H : e.key === 'ArrowDown' ? step / sp.H : 0);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      /* let go of a crop or a mark first; a second Escape closes the photo */
      if (PM.crop) { pmCropCancel(); pmRender(); return; }
      if (sel) { PM.sel = -1; PM.grab = null; pmSyncSel(); pmRender(); return; }
      closePm();
      return;
    }
    if (!mod && !e.altKey && PM_KEYS[key]) { e.preventDefault(); pmSetTool(PM_KEYS[key]); }
  }, true);
  document.addEventListener('keyup', function (e) {
    /* a run of arrow-key nudges is one undo step */
    if (!$('pm').hidden && e.key.indexOf('Arrow') === 0 && PM.grab && PM.grab.mode === 'nudge') PM.grab = null;
  }, true);

  /* ---- take photo: live camera on this device ---- */
  const CAM = { stream: null, face: 'environment', shots: 0, id: null, fallback: false };

  function camCanUse() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.isSecureContext !== false);
  }
  function camStop() {
    if (CAM.stream) { CAM.stream.getTracks().forEach(function (t) { t.stop(); }); CAM.stream = null; }
    const v = $('camvid');
    v.srcObject = null; v.removeAttribute('src');
  }
  async function camStart(face) {
    camStop();
    const v = $('camvid');
    const st = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: face }, width: { ideal: 2560 }, height: { ideal: 1920 } }
    });
    CAM.stream = st; CAM.face = face;
    v.srcObject = st;
    v.classList.toggle('mir', face === 'user');
    try { await v.play(); } catch (err) { /* autoplay attribute covers this */ }
    $('camwait').hidden = true;
    $('camshot').disabled = false;
  }
  function camInfo() {
    const p = CAM.id ? findPin(CAM.id) : null;
    $('camtitle').textContent = p ? 'Pin ' + p.L.n + (p.L.ref ? '  ·  ' + p.L.ref : '') : 'Take photo';
    $('cammeta').textContent = p
      ? [p.L.photos.length + (p.L.photos.length === 1 ? ' photo' : ' photos') + ' on this pin',
         CAM.shots ? CAM.shots + ' taken now' : ''].filter(Boolean).join('  ·  ')
      : '';
    $('camMeasure').disabled = !(p && p.L.photos.length);
  }
  function camStamp(when) {
    const d = when || new Date(), z = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + ' ' +
           z(d.getHours()) + ':' + z(d.getMinutes());
  }
  /* ---- the stamp burned into a shot: date and time, the pin, and a line of
     the user's own text. It is part of the picture, like a site camera's, so
     it survives into the PDF, the viewer and anything the photo is copied to.
     The choices are remembered on this device. */
  const STAMP_KEY = 'adpdf-camstamp';
  const STAMP = (function () {
    const d = { date: true, time: true, pin: true, text: '' };
    try {
      const got = JSON.parse(localStorage.getItem(STAMP_KEY) || '{}');
      /* saved before the date and the time were two choices: one went with the other */
      if (got.time === undefined && got.date !== undefined) got.time = got.date;
      return Object.assign(d, got);
    } catch (err) { return d; }
  })();
  function stampSave() {
    try { localStorage.setItem(STAMP_KEY, JSON.stringify(STAMP)); } catch (err) { /* private window */ }
  }
  function stampDay(d) {
    try { return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }); }
    catch (err) { return camStamp(d).slice(0, 10); }
  }
  function stampTime(d) {
    try { return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch (err) { return camStamp(d).slice(11); }
  }
  /* how many of the first lines are the date and the time (drawn in yellow) */
  function stampWhenLines() { return (STAMP.date ? 1 : 0) + (STAMP.time ? 1 : 0); }
  function stampLines(p, when) {
    const out = [], d = when || new Date();
    if (STAMP.date) out.push('Date: ' + stampDay(d));
    if (STAMP.time) out.push('Time: ' + stampTime(d));
    if (STAMP.pin && p) out.push('Pin ' + p.L.n + (p.L.ref ? '  ·  ' + p.L.ref : ''));
    const t = (STAMP.text || '').trim();
    if (t) out.push(t);
    return out;
  }
  /* bottom right, white on a dark band, sized to the photo so it reads the
     same on a thumbnail and at full size */
  function paintStamp(g, w, h, lines) {
    if (!lines.length) return;
    const fs = Math.max(12, Math.round(Math.max(w, h) * 0.024));
    const pad = Math.round(fs * 0.5), lh = Math.round(fs * 1.3), edge = Math.round(fs * 0.7);
    g.save();
    g.font = '600 ' + fs + 'px ' + CSS_FONT.helv;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    const tw = Math.min(w - edge * 2 - pad * 2,
                        Math.max.apply(null, lines.map(function (l) { return g.measureText(l).width; })));
    const bw = tw + pad * 2, bh = lines.length * lh + pad;
    const x = w - edge - bw, y = h - edge - bh;
    g.fillStyle = 'rgba(0,0,0,.55)';
    roundRect(g, x, y, bw, bh, fs * 0.3);
    g.fill();
    lines.forEach(function (l, i) {
      g.fillStyle = i < stampWhenLines() ? '#FFD34D' : '#FFFFFF';
      g.fillText(l, w - edge - pad, y + pad / 2 + lh * (i + 0.5), tw);
    });
    g.restore();
  }

  /* the live preview: the same lines, laid over the picture where they will go */
  let stampTimer = null;
  function stampPreview() {
    const box = $('camstampview'), v = $('camvid');
    const p = CAM.id ? findPin(CAM.id) : null;
    const lines = stampLines(p);
    if (!lines.length || !v.videoWidth) { box.hidden = true; return; }
    /* where the picture actually is inside the video element (object-fit: contain) */
    const vr = v.getBoundingClientRect(), mr = $('cammain').getBoundingClientRect();
    const k = Math.min(vr.width / v.videoWidth, vr.height / v.videoHeight);
    const pw = v.videoWidth * k, ph = v.videoHeight * k;
    const px = vr.left - mr.left + (vr.width - pw) / 2, py = vr.top - mr.top + (vr.height - ph) / 2;
    const fs = Math.max(7, Math.max(pw, ph) * 0.024);
    box.hidden = false;
    box.style.fontSize = fs.toFixed(1) + 'px';
    box.style.right = (mr.width - px - pw + fs * 0.7) + 'px';
    box.style.bottom = (mr.height - py - ph + fs * 0.7) + 'px';
    box.style.maxWidth = Math.max(40, pw - fs * 1.4) + 'px';
    box.innerHTML = lines.map(function (l, i) {
      return '<div' + (i < stampWhenLines() ? ' class="d"' : '') + '>' + esc(l) + '</div>';
    }).join('');
  }
  function stampSync() {
    $('camStDate').classList.toggle('on', STAMP.date);
    $('camStTime').classList.toggle('on', STAMP.time);
    $('camStPin').classList.toggle('on', STAMP.pin);
    $('camStDate').setAttribute('aria-pressed', STAMP.date);
    $('camStTime').setAttribute('aria-pressed', STAMP.time);
    $('camStPin').setAttribute('aria-pressed', STAMP.pin);
    if ($('camStText').value !== STAMP.text) $('camStText').value = STAMP.text;
    stampPreview();
  }
  $('camStDate').addEventListener('click', function () { STAMP.date = !STAMP.date; stampSave(); stampSync(); });
  $('camStTime').addEventListener('click', function () { STAMP.time = !STAMP.time; stampSave(); stampSync(); });
  $('camStPin').addEventListener('click', function () { STAMP.pin = !STAMP.pin; stampSave(); stampSync(); });
  $('camStText').addEventListener('input', function () { STAMP.text = this.value; stampSave(); stampPreview(); });
  $('camStText').addEventListener('keydown', function (e) {
    e.stopPropagation();                 /* Space types a space here, not a shot */
    if (e.key === 'Enter' || e.key === 'Escape') this.blur();
  });
  $('camvid').addEventListener('loadedmetadata', stampPreview);
  window.addEventListener('resize', function () { if (!$('cam').hidden) stampPreview(); });

  function camShoot() {
    const p = CAM.id ? findPin(CAM.id) : null;
    const v = $('camvid');
    if (!p) { closeCam(); return; }
    if (!v.videoWidth) { toast('The camera is still warming up…'); return; }
    let w = v.videoWidth, h = v.videoHeight;
    const k = Math.min(1, 1500 / Math.max(w, h));
    w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, w, h);
    g.drawImage(v, 0, 0, w, h);
    const now = new Date();
    paintStamp(g, w, h, stampLines(p, now));
    const src = c.toDataURL('image/jpeg', 0.72);
    c.width = c.height = 1;
    p.L.photos.push({ src: src, cap: camStamp(now) });
    CAM.shots++;
    const th = new Image(); th.src = src; th.alt = '';
    const strip = $('camstrip');
    strip.appendChild(th); strip.scrollLeft = strip.scrollWidth;
    const f = $('camflash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
    camInfo();
    drawShapes(p.it); renderPins(); updateMeta();
  }
  async function openCam() {
    const p = pinSel ? findPin(pinSel) : null; if (!p) return;
    CAM.id = pinSel; CAM.shots = 0;
    $('camstrip').innerHTML = '';
    if (!camCanUse() || CAM.fallback) {      /* no getUserMedia, or it was refused — use the device camera app */
      $('pinCamIn').click();
      return;
    }
    $('cam').hidden = false;
    $('camwait').hidden = false;
    $('camshot').disabled = true;
    camInfo();
    stampSync();
    clearInterval(stampTimer);
    stampTimer = setInterval(stampPreview, 1000);      /* the clock in the preview keeps time */
    try { await camStart(CAM.face); stampPreview(); }
    catch (err) {
      $('cam').hidden = true; camStop();
      clearInterval(stampTimer); stampTimer = null;
      CAM.fallback = true;                   /* from now on go straight to the device camera app */
      toast('Camera unavailable — ' + esc(err && err.message ? err.message : 'permission denied') +
            ' · tap <b>Take photo</b> again for the device camera');
      $('pinCamIn').click();
    }
  }
  function closeCam() {
    const c = $('cam');
    if (!c || c.hidden) return false;
    camStop(); c.hidden = true;
    clearInterval(stampTimer); stampTimer = null;
    const p = CAM.id ? findPin(CAM.id) : null;
    if (CAM.shots && p) toast('<b>' + CAM.shots + '</b> photo(s) added to pin ' + esc(p.L.n));
    CAM.id = null; CAM.shots = 0;
    return true;
  }

  $('pe_cam').addEventListener('click', openCam);
  $('camshot').addEventListener('click', camShoot);
  /* measure without having to press Done and hunt for the photo in the grid */
  function camMeasureShot(k) {
    const p = CAM.id ? findPin(CAM.id) : null;
    if (!p || !p.L.photos.length) return;
    const idx = k == null ? p.L.photos.length - 1 : k;
    const L = p.L;
    closeCam();                       /* the camera stops; the shots are already saved */
    openPm(L, Math.max(0, Math.min(L.photos.length - 1, idx)));
  }
  $('camMeasure').addEventListener('click', function () { camMeasureShot(null); });
  $('camstrip').addEventListener('click', function (e) {
    if (e.target.tagName !== 'IMG') return;
    const kids = Array.prototype.slice.call(this.children);
    const n = kids.indexOf(e.target);
    const p = CAM.id ? findPin(CAM.id) : null;
    if (n < 0 || !p) return;
    /* the strip only shows this session's shots, which sit at the end of the pin */
    camMeasureShot(p.L.photos.length - CAM.shots + n);
  });
  $('camdone').addEventListener('click', closeCam);
  $('camswap').addEventListener('click', async function () {
    if (!CAM.stream) return;
    const was = CAM.face, now = was === 'environment' ? 'user' : 'environment';
    $('camshot').disabled = true;
    try { await camStart(now); }
    catch (err) {
      toast('Only one camera on this device');
      try { await camStart(was); } catch (e2) { closeCam(); }
    }
  });
  document.addEventListener('keydown', function (e) {
    if ($('cam').hidden) return;
    /* typing the stamp text: Space and Enter are letters here, not the shutter */
    if (e.target === $('camStText')) { e.stopImmediatePropagation(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeCam(); }
    else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); camShoot(); }
    else e.stopImmediatePropagation();
  }, true);
  window.addEventListener('pagehide', camStop);

  /* What is typed is kept as it is typed. Clicking off the pin or taking
     another tool puts the details away; picking or dropping a pin brings them
     back. The pin stays, filled in or not: Delete is the way to remove one. */
  function closePinEditor() {
    if (!pinSel) return;
    pinSel = null;
    pinEdFor = null;
    const sel = S.sel && S.sel.it && S.sel.it.shapes ? S.sel.it.shapes[S.sel.i] : null;
    if (sel && sel.t === 'pin') S.sel = null;
    $('pinEd').hidden = true;
    redrawAll(); renderPins();
  }
  stage.addEventListener('pointerdown', function (e) {
    if (S.tool !== 'pin' && !(e.target.closest && e.target.closest('.pin'))) closePinEditor();
  }, true);
  function askDeletePin(p) {
    if (p.L.photos.length && !confirm('Delete pin ' + p.L.n + (p.L.ref ? ' (' + p.L.ref + ')' : '') +
        ' and its ' + p.L.photos.length + ' photo(s)?')) return;
    deletePin(p.s.id);
  }
  $('pinAddMode').addEventListener('click', function () {
    setTool('pin');
    if (isMobile()) setRail(false);
  });
  $('pinShowList').addEventListener('click', function () { showPinPanel(); });
  $('pinRenum').addEventListener('click', function () {
    const pins = livePins();
    if (!pins.length) return;
    pins.forEach(function (p, i) { p.L.n = String(i + 1); });
    redrawAll(); renderPins();
    toast('Renumbered 1–' + pins.length + ' in page order');
  });

  /* ---- photo viewer ---- */
  let lbId = null, lbK = 0;
  function openLb(id, k) {
    const L = S.locs[id];
    if (!L || !L.photos.length) { toast('No photos on this pin yet'); return; }
    lbId = id;
    const p = findPin(id);
    $('lbnum').textContent = L.n;
    $('lbtitle').textContent = L.ref || 'Location ' + L.n;
    $('lbmeta').textContent = [L.desc, L.boq ? 'BOQ ' + L.boq : '', p ? 'Page ' + p.page : '']
                               .filter(Boolean).join(' · ');
    $('lbnote').textContent = L.note || '';
    const many = L.photos.length > 1;
    $('lbstrip').innerHTML = many ? L.photos.map(function (ph, i) {
      return '<img src="' + esc(ph.src) + '" alt="" data-k="' + i + '">';
    }).join('') : '';
    $('lbprev').hidden = $('lbnext').hidden = !many;
    $('lb').hidden = false;
    showLb(k || 0);
  }
  function showLb(k) {
    const L = S.locs[lbId]; if (!L || !L.photos.length) { closeLb(); return; }
    lbK = (k + L.photos.length) % L.photos.length;
    lbZ = 1; lbX = 0; lbY = 0; lbPaint();
    $('lbimg').src = L.photos[lbK].src;
    $('lbimg').alt = L.photos[lbK].cap || $('lbtitle').textContent;
    $('lbcap').textContent = L.photos[lbK].cap || '';
    $('lbcount').textContent = L.photos.length > 1 ? (lbK + 1) + ' / ' + L.photos.length : '';
    Array.prototype.forEach.call($('lbstrip').children, function (c, i) {
      c.classList.toggle('on', i === lbK);
      if (i === lbK) c.scrollIntoView({ block: 'nearest', inline: 'center' });
    });
  }
  function closeLb() {
    const lb = $('lb');
    if (!lb || lb.hidden) return false;
    lb.hidden = true; $('lbimg').removeAttribute('src'); lbId = null; lbPts.clear();
    return true;
  }
  $('lbprev').addEventListener('click', function () { showLb(lbK - 1); });
  $('lbnext').addEventListener('click', function () { showLb(lbK + 1); });
  $('lbclose').addEventListener('click', closeLb);
  $('lbstrip').addEventListener('click', function (e) { if (e.target.dataset.k) showLb(+e.target.dataset.k); });
  /* a click beside the photo closes it; a finger there is only a slip */
  $('lb').addEventListener('click', function (e) {
    if (!lbTouch && (e.target.id === 'lb' || e.target.id === 'lbmain')) closeLb();
  });

  /* fingers on the photo: swipe to the next one, pinch or double-tap to zoom,
     drag to look around once zoomed. lbX/lbY are from the middle of the stage. */
  const LB_MAX_ZOOM = 5;
  let lbZ = 1, lbX = 0, lbY = 0, lbTouch = false, lbGest = null, lbLastTap = 0;
  const lbPts = new Map();
  function lbPaint(ease) {
    const im = $('lbimg');
    im.style.transition = ease ? 'transform .18s ease-out' : 'none';
    im.style.transform = 'translate(' + lbX + 'px,' + lbY + 'px) scale(' + lbZ + ')';
  }
  /* the stage's middle, so a point can be held under the fingers */
  function lbCentre(x, y) {
    const r = $('lbmain').getBoundingClientRect();
    return { x: x - r.left - r.width / 2, y: y - r.top - r.height / 2 };
  }
  function lbClamp() {
    const m = $('lbmain'), im = $('lbimg');
    const mx = Math.max(0, (im.offsetWidth * lbZ - m.clientWidth) / 2);
    const my = Math.max(0, (im.offsetHeight * lbZ - m.clientHeight) / 2);
    lbX = Math.max(-mx, Math.min(mx, lbX));
    lbY = Math.max(-my, Math.min(my, lbY));
  }
  function lbZoomAt(z, c) {
    const k = z / lbZ;
    lbX = c.x - (c.x - lbX) * k; lbY = c.y - (c.y - lbY) * k; lbZ = z;
    lbClamp();
  }
  function lbTwoFingers() {
    const p = Array.from(lbPts.values());
    return { d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1,
             c: lbCentre((p[0].x + p[1].x) / 2, (p[0].y + p[1].y) / 2) };
  }
  function lbOneFinger(e, moved) {
    lbGest = { x0: e.clientX, y0: e.clientY, x: lbX, y: lbY, t: Date.now(), moved: moved };
  }
  /* slide the photo off, then bring the next one in from the other side */
  function lbSlide(dir) {
    const w = $('lbmain').clientWidth;
    lbX = -dir * w; lbPaint(true);
    setTimeout(function () {
      if (lbId === null) return;
      showLb(lbK + dir);
      lbX = dir * w; lbPaint();
      void $('lbimg').offsetWidth;
      lbX = 0; lbPaint(true);
    }, 170);
  }
  $('lbmain').addEventListener('pointerdown', function (e) {
    lbTouch = e.pointerType === 'touch';
    if (!lbTouch) return;
    try { this.setPointerCapture(e.pointerId); } catch (err) { /* the move still arrives */ }
    lbPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (lbPts.size === 1) lbOneFinger(e, false);
    else if (lbPts.size === 2) { const t = lbTwoFingers(); lbGest = { pinch: true, d: t.d, z: lbZ, c: t.c }; }
  });
  $('lbmain').addEventListener('pointermove', function (e) {
    if (!lbPts.has(e.pointerId) || !lbGest) return;
    lbPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (lbGest.pinch) {
      if (lbPts.size < 2) return;
      const t = lbTwoFingers();
      lbX += t.c.x - lbGest.c.x; lbY += t.c.y - lbGest.c.y; lbGest.c = t.c;
      lbZoomAt(Math.max(1, Math.min(LB_MAX_ZOOM, lbGest.z * t.d / lbGest.d)), t.c);
      lbPaint();
      return;
    }
    const dx = e.clientX - lbGest.x0, dy = e.clientY - lbGest.y0;
    if (!lbGest.moved && Math.hypot(dx, dy) < 8) return;
    lbGest.moved = true;
    if (lbZ > 1) { lbX = lbGest.x + dx; lbY = lbGest.y + dy; lbClamp(); }
    else lbX = S.locs[lbId].photos.length > 1 ? dx : dx * 0.25;   /* one photo: a little give */
    lbPaint();
  });
  function lbLift(e) {
    if (!lbPts.delete(e.pointerId) || !lbGest) return;
    const g = lbGest;
    if (lbPts.size) {
      /* one finger of a pinch stays down: it carries on as a drag */
      if (g.pinch && lbPts.size === 1) {
        const f = lbPts.values().next().value;
        lbOneFinger({ clientX: f.x, clientY: f.y }, true);
      }
      return;
    }
    lbGest = null;
    if (e.type === 'pointercancel') { if (lbZ === 1) { lbX = 0; lbPaint(true); } return; }
    if (g.pinch) return;
    if (!g.moved) {
      const now = Date.now(), twice = now - lbLastTap < 300;
      lbLastTap = twice ? 0 : now;
      if (!twice) return;
      if (lbZ > 1) { lbZ = 1; lbX = 0; lbY = 0; } else lbZoomAt(2.5, lbCentre(e.clientX, e.clientY));
      lbPaint(true);
      return;
    }
    if (lbZ > 1) return;
    const dx = e.clientX - g.x0, n = S.locs[lbId].photos.length;
    const fast = Math.abs(dx) / Math.max(1, Date.now() - g.t) > 0.5;
    if (n > 1 && (Math.abs(dx) > $('lbmain').clientWidth * 0.22 || (fast && Math.abs(dx) > 24))) lbSlide(dx < 0 ? 1 : -1);
    else { lbX = 0; lbPaint(true); }
  }
  $('lbmain').addEventListener('pointerup', lbLift);
  $('lbmain').addEventListener('pointercancel', lbLift);
  document.addEventListener('keydown', function (e) {
    if ($('lb').hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeLb(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopImmediatePropagation(); showLb(lbK - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopImmediatePropagation(); showLb(lbK + 1); }
    else e.stopImmediatePropagation();
  }, true);

  /* ---- pins project files ---- */
  $('pinSave').addEventListener('click', function () {
    if (!S.items.length) { toast('Open a drawing first'); return; }
    const btn = this;
    btn.disabled = true; btn.textContent = 'Saving…';
    /* let the button repaint before the base64 pass locks the thread */
    setTimeout(async function () {
      try {
        const data = await withBytes(S.sources, function () { return buildProject(); });
        const text = JSON.stringify(data);
        const name = S.baseName + '-project.json';
        download(text, name, 'application/json');
        toast('Saved <b>' + esc(name) + '</b> · ' + bytesLabel(text.length) +
              ' · drawing, marks, pins and photos are all inside it');
      } catch (err) {
        toast('This project could not be saved — it may be too large for the browser');
      } finally {
        btn.disabled = false; btn.textContent = 'Save project';
      }
    }, 30);
  });

  /* ---- exports, from the Save popover ---- */
  /* The Export report button opens a chooser under Save; whichever format is
     picked runs here and shows its progress on that same button. */
  $('pinExpGo').addEventListener('click', function () {
    if (!livePins().length) { toast('Add at least one pin first'); return; }
    if (viewerBusy) return;
    $('expPop').hidden ? openPop('expPop', $('btnSave')) : closePops();
  });

  $('expAsPdf').addEventListener('click', async function () {
    closePops();
    if (!livePins().length) { toast('Add at least one pin first'); return; }
    const btn = $('pinExpGo');
    btn.disabled = true; btn.textContent = 'Building…';
    toast('Building the report…');
    try {
      const name = S.baseName + '-pins.pdf';
      download(await buildPdf(S.items, null, { photos: true }, 'blob'), name);
      toast('Exported <b>' + esc(name) + '</b>');
    } catch (err) {
      toast(esc(saveError(err, 'The report could not be built')), true);
    } finally {
      btn.disabled = false; btn.textContent = 'Export report';
    }
  });

  /* View-only HTML file plus an assets folder beside it: the page images and every
     photo are real .jpg files the HTML links to. With a folder picker (Chrome, Edge)
     both are written straight into the folder you choose; otherwise a .zip carries
     the same layout — unzip it and open the .html. */
  let viewerBusy = false;
  function slugName(t) {
    return String(t == null ? '' : t).replace(/[^\w -]+/g, ' ').trim()
      .replace(/\s+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '');
  }
  function dataUrlBlob(u) {
    const str = String(u), i = str.indexOf(',');
    const mime = str.slice(5, i).split(';')[0] || 'image/jpeg';
    return new Blob([dataUrlBytes(u)], { type: mime });
  }
  async function pickFolder() {
    if (!window.showDirectoryPicker) return null;
    try { return await window.showDirectoryPicker({ mode: 'readwrite', id: 'adddots-viewer' }); }
    catch (err) { return null; }            /* cancelled — fall back to a zip */
  }
  async function writeInto(dir, name, blob) {
    const h = await dir.getFileHandle(name, { create: true });
    const w = await h.createWritable();
    await w.write(blob); await w.close();
  }

  $('expAsView').addEventListener('click', async function () {
    closePops();
    if (!livePins().length) { toast('Add at least one pin first'); return; }
    if (viewerBusy) return;
    viewerBusy = true;
    const btn = $('pinExpGo');
    btn.disabled = true;
    /* ask for the folder first, while the click still counts as a user gesture */
    const dir = await pickFolder();
    toast('Building the web viewer…');
    const base = S.baseName.replace(/[^\w.-]+/g, '-') || 'document';
    const assetDir = base + '-assets';
    try {
      const withPins = S.items.filter(function (it) {
        return it.shapes.some(function (s) { return s.t === 'pin' && S.locs[s.id]; });
      });
      const pages = [], locs = {}, assets = [], used = {};
      const pad = String(S.items.length).length < 2 ? 2 : String(S.items.length).length;
      function unique(name) {
        const dot = name.lastIndexOf('.'), stem = name.slice(0, dot), ext = name.slice(dot);
        let out = name, c = 2;
        while (used[out.toLowerCase()]) out = stem + '-' + (c++) + ext;
        used[out.toLowerCase()] = 1;
        return out;
      }

      for (let k = 0; k < withPins.length; k++) {
        const it = withPins[k];
        btn.textContent = 'Page ' + (k + 1) + ' / ' + withPins.length + '…';
        await breathe();
        await ensurePage(it);
        const v1 = it.page.getViewport({ scale: 1, rotation: it.page.rotate + it.rot });
        const c1 = cropRectIn(v1, it.crop);
        const dpi = 2400 * 72 / Math.max(c1 ? c1.width : v1.width, c1 ? c1.height : v1.height);
        const label = String(S.items.indexOf(it) + 1);
        const file = unique('page-' + label.padStart(pad, '0') + '.jpg');
        assets.push({ name: file, blob: await pageToJpeg(it, dpi, 0.85, true) });
        const vp = jpgViewport(it, dpi), c = cropRectIn(vp, it.crop);
        const w = c ? c.width : vp.width, h = c ? c.height : vp.height;
        const ox = c ? c.left : 0, oy = c ? c.top : 0;
        const list = [];
        it.shapes.forEach(function (s) {
          if (s.t !== 'pin' || !S.locs[s.id]) return;
          const q = vp.convertToViewportPoint(s.a[0], s.a[1]);
          list.push({ id: s.id, x: +((q[0] - ox) / w * 100).toFixed(3), y: +((q[1] - oy) / h * 100).toFixed(3) });
          if (locs[s.id]) return;
          const L = cleanLoc(S.locs[s.id], s.id);
          const stem = String(L.n).padStart(2, '0') + '-' + (slugName(L.ref) || slugName(L.desc) || 'pin');
          L.photos = L.photos.map(function (ph, i) {
            const ext = /^data:image\/png/i.test(ph.src) ? '.png' : '.jpg';
            const name = unique(stem + '-' + (i + 1) + ext);
            assets.push({ name: name, blob: dataUrlBlob(ph.src) });
            return { src: assetDir + '/' + name, cap: ph.cap };
          });
          locs[s.id] = L;
        });
        pages.push({ label: label, src: assetDir + '/' + file, w: Math.round(w), h: Math.round(h), pins: list });
      }

      const json = JSON.stringify({ title: S.baseName, pages: pages, locs: locs }).replace(/</g, '\\u003c');
      const body = $('pinViewerTpl').innerHTML.replace('/*VDATA*/', function () { return json; });
      const html = new Blob(['<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>' + esc(S.baseName) + ' — pins</title></head><body>' + body + '</body></html>'],
        { type: 'text/html' });
      const htmlName = base + '-viewer.html';

      btn.textContent = 'Saving…';
      if (dir) {
        try {
          await writeInto(dir, htmlName, html);
          const sub = await dir.getDirectoryHandle(assetDir, { create: true });
          for (const a of assets) await writeInto(sub, a.name, a.blob);
          toast('Saved <b>' + esc(htmlName) + '</b> and the <b>' + esc(assetDir) + '</b> folder (' +
                assets.length + ' files) — keep them together');
          return;
        } catch (err) {
          toast('That folder could not be written to — downloading a .zip instead');
        }
      }
      const top = base + '-viewer/';
      const entries = [{ name: top + htmlName, data: new Uint8Array(await html.arrayBuffer()) }];
      for (const a of assets) {
        entries.push({ name: top + assetDir + '/' + a.name, data: new Uint8Array(await a.blob.arrayBuffer()) });
      }
      const zipName = base + '-viewer.zip';
      download(zipStore(entries), zipName, 'application/zip');
      toast('Saved <b>' + esc(zipName) + '</b> — unzip it, then open <b>' + esc(htmlName) +
            '</b> (the <b>' + esc(assetDir) + '</b> folder sits beside it)');
    } catch (err) {
      toast('The viewer could not be built — try again');
    } finally {
      viewerBusy = false;
      btn.disabled = false; btn.textContent = 'Export report';
    }
  });

  /* ---- opening a saved report back into the editor ----
     A pins .json carries its photos inline. An exported Web Viewer .html keeps its
     page images and photos in the sibling -assets folder, so those files can be
     picked alongside it and are matched back up by file name. */
  function isProjectFile(f) {
    return f && /\.(json|html?|htm)$/i.test(f.name || '');
  }
  function isImageFile(f) {
    return f && (/^image\//.test(f.type || '') || /\.(jpe?g|png|webp)$/i.test(f.name || ''));
  }
  function baseNameOf(pathish) {
    return String(pathish || '').split(/[\\/]/).pop().toLowerCase();
  }
  function readText(f) {
    return new Promise(function (res, rej) {
      const r = new FileReader();
      r.onload = function () { res(r.result); };
      r.onerror = function () { rej(new Error('The file could not be read')); };
      r.readAsText(f);
    });
  }
  function readDataUrl(f) {
    return new Promise(function (res, rej) {
      const r = new FileReader();
      r.onload = function () { res(r.result); };
      r.onerror = function () { rej(new Error('The file could not be read')); };
      r.readAsDataURL(f);
    });
  }
  /* file name -> data URL, for the assets that came with a viewer export */
  async function assetPool(files) {
    const pool = {};
    for (const f of files) {
      try { pool[baseNameOf(f.name)] = await readDataUrl(f); } catch (err) { /* skip it */ }
    }
    return pool;
  }

  /* the shape an exported Web Viewer stores in its #vdata block */
  function isViewerData(d) {
    return d && Array.isArray(d.pages) && d.locs && typeof d.locs === 'object';
  }

  function loadViewerProject(d, pool) {
    const byLabel = {};
    S.items.forEach(function (it, i) { byLabel[String(i + 1)] = it; });
    snapshot();
    let placed = 0, skipped = 0, gotPhotos = 0, lostPhotos = 0;
    const seen = {};
    d.pages.forEach(function (P) {
      const it = byLabel[String(P.label)] || S.items[0];
      if (!it || !it.vp) { skipped += (P.pins || []).length; return; }
      const vp = it.vp, c = cropRectIn(vp, it.crop);
      const w = c ? c.width : vp.width, h = c ? c.height : vp.height;
      (P.pins || []).forEach(function (q) {
        const L = d.locs[q.id];
        if (!L) { skipped++; return; }
        let id = q.id;
        if (seen[id] || S.locs[id]) id = uid();
        seen[id] = 1;
        const clean = cleanLoc(L, id);
        clean.photos = (clean.photos || []).map(function (ph) {
          const hit = pool ? pool[baseNameOf(ph.src)] : null;
          if (hit) { gotPhotos++; return { src: hit, cap: ph.cap || '' }; }
          if (/^data:/i.test(ph.src)) { gotPhotos++; return ph; }
          lostPhotos++;
          return null;
        }).filter(Boolean);
        S.locs[id] = clean;
        const vx = it.off.left + (+q.x / 100) * w, vy = it.off.top + (+q.y / 100) * h;
        it.shapes.push({ t: 'pin', a: vp.convertToPdfPoint(vx, vy), id: id });
        placed++;
      });
    });
    redrawAll(); updateMeta(); renderPins(); showPinPanel();
    let msg = 'Loaded <b>' + placed + '</b> pins';
    if (gotPhotos) msg += ' · ' + gotPhotos + ' photos';
    if (skipped) msg += ' · ' + skipped + ' skipped (page not in this PDF)';
    toast(msg);
    if (lostPhotos) {
      toast('<b>' + lostPhotos + '</b> photo(s) not found · pick the <b>-assets</b> folder’s ' +
            'images together with the .html to bring them back');
    }
  }

  /* ---- the whole job in one file ----
     A project carries the source PDFs byte for byte, the page order with every
     rotation and crop, all the marks, and every pin with its photos. Opening one
     rebuilds the session exactly, so it is a real save, not just a pin list. */
  function bytesToB64(u8) {
    let out = '';
    const CH = 0x8000;                       /* chunked, or a big drawing blows the stack */
    for (let i = 0; i < u8.length; i += CH) {
      out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(out);
  }
  function b64ToBytes(b) {
    const bin = atob(String(b || ''));
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }

  function buildProject(withBytes) {
    const used = {};
    S.items.forEach(function (it) { if (it.src) used[it.src.id] = it.src; });
    const locs = {};
    Object.keys(S.locs).forEach(function (id) { locs[id] = cleanLoc(S.locs[id], id); });
    return {
      app: 'add-dots-project', version: 2,
      baseName: S.baseName, current: S.current,
      sources: Object.keys(used).map(function (k) {
        const s = used[k];
        const out = { id: s.id, name: s.name, synthetic: !!s.synthetic };
        if (s.blank) out.blank = true;
        if (withBytes !== false) out.b64 = bytesToB64(s.bytes);
        return out;
      }),
      items: S.items.map(function (it) {
        return {
          s: it.src ? it.src.id : null, num: it.num, rot: it.rot || 0, added: !!it.added,
          crop: it.crop ? { x: it.crop.x, y: it.crop.y, w: it.crop.w, h: it.crop.h } : null,
          name: it.name || null,
          shapes: (it.shapes || []).map(function (sh) { return Object.assign({}, sh); })
        };
      }),
      locs: locs
    };
  }

  /* moved: a tab brought over from another window, which is no project to
     the reader — it keeps its own name and says nothing */
  /* from: an editable PDF it came out of ({file}): it opens as that file,
     its workspace as it was left, and Save writes it again as itself */
  async function openProject(d, moved, from) {
    /* (opened as a file, the replacing was asked about already) */
    if (S.items.length && !from && !okToReplace()) return false;
    if (!moved) toast('Opening the project…');
    let srcs;
    try {
      srcs = [];
      for (const s of (d.sources || [])) {
        if (s.range) {
          /* a big file read as needed, moved here from another window */
          const f = await RANGED.reopen(s.range.path, s.name || 'document.pdf');
          let doc;
          try { doc = await pdfjsLib.getDocument(RANGED.params(f)).promise; }
          catch (e) { RANGED.close(f.adddotsRange); throw e; }
          srcs.push({ old: s.id, name: f.name, synthetic: false, bytes: null, doc: doc,
                      lazy: { id: f.adddotsRange, size: f.size }, path: s.range.path });
          continue;
        }
        const bytes = s.bytes || b64ToBytes(s.b64);
        const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
        /* projects saved before blank pages were told apart from edited
           copies: a blank one is the synthetic source called Blank page */
        srcs.push({ old: s.id, name: s.name || 'document.pdf', synthetic: !!s.synthetic,
                    blank: !!s.blank || (!!s.synthetic && s.name === 'Blank page'),
                    bytes: bytes, doc: doc });
      }
    } catch (err) {
      toast('The drawing inside that project could not be opened');
      return false;
    }
    if (!srcs.length) { toast('That project has no drawing in it'); return false; }

    hardReset();
    if (S.tool !== 'select') setTool('select');
    setBoard(false);
    S.fileKind = from ? 'project' : 'pdf';
    S.target = null;
    /* a tab moved to a window of its own: Save carries on as it was */
    if (moved && d.file && typeof d.file === 'object') {
      S.fileKind = d.file.kind === 'project' ? 'project' : 'pdf';
      S.target = d.file.target && typeof d.file.target === 'object' ? d.file.target : null;
    }
    const byOld = {};
    srcs.forEach(function (s) {
      const src = { id: ++srcId, name: s.name, bytes: s.bytes, doc: s.doc };
      if (s.synthetic) src.synthetic = true;
      if (s.blank) src.blank = true;
      if (s.lazy) { src.lazy = s.lazy; src.path = s.path; }
      S.sources.push(src);
      byOld[s.old] = src;
    });

    (d.items || []).forEach(function (i) {
      const src = byOld[i.s];
      if (!src || i.num < 1 || i.num > src.doc.numPages) return;
      const it = newItem(src, i.num, i.rot || 0, !!i.added);
      it.crop = i.crop || null;
      if (typeof i.name === 'string' && i.name.trim()) it.name = i.name.trim().slice(0, 120);
      if (i.fields && typeof i.fields === 'object') it.fields = i.fields;
      it.shapes = (Array.isArray(i.shapes) ? i.shapes : []).filter(function (sh) {
        return sh && typeof sh === 'object' && typeof sh.t === 'string';
      }).map(cleanShape);
      S.items.push(it);
    });
    if (!S.items.length) {
      srcs.forEach(function (s) {
        for (let n = 1; n <= s.doc.numPages; n++) S.items.push(newItem(byOld[s.old], n, 0, false));
      });
    }

    S.locs = {};
    Object.keys(d.locs || {}).forEach(function (id) { S.locs[id] = cleanLoc(d.locs[id], id); });

    /* the layers, and the workspace as it was left (an editable PDF) */
    if (Array.isArray(d.layers) && d.layers.length) {
      S.layers = d.layers.filter(function (l) { return l && typeof l.id === 'string'; }).map(function (l) { return Object.assign({}, l); });
    }
    const ws = d.workspace && typeof d.workspace === 'object' ? d.workspace : {};
    if (ws.board) setBoard(true);

    S.baseName = d.baseName || 'project';
    S.baseCount = S.items.length;
    const nPins = livePins().length;
    S.metaBase = '<b>' + esc(S.baseName) + '</b> · project';
    $('meta').innerHTML = S.metaBase;
    $('saveName').value = S.baseName + '-edited.pdf';
    if (from) {
      const fname = from.file.name || 'document.pdf';
      S.baseName = fname.replace(/\.pdf$/i, '');
      S.metaBase = '<b>' + esc(fname) + '</b> · editable PDF';
      $('meta').innerHTML = S.metaBase;
      $('saveName').value = fname;
      /* Save writes it again as itself: onto the file where the app knows it */
      S.target = { kind: 'project', name: fname, handle: null, path: from.file.adddotsPath || null };
    }

    $('openPanel').hidden = true;
    $('errMsg').hidden = true;
    $('pwRow').classList.remove('show');
    if (!isMobile() && !EXT.railOnPress) { rail.hidden = false; $('btnRail').classList.add('on'); }
    syncScrim();
    await syncAll();
    goTo(Math.max(1, Math.min(S.items.length, d.current || 1)));
    stage.focus();
    renderPins();
    if (nPins) showPinPanel();
    if (from || moved) {
      /* the drawing scale the dimensions read in, and the zoom it was left at */
      const sc = ws.scale;
      if (sc && EXT.draw) {
        if (sc.custom) EXT.draw.setScale(sc.custom, sc.unit);
        else if (EXT.draw.setDrawingScale) EXT.draw.setDrawingScale(sc.denom || 1, sc.unit);
      }
      EXT.emit('meta');
      if (ws.zoom > 0 && Math.abs(ws.zoom - S.scale) > 0.01) zoomGlide(ws.zoom);
    }
    if (from) {
      toast('Editable PDF open · <b>' + S.items.length + '</b> page' + (S.items.length > 1 ? 's' : ''));
      return true;
    }
    const nPhotos = Object.keys(S.locs).reduce(function (a, k) {
      return a + ((S.locs[k].photos || []).length);
    }, 0);
    if (moved) {
      S.metaBase = '<b>' + esc(d.name || (S.target && S.target.name) || docName()) + '</b>' +
        (S.fileKind === 'project' ? ' · editable PDF' : '');
      $('meta').innerHTML = S.metaBase;
      if (S.target) $('saveName').value = S.target.name;
      return true;
    }
    toast('Project open · <b>' + S.items.length + '</b> pages · <b>' + nPins + '</b> pins · ' +
          '<b>' + nPhotos + '</b> photos');
    return true;
  }

  /* one door for every kind of saved report */
  async function applyProject(d, pool, name) {
    /* a full project brings its own drawing, so it opens on its own */
    if (d && d.app === 'add-dots-project' && Array.isArray(d.sources)) {
      await openProject(d);
      return 'ok';
    }
    if (!S.items.length) return 'need-pdf';
    if (d && d.app === 'add-dots-pins' && Array.isArray(d.pins)) { loadOwnPins(d); return 'ok'; }
    if (isViewerData(d)) { loadViewerProject(d, pool); return 'ok'; }
    if (d && d.plan && Array.isArray(d.locations)) { loadSiteProject(d, name); return 'ok'; }
    toast('That file has no pin or project data in it');
    return 'bad';
  }

  /* a report picked before any drawing waits here until a PDF is opened */
  let pendingProject = null;
  function stashProject(d, pool, name) {
    pendingProject = { d: d, pool: pool, name: name };
    toast('Report <b>' + esc(name) + '</b> is ready');
  }
  function flushProject() {
    const p = pendingProject;
    if (!p || !S.items.length) return;
    pendingProject = null;
    setTimeout(function () { applyProject(p.d, p.pool, p.name); }, 80);
  }

  /* pulls the project + its assets out of whatever the user picked */
  async function takeProjectFiles(files) {
    const proj = files.filter(isProjectFile);
    if (!proj.length) return null;
    const imgs = files.filter(isImageFile);
    let d;
    try { d = readProject(await readText(proj[0])); }
    catch (err) { toast('That file has no pin or project data in it'); return null; }
    const pool = imgs.length ? await assetPool(imgs) : null;
    return { d: d, pool: pool, name: proj[0].name };
  }

  function readProject(text) {
    const t = String(text).replace(/^﻿/, '').trim();
    if (t.charAt(0) === '{') return JSON.parse(t);
    const doc = new DOMParser().parseFromString(t, 'text/html');
    /* #vdata is what this app's own Web Viewer writes; #pdata is the older layout */
    const node = doc.querySelector('#vdata') || doc.querySelector('#pdata');
    if (!node) throw new Error('no data');
    return JSON.parse(node.textContent);
  }
  /* A project, report or viewer file may come from anyone, so what it says a
     photo is and what colour a mark is gets checked before it is used. A photo
     is image data, a blob, or a plain relative file name to be matched against
     the images picked with it — never anything that could close an attribute. */
  function safeSrc(u) {
    u = typeof u === 'string' ? u.trim() : '';
    if (/^data:image\/(png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(u)) return u;
    if (/^blob:https?:\/\/[^\s"'<>]+$/i.test(u)) return u;
    if (/^[\w\- .()%/]+\.(png|jpe?g|gif|webp|bmp)$/i.test(u) && u.indexOf('..') < 0) return u;
    return '';
  }
  function safeColour(c, fallback) {
    return (typeof c === 'string' && /^(#[0-9a-f]{3,8}|none|transparent)$/i.test(c.trim())) ? c.trim() : fallback;
  }
  function cleanShape(sh) {
    const o = Object.assign({}, sh);
    if ('c' in o) o.c = safeColour(o.c, '#E2483D');
    if ('fill' in o) o.fill = safeColour(o.fill, null);
    if ('lo' in o) { const lo = Number(o.lo); if (isFinite(lo) && lo >= 0 && lo < 1) o.lo = lo; else delete o.lo; }
    /* a gradient's colours end up in the page's markup: #hex only */
    if ('grad' in o) { o.grad = E.cleanGrad(o.grad); if (!o.grad) delete o.grad; }
    /* a picture's Photo settings (js/photo.js), and the copy made from them:
       only known settings in range, and the copy only as picture data */
    if ('ph' in o || 'rend' in o) {
      const ph = EXT.photo ? EXT.photo.clean(o.ph) : null;
      if (ph) o.ph = ph; else delete o.ph;
      const okPic = typeof o.rend === 'string' && /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/i.test(o.rend);
      if (!ph || !okPic) { delete o.rend; delete o.rk; }
      else if (typeof o.rk !== 'string') delete o.rk;
    }
    if (o.note && typeof o.note === 'object') {
      o.note = Object.assign({}, o.note, {
        text: String(o.note.text || ''),
        replies: Array.isArray(o.note.replies) ? o.note.replies : []
      });
    }
    return o;
  }
  function cleanLoc(L, id) {
    return {
      id: id, n: String(L.n == null ? '' : L.n), ref: String(L.ref || ''), desc: String(L.desc || ''),
      boq: String(L.boq || ''), note: String(L.note || ''),
      photos: (L.photos || []).filter(function (ph) { return ph && safeSrc(ph.src); })
        .map(function (ph) {
          const o = { src: safeSrc(ph.src), cap: String(ph.cap || '') };
          /* the clean original and the marks travel too, so measurements stay editable */
          if (Array.isArray(ph.marks) && ph.marks.length) {
            o.marks = ph.marks;
            o.orig = safeSrc(ph.orig) || o.src;
          }
          return o;
        })
    };
  }

  $('pinProjIn').addEventListener('change', async function (e) {
    const files = Array.prototype.slice.call(e.target.files || []); e.target.value = '';
    if (!files.length) return;
    toast('Reading ' + esc(files[0].name) + '…');
    const proj = await takeProjectFiles(files);
    if (proj && await applyProject(proj.d, proj.pool, proj.name) === 'need-pdf') {
      toast('Open the drawing first, then load this report');
    }
  });

  function loadOwnPins(d) {
    const byId = {};
    (d.locations || []).forEach(function (L) { byId[L.id] = L; });
    snapshot();
    let n = 0, skipped = 0;
    d.pins.forEach(function (p) {
      const it = S.items[(p.page | 0) - 1];
      if (!it || !byId[p.id]) { skipped++; return; }
      const id = S.locs[p.id] ? uid() : p.id;
      S.locs[id] = cleanLoc(byId[p.id], id);
      it.shapes.push({ t: 'pin', a: [+p.x, +p.y], id: id });
      n++;
    });
    redrawAll(); updateMeta(); renderPins(); showPinPanel();
    toast('Loaded <b>' + n + '</b> pins' + (skipped ? ' · ' + skipped + ' skipped (page not in this PDF)' : ''));
  }

  /* A Site Photo project marks an image of the drawing in percent. Those percentages
     land on the page on screen, as it is shown — rotated and cropped. */
  function loadSiteProject(d, name) {
    const it = S.items[S.current - 1];
    if (!it || !it.vp) { toast('Open the drawing page first'); return; }
    const vp = it.vp, c = cropRectIn(vp, it.crop);
    const w = c ? c.width : vp.width, h = c ? c.height : vp.height;
    const locs = d.locations.filter(function (L) { return L && isFinite(L.x) && isFinite(L.y); });
    if (!locs.length) { toast('That project has no locations'); return; }
    snapshot();
    locs.forEach(function (L) {
      const id = (L.id && !S.locs[L.id]) ? L.id : uid();
      S.locs[id] = cleanLoc(L, id);
      const vx = it.off.left + (+L.x / 100) * w, vy = it.off.top + (+L.y / 100) * h;
      it.shapes.push({ t: 'pin', a: vp.convertToPdfPoint(vx, vy), id: id });
    });
    redrawAll(); updateMeta(); renderPins(); showPinPanel();
    let warn = '';
    if (d.plan && d.plan.w && d.plan.h) {
      const a1 = d.plan.w / d.plan.h, a2 = w / h;
      if (Math.abs(a1 - a2) / a2 > 0.03) warn = ' · <b>plan shape differs from this page</b> — check positions';
    }
    const np = locs.reduce(function (a, L) { return a + ((L.photos || []).length); }, 0);
    toast('Placed <b>' + locs.length + '</b> pins (' + np + ' photos) on page ' + S.current + warn);
  }

  /* ---- pins in the saved PDF ----
     The discs, the photo appendix and their links are drawn by the engine
     (packages/engine/src/pins.ts); see buildPdf. */
  function dataUrlBytes(u) { return E.dataUrlBytes(u); }

  /* ---------------- text editing ---------------- */

  /* find the whole line of original text under a point (inner coords) */
  function lineUnder(it, x, y) {
    const spans = it.tl.querySelectorAll('span');
    const sf = it.tlScale || S.scale;   /* the word sizes are stored at 100% */
    if (!spans.length) return null;
    const ir = it.inner.getBoundingClientRect();
    let hit = null, hitR = null;
    for (let i = 0; i < spans.length; i++) {
      const r = spans[i].getBoundingClientRect();
      const bx = r.left - ir.left, by = r.top - ir.top;
      if (x >= bx - 1 && x <= bx + r.width + 1 && y >= by - 1 && y <= by + r.height + 1) {
        hit = spans[i]; hitR = { x: bx, y: by, w: r.width, h: r.height };
        break;
      }
    }
    if (!hit) return null;

    const group = [];
    for (let i = 0; i < spans.length; i++) {
      const r = spans[i].getBoundingClientRect();
      const by = r.top - ir.top, bh = r.height;
      const overlap = Math.min(by + bh, hitR.y + hitR.h) - Math.max(by, hitR.y);
      if (overlap > Math.min(bh, hitR.h) * 0.55) {
        group.push({ el: spans[i], x: r.left - ir.left, y: by, w: r.width, h: bh });
      }
    }
    group.sort(function (a, b) { return a.x - b.x; });

    let text = '', prev = null;
    group.forEach(function (g) {
      if (prev && g.x - (prev.x + prev.w) > parseFloat(prev.el.dataset.fh || 8) * sf * 0.25) text += ' ';
      text += g.el.textContent;
      prev = g;
    });

    const left = group[0].x;
    const top = Math.min.apply(null, group.map(function (g) { return g.y; }));
    const right = Math.max.apply(null, group.map(function (g) { return g.x + g.w; }));
    const bottom = Math.max.apply(null, group.map(function (g) { return g.y + g.h; }));
    const fh = parseFloat(hit.dataset.fh || 12) * sf;
    const asc = parseFloat(hit.dataset.asc || 12 * 0.78) * sf;
    return {
      text: text, left: left, top: top, width: right - left, height: bottom - top,
      baseline: parseFloat(hit.dataset.top || 0) * sf + asc, sizePx: fh
    };
  }

  /* dominant colour just outside a box, so the patch blends in */
  function sampleBg(it, box) {
    try {
      const ctx = it.canvas.getContext('2d', { willReadFrequently: true });
      const counts = {};
      const pad = 3;
      const pts = [];
      for (let f = 0; f <= 1; f += 0.2) {
        pts.push([box.left + box.width * f, box.top - pad]);
        pts.push([box.left + box.width * f, box.top + box.height + pad]);
      }
      pts.push([box.left - pad, box.top + box.height / 2]);
      pts.push([box.left + box.width + pad, box.top + box.height / 2]);
      pts.forEach(function (q) {
        const x = Math.round(q[0] * DPR), y = Math.round(q[1] * DPR);
        if (x < 0 || y < 0 || x >= it.canvas.width || y >= it.canvas.height) return;
        const d = ctx.getImageData(x, y, 1, 1).data;
        const k = d[0] + ',' + d[1] + ',' + d[2];
        counts[k] = (counts[k] || 0) + 1;
      });
      let best = null, n = -1;
      Object.keys(counts).forEach(function (k) { if (counts[k] > n) { n = counts[k]; best = k; } });
      if (!best) return '#FFFFFF';
      const p = best.split(',').map(Number);
      return '#' + p.map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('').toUpperCase();
    } catch (e) { return '#FFFFFF'; }
  }

  /* Zooming or laying the pages out again while text is being typed: the
     text is kept (as a click away would), then opened again on the same
     text, the same characters selected, once the page is drawn at its new
     size, so typing carries on where it was. */
  let editHold = 0;
  function holdEditing() {
    const ed = S.editing;
    if (!ed) return null;
    const sel = edGetSel(ed.el), n = ed.it.shapes.length;
    editHold++;
    closeEditor(true, true);
    editHold--;
    const idx = ed.idx >= 0 ? ed.idx : (ed.it.shapes.length > n ? ed.it.shapes.length - 1 : -1);
    return idx >= 0 ? { it: ed.it, idx: idx, sel: sel } : null;
  }
  function resumeEditing(h) {
    if (!h) return;
    setTimeout(function () {
      if (S.editing || !h.it.vp || !h.it.shapes[h.idx] || h.it.shapes[h.idx].t !== 'text') return;
      openEditor(h.it, null, h.idx, true);
      if (S.editing) { edSetSel(S.editing.el, h.sel[0], h.sel[1]); S.editing.sel = edGetSel(S.editing.el); }
    }, 120);
  }

  function closeEditor(commit, quiet) {
    const ed = S.editing;
    if (!ed) return;
    const got = edRead(ed.el, ed.item);
    const val = got.text;
    S.editing = null;
    document.removeEventListener('selectionchange', ed.onSel);
    document.body.classList.remove('editing');
    ed.box.remove();
    syncTextButtons();
    /* for Edit Object: Esc on a line just lifted off the page puts it back */
    EXT.emit('textEditClosed', { it: ed.it, idx: ed.idx, commit: !!commit,
      changed: ed.idx < 0 || !ed.it.shapes[ed.idx] || ed.it.shapes[ed.idx].text !== val });
    /* on a phone, leaving the text ends the tool too: there is no Done */
    if (isMobile() && S.tool === 'text') setTool('select');

    if (!commit) { drawShapes(ed.it); return; }
    if (!edFontsDraw(val, got.styles)) {
      toast('Built-in fonts cover Latin text only');
      drawShapes(ed.it);
      return;
    }
    const empty = !val.trim();
    if (empty && !ed.item.patch) { drawShapes(ed.it); return; }

    snapshot();
    /* every style field lives on ed.item already (liveStyle keeps it in sync
       as the toolbar is used) — carry all of it over rather than hand-picking
       fields here, which is exactly how underline/strike went missing before */
    const next = Object.assign({}, ed.item, { text: val, runs: edRuns(got.styles, ed.item) });
    if (ed.idx >= 0) ed.it.shapes[ed.idx] = next; else ed.it.shapes.push(next);
    drawShapes(ed.it);
    drawThumb(ed.it);
    updateMeta();
    if (!quiet) toast(empty ? 'Text covered' : 'Text set');
  }

  /* on-screen size of the editing box — never below 16px on phones,
     or the mobile browser zooms the whole page when the field takes focus */
  function editPx(item) {
    const px = item.size * S.scale;
    return isMobile() ? Math.max(16, px) : px;
  }

  /* caretEnd: opened by a double-click, to carry on typing in the text
     rather than replace it */
  /* frame: a new area text frame, dragged with the Type tool ({left, top,
     width, height} on the page as shown) */
  /* New text is always area text: a click (or a tap) without a drag makes a
     frame too, from the point clicked, AREA_W points wide (less near the
     page's right edge) and one line tall; Auto Size grows it as lines are
     typed or pasted in. */
  const AREA_W = 240;
  function clickFrame(vp, pt) {
    const size = S.size, sc = S.scale;
    const room = (vp.width - pt[0]) / sc - 18;
    const w = Math.max(size * 6, Math.min(AREA_W, room));
    return { left: pt[0], top: pt[1], width: w * sc, height: size * 1.2 * sc };
  }
  function openEditor(it, pt, idx, caretEnd, frame) {
    if (S.editing) closeEditor(true);
    const vp = it.vp;
    if (!vp) return;
    /* on the page's own text, the Type tool edits that line (below) */
    if (idx < 0 && !frame && pt && !lineUnder(it, pt[0], pt[1])) frame = clickFrame(vp, pt);

    let item, box;
    if (idx >= 0) {
      /* re-open an existing text item */
      const s0 = it.shapes[idx];
      item = Object.assign({}, s0);
      box = textBox(s0, vp);
    } else if (frame) {
      /* area text: the frame dragged, the first line's baseline its size
         below the frame's top (textRect: the top is s.a[1] + size) */
      const size = S.size;
      const tl = vp.convertToPdfPoint(frame.left, frame.top);
      const br = vp.convertToPdfPoint(frame.left + frame.width, frame.top + frame.height);
      const x1 = Math.min(tl[0], br[0]), top = Math.max(tl[1], br[1]);
      item = {
        t: 'text', a: [x1, top - size], text: '', size: size, c: S.color, f: S.font, b: S.bold, i: S.ital,
        u: S.underline, k: S.strike, align: S.align, bg: S.bg, bgOp: S.bgOp, patch: null,
        aw: Math.round(Math.abs(br[0] - tl[0]) * 100) / 100, ah: Math.round(Math.abs(br[1] - tl[1]) * 100) / 100,
        /* Auto Size: the frame grows to hold what is typed or pasted in */
        fit: true
      };
      box = { left: frame.left, top: frame.top, width: frame.width, height: frame.height };
    } else {
      const line = lineUnder(it, pt[0], pt[1]);
      if (line) {
        const size = line.sizePx / S.scale;
        const pad = 2;
        const b = { left: line.left - pad, top: line.top - pad, width: line.width + pad * 2, height: line.height + pad * 2 };
        const tl = vp.convertToPdfPoint(b.left, b.top);
        const br = vp.convertToPdfPoint(b.left + b.width, b.top + b.height);
        const base = vp.convertToPdfPoint(line.left, line.baseline);
        item = {
          t: 'text', a: base, text: line.text, size: Math.round(size * 10) / 10,
          c: '#1C1F24', f: S.font, b: S.bold, i: S.ital, u: S.underline, k: S.strike,
          align: S.align, bg: null, bgOp: S.bgOp,
          patch: {
            x: Math.min(tl[0], br[0]), y: Math.min(tl[1], br[1]),
            w: Math.abs(br[0] - tl[0]), h: Math.abs(br[1] - tl[1]),
            c: sampleBg(it, b)
          }
        };
        box = b;
        $('txSize').value = item.size;
      } else {
        /* not reached: a click off the page's text made a frame above */
        return;
      }
    }

    const wrapEl = document.createElement('div');
    wrapEl.className = 'texted';
    wrapEl.style.left = box.left + 'px';
    wrapEl.style.top = box.top + 'px';

    /* one line until Enter, as in Word or Acrobat: the box grows to the
       right with the text instead of wrapping it */
    const ta = document.createElement('div');
    ta.className = 'txed';
    ta.contentEditable = 'true';
    ta.spellcheck = true;
    ta.setAttribute('role', 'textbox');
    ta.setAttribute('aria-multiline', 'true');
    ta.style.fontFamily = CSS_FONT[item.f];
    ta.style.fontSize = editPx(item) + 'px';
    edSpacing(ta, item);
    ta.style.color = item.c;
    ta.style.background = item.bg ? cssRgba(item.bg, item.bgOp == null ? 1 : item.bgOp)
                          : item.patch ? item.patch.c : 'transparent';
    if (item.aw && item.ah) {
      /* area text: the box is the frame, and the text wraps inside it */
      ta.classList.add('area');
      ta.style.width = (item.aw * S.scale) + 'px';
      /* the frame as tall as it shows (Auto Size: grown to its text) */
      ta.style.minHeight = (textRect(item).h * S.scale) + 'px';
    } else {
      ta.style.minWidth = Math.max(isMobile() ? 150 : 90, box.width) + 'px';
      ta.style.minHeight = Math.max(box.height, editPx(item) * 1.35) + 'px';
    }
    edRender(ta, String(item.text), edStyles(item), item.size);

    /* no Apply or Cancel: as in Acrobat and Foxit, a click anywhere else,
       another tool, or Ctrl+Enter keeps the text; Esc takes it back */
    wrapEl.appendChild(ta);
    it.inner.appendChild(wrapEl);
    document.body.classList.add('editing');
    const ed = S.editing = { it: it, item: item, idx: idx, box: wrapEl, el: ta, at: Date.now(),
                             sel: [0, 0], pending: null };

    /* hide the live item while its editor is open */
    if (idx >= 0) {
      const keep = it.shapes[idx];
      it.shapes[idx] = Object.assign({}, keep, { text: '', runs: null });
      drawShapes(it);
      it.shapes[idx] = keep;
    }

    let before = null;
    ta.addEventListener('beforeinput', function (e) {
      const s0 = edLiveSel(ed);
      before = { len: edRead(ta, ed.item).text.length, at: Math.min(s0[0], s0[1]) };
      /* pasted or dropped text comes in plain, in the style where it lands */
      if ((e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') && e.dataTransfer) {
        e.preventDefault();
        document.execCommand('insertText', false, e.dataTransfer.getData('text/plain').replace(/\r\n?/g, '\n'));
      } else if (e.inputType === 'insertParagraph') {
        e.preventDefault();
        document.execCommand('insertLineBreak');
      }
    });
    ta.addEventListener('input', function (e) {
      if (e.isComposing) return;
      const got = edRead(ta, ed.item);
      const pend = ed.pending;
      ed.pending = null;
      /* Bold (and the rest) pressed with nothing selected: the letters typed
         next take it, as in Word */
      if (pend && before && pend.at === before.at && got.text.length > before.len) {
        for (let k = before.at; k < before.at + got.text.length - before.len; k++) {
          got.styles[k] = Object.assign({}, got.styles[k], pend.st);
        }
        got.dirty = true;
      }
      if (got.dirty) {
        const caret = edGetSel(ta);
        edRender(ta, got.text, got.styles, ed.item.size);
        edSetSel(ta, caret[0], caret[1]);
      }
    });
    ed.onSel = function () {
      if (S.editing !== ed) return;
      const s = window.getSelection();
      if (!s.rangeCount || !ta.contains(s.anchorNode)) return;
      ed.sel = edGetSel(ta);
      if (ed.pending && ed.pending.at !== Math.min(ed.sel[0], ed.sel[1])) ed.pending = null;
      syncTextButtons();
    };
    document.addEventListener('selectionchange', ed.onSel);
    /* the selection as it is when the focus goes to the panel (a font,
       a size), before a selectionchange could tell of the last key */
    ta.addEventListener('blur', function () {
      const s = window.getSelection();
      if (S.editing === ed && s.rangeCount && ta.contains(s.anchorNode)) ed.sel = edGetSel(ta);
    });
    /* a triple-click takes the line it lands in, from one line break to the
       next (a paragraph of area text), as Illustrator's does; the browser
       would take the whole box, which has no paragraphs of its own */
    ta.addEventListener('click', function (e) {
      if (e.detail !== 3) return;
      let node = null, off = 0;
      if (document.caretPositionFromPoint) { const cp = document.caretPositionFromPoint(e.clientX, e.clientY); if (cp) { node = cp.offsetNode; off = cp.offset; } }
      else if (document.caretRangeFromPoint) { const cr = document.caretRangeFromPoint(e.clientX, e.clientY); if (cr) { node = cr.startContainer; off = cr.startOffset; } }
      if (!node || !ta.contains(node)) return;
      const at = edPos(ta, node, off), text = edRead(ta, ed.item).text;
      const a = text.lastIndexOf('\n', at - 1) + 1, nl = text.indexOf('\n', at);
      edSetSel(ta, a, nl < 0 ? text.length : nl);
      ed.sel = edGetSel(ta);
    });
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      /* Enter drops to the next line, like a normal text editor — it does not
         close the box. A click outside, another tool or Ctrl+Enter keeps it;
         Escape takes it back. */
      if ((e.key === 'Enter' || e.key === 'Return') && (e.metaKey || e.ctrlKey)) { e.preventDefault(); closeEditor(true); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeEditor(false); return; }
      /* Ctrl+B, I, U as in Word, on the selection */
      const k = (e.ctrlKey || e.metaKey) && !e.altKey ? e.key.toLowerCase() : '';
      const prop = { b: 'b', i: 'i', u: 'u' }[k];
      if (prop) { e.preventDefault(); toggleTextStyle(prop); }
    });
    ta.focus();
    const n = String(item.text).length;
    if (caretEnd) edSetSel(ta, n, n); else edSetSel(ta, 0, n);
    ed.sel = edGetSel(ta);
    syncTextButtons();
  }

  /* ---- the text box's own editor ----
     Word-style: font, size, bold, italic, underline, strikethrough and
     colour can go on the selected words only. The editor holds one span a stretch of one style,
     its whole style in data-r, and a <br> a line break; it is read back into
     the mark's text and its style runs (engine: StyleRun) when it closes. */
  const RUN_KEYS = ['f', 'size', 'c', 'b', 'i', 'u', 'k'];
  function baseStyle(item) {
    return { f: item.f, size: item.size, c: String(item.c).toUpperCase(), b: !!item.b, i: !!item.i, u: !!item.u, k: !!item.k };
  }
  /* the style of each character of a mark's text */
  function edStyles(item) {
    const text = String(item.text), base = baseStyle(item), out = [];
    let at = 0;
    (item.runs || []).forEach(function (r) {
      const st = { f: r.f || base.f, size: r.size > 0 ? r.size : base.size,
                   c: r.c ? String(r.c).toUpperCase() : base.c, b: r.b != null ? !!r.b : base.b,
                   i: r.i != null ? !!r.i : base.i, u: r.u != null ? !!r.u : base.u,
                   k: r.k != null ? !!r.k : base.k };
      for (let j = 0; j < r.n && at < text.length; j++) out[at++] = st;
    });
    while (at < text.length) out[at++] = base;
    return out;
  }
  /* A style set on the whole text mark (selected, not open) goes on every
     character: the runs lose their own value of it, and go when they have
     nothing of their own left. */
  function dropRuns(s, keys) {
    if (!s || !s.runs) return;
    const runs = [];
    s.runs.forEach(function (r) {
      const o = Object.assign({}, r);
      keys.forEach(function (k) { delete o[k]; });
      const last = runs[runs.length - 1];
      if (last && RUN_KEYS.every(function (k) { return last[k] === o[k]; })) last.n += o.n;
      else runs.push(o);
    });
    s.runs = runs.some(function (r) { return RUN_KEYS.some(function (k) { return k in r; }); }) ? runs : null;
  }
  function sameSt(p, q) {
    return RUN_KEYS.every(function (k) { return p[k] === q[k]; });
  }
  /* runs for the mark, only what differs from its own style; null if nothing */
  function edRuns(styles, item) {
    const base = baseStyle(item), runs = [];
    let any = false;
    styles.forEach(function (st) {
      const r = { n: 1 };
      RUN_KEYS.forEach(function (k) { if (st[k] !== base[k]) { r[k] = st[k]; any = true; } });
      const last = runs[runs.length - 1];
      if (last && RUN_KEYS.every(function (k) { return last[k] === r[k]; })) last.n++;
      else runs.push(r);
    });
    return any ? runs : null;
  }
  /* base: the box's own size; a stretch of another size is drawn that much
     bigger or smaller than the box's font (em), however the box is zoomed */
  function edRender(el, text, styles, base) {
    el.textContent = '';
    let span = null, cur = null;
    for (let k = 0; k < text.length; k++) {
      const ch = text[k];
      if (ch === '\n') { el.appendChild(document.createElement('br')); span = null; continue; }
      const st = styles[k];
      if (!span || !sameSt(cur, st)) {
        span = document.createElement('span');
        span.dataset.r = JSON.stringify(st);
        span.style.color = st.c;
        if (st.f) span.style.fontFamily = CSS_FONT[st.f];
        if (st.size > 0 && base > 0) span.style.fontSize = (st.size / base) + 'em';
        span.style.fontWeight = st.b ? '700' : '400';
        span.style.fontStyle = st.i ? 'italic' : 'normal';
        span.style.textDecoration = textDecoLine(st);
        el.appendChild(span);
        cur = st;
      }
      span.appendChild(document.createTextNode(ch));
    }
    /* a line break at the very end needs one more to show its empty line */
    if (text.endsWith('\n')) el.appendChild(document.createElement('br'));
    el.normalize();
  }
  /* the text and each character's style back out of the editor; dirty when
     the browser left something other than our spans and breaks (typing into
     an empty box, a deleted span), so it is drawn again */
  function edRead(el, item) {
    const base = baseStyle(item);
    let text = '', dirty = false;
    const styles = [];
    (function walk(p, st) {
      p.childNodes.forEach(function (c, k) {
        if (c.nodeType === 3) {
          const s = c.data.replace(/ /g, ' ');
          if (p === el || p.nodeName !== 'SPAN') dirty = true;
          for (let j = 0; j < s.length; j++) { text += s[j]; styles.push(st); }
        } else if (c.nodeName === 'BR') {
          if (p !== el) dirty = true;
          /* the extra break that shows an empty last line */
          if (!(p === el && k === p.childNodes.length - 1 && text.endsWith('\n'))) { text += '\n'; styles.push(st); }
        } else if (c.nodeType === 1) {
          let cs = st;
          if (c.nodeName === 'SPAN' && c.dataset.r && p === el) {
            try { cs = JSON.parse(c.dataset.r); } catch (e) { dirty = true; }
          } else {
            dirty = true;
            if ((c.nodeName === 'DIV' || c.nodeName === 'P') && text && !text.endsWith('\n')) { text += '\n'; styles.push(st); }
          }
          walk(c, cs);
        }
      });
    })(el, base);
    return { text: text, styles: styles, dirty: dirty };
  }
  /* the selection as character offsets, and back */
  function edPos(el, node, off) {
    let n = 0, done = false;
    (function walk(p) {
      for (let k = 0; k < p.childNodes.length && !done; k++) {
        if (p === node && k === off) { done = true; return; }
        const c = p.childNodes[k];
        if (c === node && c.nodeType === 3) { n += off; done = true; return; }
        if (c.nodeType === 3) n += c.data.length;
        else if (c.nodeName === 'BR') n += 1;
        else walk(c);
      }
      if (p === node) done = true;
    })(el);
    return n;
  }
  function edPoint(el, n) {
    let found = null;
    (function walk(p) {
      for (let k = 0; k < p.childNodes.length && !found; k++) {
        const c = p.childNodes[k];
        if (c.nodeType === 3) {
          if (n <= c.data.length) { found = [c, n]; return; }
          n -= c.data.length;
        } else if (c.nodeName === 'BR') {
          if (n === 0) { found = [p, k]; return; }
          n -= 1;
        } else walk(c);
      }
    })(el);
    return found || [el, el.childNodes.length];
  }
  function edGetSel(el) {
    const s = window.getSelection();
    if (!s.rangeCount || !el.contains(s.anchorNode)) return [0, 0];
    return [edPos(el, s.anchorNode, s.anchorOffset), edPos(el, s.focusNode, s.focusOffset)];
  }
  /* the selection now when it is in the box; the last one seen when a
     button or the colour palette has taken it away */
  function edLiveSel(ed) {
    const s = window.getSelection();
    if (s.rangeCount && ed.el.contains(s.anchorNode)) ed.sel = edGetSel(ed.el);
    return ed.sel;
  }
  function edSetSel(el, a, b) {
    const pa = edPoint(el, a), pb = edPoint(el, b);
    try { window.getSelection().setBaseAndExtent(pa[0], pa[1], pb[0], pb[1]); } catch (e) {}
  }

  /* B, I, U, S and colour while a box is open. With part of the text
     selected they go on that part only; with all of it, or an empty box, on
     the whole box (and the style the next box starts with); with just the
     caret in the text, on the letters typed next. */
  function editTarget() {
    const ed = S.editing;
    if (!ed || !ed.el) return null;
    const got = edRead(ed.el, ed.item);
    const sel = edLiveSel(ed);
    const a = Math.min(sel[0], sel[1]), b = Math.max(sel[0], sel[1]);
    const whole = !got.text.length || (a === 0 && b >= got.text.length);
    return { ed: ed, got: got, a: a, b: b, whole: whole, caret: !whole && a === b };
  }
  function restyle(tg, prop, val) {
    const ed = tg.ed;
    if (tg.whole) ed.item[prop] = val;
    const from = tg.whole ? 0 : tg.a, to = tg.whole ? tg.got.text.length : tg.b;
    for (let k = from; k < to; k++) {
      const st = Object.assign({}, tg.got.styles[k]);
      st[prop] = val;
      tg.got.styles[k] = st;
    }
    if (tg.whole && (prop === 'f' || prop === 'size')) edBoxFont(ed);
    edRender(ed.el, tg.got.text, tg.got.styles, ed.item.size);
    ed.el.focus();
    edSetSel(ed.el, ed.sel[0], ed.sel[1]);
  }
  /* the box's own font and size, on the box itself */
  function edBoxFont(ed) {
    const ta = ed.el;
    ta.style.fontFamily = CSS_FONT[ed.item.f];
    ta.style.fontSize = editPx(ed.item) + 'px';
    edSpacing(ta, ed.item);
    if (ed.item.aw && ed.item.ah) ta.style.minHeight = (textRect(ed.item).h * S.scale) + 'px';
  }
  /* whether the text can be saved: the built-in fonts draw Latin only, so
     a character in one of them must be one they have */
  function edFontsDraw(text, styles) {
    for (let k = 0; k < text.length; k++) {
      const f = styles[k] && styles[k].f;
      if (GF && GF.is(f)) continue;
      if (!WINANSI_OK.test(text[k])) return false;
    }
    return true;
  }
  /* Font, size or colour from the panel while a box is open: on the
     selected words only, the whole box when all of it is selected, and with
     just the caret in the text the letters typed next. True when it went to
     the box. */
  function styleText(prop, val) {
    const tg = editTarget();
    if (!tg) return false;
    if (tg.caret) {
      const ed = tg.ed;
      const st = Object.assign({}, (ed.pending && ed.pending.st) || {});
      st[prop] = val;
      ed.pending = { at: tg.a, st: st };
      ed.el.focus();
      edSetSel(ed.el, tg.a, tg.a);
      syncTextButtons();
      return true;
    }
    restyle(tg, prop, val);
    syncTextButtons();
    return true;
  }
  const STYLE_STATE = { b: 'bold', i: 'ital', u: 'underline', k: 'strike' };
  const STYLE_BTN = { b: 'txBold', i: 'txItal', u: 'txUnd', k: 'txStrike' };
  function toggleTextStyle(prop) {
    const tg = editTarget();
    if (!tg || tg.whole) {
      S[STYLE_STATE[prop]] = !S[STYLE_STATE[prop]];
      $(STYLE_BTN[prop]).classList.toggle('on', S[STYLE_STATE[prop]]);
      if (tg) restyle(tg, prop, S[STYLE_STATE[prop]]);
      return;
    }
    if (tg.caret) {
      /* for the letters typed next */
      const ed = tg.ed;
      const here = (ed.pending && ed.pending.st) || {};
      const now = prop in here ? here[prop] : !!(tg.got.styles[tg.a - 1] || baseStyle(ed.item))[prop];
      here[prop] = !now;
      ed.pending = { at: tg.a, st: here };
      $(STYLE_BTN[prop]).classList.toggle('on', !now);
      ed.el.focus();
      edSetSel(ed.el, tg.a, tg.a);
      return;
    }
    const all = tg.got.styles.slice(tg.a, tg.b).every(function (st) { return st[prop]; });
    restyle(tg, prop, !all);
    syncTextButtons();
  }
  function colorText(c) {
    const tg = editTarget();
    if (!tg) return;
    c = String(c).toUpperCase();
    if (tg.whole) tg.ed.el.style.color = c;
    styleText('c', c);
  }
  /* The text's properties in the panel show the selected text's, as Word
     and Illustrator do: B, I, U, S, the font, the size and the colour of
     the words selected (or of the letter before the caret, or what the
     letters typed next will take). Where the selection mixes two, the field
     is left blank. With no box open they show the tool's own. */
  function selLook(tg) {
    if (!tg) return null;
    const ed = tg.ed;
    const sts = !tg.got.text.length ? [baseStyle(ed.item)]
      : tg.a === tg.b ? [tg.got.styles[Math.max(0, tg.a - 1)] || baseStyle(ed.item)]
      : tg.got.styles.slice(tg.a, tg.b);
    const pend = tg.a === tg.b && ed.pending ? ed.pending.st : null;
    const look = {};
    RUN_KEYS.forEach(function (k) {
      if (pend && k in pend) { look[k] = pend[k]; return; }
      const v0 = sts[0] && sts[0][k];
      if (k === 'b' || k === 'i' || k === 'u' || k === 'k') look[k] = sts.every(function (st) { return st && st[k]; });
      else look[k] = sts.every(function (st) { return st && st[k] === v0; }) ? v0 : null;
    });
    return look;
  }
  function syncTextButtons() {
    const tg = editTarget();
    const look = selLook(tg);
    Object.keys(STYLE_BTN).forEach(function (prop) {
      const on = look ? look[prop] : S[STYLE_STATE[prop]];
      $(STYLE_BTN[prop]).classList.toggle('on', !!on);
    });
    const f = look ? look.f : S.font, sz = look ? look.size : S.size, c = look ? look.c : S.color;
    const fs = $('txFont');
    if (fs && document.activeElement !== fs) {
      if (f) fs.value = f;
      if (!f || fs.value !== f) fs.selectedIndex = -1;
    }
    const si = $('txSize');
    if (si && document.activeElement !== si) si.value = sz ? String(Math.round(sz * 10) / 10) : '';
    const chip = $('swMoreChip');
    if (chip) {
      chip.style.background = c || 'transparent';
      chip.classList.toggle('mixed', !c);
    }
    Array.prototype.forEach.call(document.querySelectorAll('#swatches .sw'), function (x) {
      x.classList.toggle('on', !!c && x.dataset.c.toUpperCase() === String(c).toUpperCase());
    });
    if (look) {
      const al = tg.ed.item.align || 'left';
      ['L', 'C', 'R'].forEach(function (k) {
        if ($('txAlign' + k)) $('txAlign' + k).classList.toggle('on', al === ({ L: 'left', C: 'center', R: 'right' })[k]);
      });
    } else ['L', 'C', 'R'].forEach(function (k) {
      if ($('txAlign' + k)) $('txAlign' + k).classList.toggle('on', S.align === ({ L: 'left', C: 'center', R: 'right' })[k]);
    });
    if (EXT.syncTypePanel) EXT.syncTypePanel();
    if (editingSel() && !$('markPop').hidden) syncMarkPop();
  }
  /* what the words selected in the open box have (selLook), or null */
  function textLook() { return S.editing ? selLook(editTarget()) : null; }
  /* the open box is the text mark selected: the Properties panel's
     Character, colour and the rest speak for the words selected in it */
  function editingSel() {
    const ed = S.editing;
    return !!(ed && ed.el && ed.idx >= 0 && S.sel && S.sel.it === ed.it && selList().indexOf(ed.idx) >= 0);
  }
  /* A change from the Properties panel while the box is open: fn is the
     panel's own edit, run on the box's style as the selection shows it.
     Font, size, colour, bold, italic, underline and strike it sets go on
     the words selected (styleText); the rest (leading, tracking,
     alignment, background…) on the box. The mark is written when the box
     closes, as one undo step with the typing. */
  function editOpenText(fn) {
    const ed = S.editing;
    if (!ed || !ed.el) return false;
    const look = textLook() || {};
    const view = Object.assign({}, ed.item);
    RUN_KEYS.forEach(function (k) { if (look[k] != null) view[k] = look[k]; });
    const set = {};
    const px = new Proxy(view, {
      set: function (o, k, v) { o[k] = v; set[k] = true; return true; },
      deleteProperty: function (o, k) { delete o[k]; set[k] = true; return true; }
    });
    fn(px);
    let box = false;
    Object.keys(set).forEach(function (k) {
      if (k === 'runs' || k === 'text') return;
      if (RUN_KEYS.indexOf(k) >= 0) {
        let v = view[k];
        if (k === 'b' || k === 'i' || k === 'u' || k === 'k') v = !!v;
        if (v == null || look[k] === v) return;
        if (k === 'c') colorText(v); else styleText(k, v);
        if (k === 'f' || k === 'size') {
          const tg = editTarget();
          if (tg && tg.whole) S[k === 'f' ? 'font' : 'size'] = v;
        }
        return;
      }
      if (k in view) ed.item[k] = view[k]; else delete ed.item[k];
      box = true;
    });
    if (box) {
      edBoxFont(ed);
      const ta = ed.el;
      ta.style.background = ed.item.bg ? cssRgba(ed.item.bg, ed.item.bgOp == null ? 1 : ed.item.bgOp)
        : ed.item.patch ? ed.item.patch.c : 'transparent';
    }
    syncTextButtons();
    return true;
  }

  /* ---------------- crop ---------------- */
  async function applyCrop(it, rect, all) {
    snapshot();
    if (all) {
      await ensureAllPages();
      /* same crop insets on every page, measured from each page's own box */
      const ref = it.page.view;
      const dl = rect.x - ref[0], db = rect.y - ref[1];
      const dr = (ref[2] - (rect.x + rect.w)), dt = (ref[3] - (rect.y + rect.h));
      S.items.forEach(function (x) {
        if (!x.page) return;
        const v = x.page.view;
        const nx = v[0] + dl, ny = v[1] + db;
        const nw = (v[2] - dr) - nx, nh = (v[3] - dt) - ny;
        if (nw > 20 && nh > 20) { x.crop = { x: nx, y: ny, w: nw, h: nh }; x.thumbDone = false; }
      });
      toast('Cropped every page');
    } else {
      it.crop = rect;
      it.thumbDone = false;
      toast('Page cropped');
    }
    S.items.forEach(function (x) { x.box.classList.toggle('cropped', !!x.crop); });
    relayout().then(function () { drawVisibleThumbs(); updateMeta(); });
  }

  /* ---------------- the artboard: its size and its name ----------------
     As Illustrator's Artboard Options: the page made w × h points as it is
     shown (turned or not), from a reference point that stays put (ref:
     [0, 0] the top left, [0.5, 0.5] the centre, [1, 1] the bottom right).
     It is the page's crop box, so it can be smaller than the page (the
     rest cut off, as Crop does) or bigger (blank room added round it);
     the saved PDF's page is that size (save.ts sets its media box). */
  function boardView(it) {
    const v1 = it.page.getViewport({ scale: 1, rotation: it.page.rotate + it.rot });
    return { v1: v1, c: cropRectIn(v1, it.crop) || { left: 0, top: 0, width: v1.width, height: v1.height } };
  }
  async function resizeBoard(it, w, h, ref, all) {
    if (!it || !it.page || !(w >= 1) || !(h >= 1)) return false;
    w = Math.min(w, 14400); h = Math.min(h, 14400);
    ref = ref || [0.5, 0.5];
    if (all) await ensureAllPages();
    snapshot();
    (all ? S.items : [it]).forEach(function (x) {
      if (!x.page) return;
      const b = boardView(x), c = b.c;
      const left = c.left + (c.width - w) * ref[0], top = c.top + (c.height - h) * ref[1];
      const p = b.v1.convertToPdfPoint(left, top), q = b.v1.convertToPdfPoint(left + w, top + h);
      const r2 = function (v) { return Math.round(v * 100) / 100; };
      const r = { x: r2(Math.min(p[0], q[0])), y: r2(Math.min(p[1], q[1])), w: r2(Math.abs(q[0] - p[0])), h: r2(Math.abs(q[1] - p[1])) };
      /* back to the page's own box: no crop at all */
      const v = x.page.view;
      const same = Math.abs(r.x - v[0]) < 0.01 && Math.abs(r.y - v[1]) < 0.01 &&
        Math.abs(r.w - (v[2] - v[0])) < 0.01 && Math.abs(r.h - (v[3] - v[1])) < 0.01;
      x.crop = same ? null : r;
      x.thumbDone = false;
      if (x.box) x.box.classList.toggle('cropped', !!x.crop);
    });
    await relayout();
    drawVisibleThumbs(); updateMeta();
    EXT.emit('meta');
    return true;
  }
  function renameBoard(it, name) {
    if (!it) return;
    const v = String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 120) || null;
    if ((it.name || null) === v) return;
    snapshot();
    it.name = v;
    syncAll();
    EXT.emit('meta');
  }

  function resetCrop(allPages) {
    snapshot();
    const list = allPages ? S.items : [S.items[S.current - 1]];
    list.forEach(function (x) { if (x) { x.crop = null; x.thumbDone = false; x.box.classList.remove('cropped'); } });
    relayout().then(function () { drawVisibleThumbs(); updateMeta(); });
    toast(allPages ? 'Crop reset on all pages' : 'Crop reset');
  }

  /* ---------------- page editing ---------------- */
  function removeItem(i) {
    if (S.items.length <= 1) { toast('A PDF needs at least one page'); return; }
    snapshot();
    const it = S.items[i];
    if (it.task) { try { it.task.cancel(); } catch (e) {} }
    if (S.sel && S.sel.it === it) S.sel = null;
    S.items.splice(i, 1);
    if (S.query) invalidateSearch();
    syncAll().then(function () {
      setCurrent(Math.min(i + 1, S.items.length));
      toast('Page removed');
    });
  }

  function moveItem(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= S.items.length) return;
    snapshot();
    const it = S.items[i];
    S.items.splice(i, 1); S.items.splice(j, 0, it);
    syncAll().then(function () { goTo(j + 1); });
  }

  function rotateItem(i, deg) {
    const it = S.items[i]; if (!it) return;
    snapshot();
    it.rot = ((it.rot + deg) % 360 + 360) % 360;
    it.thumbDone = false; it.rendered = false; it.tl.innerHTML = '';
    relayout().then(function () { drawThumb(it); updateMeta(); });
  }

  function rotateAll(deg) {
    snapshot();
    S.items.forEach(function (it) {
      it.rot = ((it.rot + deg) % 360 + 360) % 360;
      it.thumbDone = false; it.rendered = false; it.tl.innerHTML = '';
    });
    relayout().then(function () { drawVisibleThumbs(); updateMeta(); });
    toast('All pages rotated');
  }

  /* Merge one or many PDFs in. `at` is the slot they land in — S.current inserts
     after the page on screen, S.items.length joins them on at the end. The whole
     batch is a single undo step. */
  let merging = false;
  /* opts.choose: the pages of a PDF of more than one page are picked first
     (js/pagepick.js: Insert PDF); cancelled, nothing is added */
  async function insertPdfs(list, at, opts) {
    if (merging) { toast('Still adding the last batch — one moment'); return; }
    const files = Array.prototype.slice.call(list || []);
    const pdfs = files.filter(isPdf);
    const skipped = files.length - pdfs.length;
    if (!pdfs.length) {
      toast(files.length > 1 ? 'None of those are PDFs' : 'That is not a PDF');
      return;
    }

    merging = true;
    if (pdfs.length > 1) toast('Reading <b>' + pdfs.length + '</b> PDFs…');
    const loaded = [], failed = [];
    try {
      for (const f of pdfs) {
        try {
          const bytes = await readBytes(f);
          const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
          loaded.push({ name: f.name, bytes: bytes, doc: doc });
        } catch (e) { failed.push(f.name); }
      }
    } finally { merging = false; }

    if (!loaded.length) {
      toast(failed.length > 1 ? 'None of those PDFs could be opened' : 'That PDF could not be opened');
      return;
    }

    let picks = null;
    if (opts && opts.choose && EXT.pickPdfPages && loaded.some(function (L) { return L.doc.numPages > 1; })) {
      picks = await EXT.pickPdfPages(loaded.map(function (L) { return { name: L.name, doc: L.doc }; }));
      if (!picks) {
        loaded.forEach(function (L) { try { L.doc.destroy(); } catch (e) { /* gone */ } });
        return;
      }
    }

    if (at == null) at = S.current;
    at = Math.max(0, Math.min(S.items.length, at));

    snapshot();
    const added = [];
    loaded.forEach(function (L, k) {
      const nums = picks ? picks[k] : null;
      if (nums && !nums.length) return;
      const src = { id: ++srcId, name: L.name, bytes: L.bytes, doc: L.doc };
      S.sources.push(src);
      if (nums) nums.forEach(function (i) { added.push(newItem(src, i, 0, true)); });
      else for (let i = 1; i <= L.doc.numPages; i++) added.push(newItem(src, i, 0, true));
    });
    if (!added.length) { toast('No pages picked'); return; }
    S.items.splice.apply(S.items, [at, 0].concat(added));
    invalidateSearch();
    await syncAll();
    goTo(at + 1);

    const bits = [added.length + (added.length === 1 ? ' page' : ' pages') + ' added'];
    if (loaded.length > 1) bits.push('from <b>' + loaded.length + '</b> files');
    if (failed.length) bits.push(failed.length + ' could not be opened');
    else if (skipped) bits.push(skipped + ' skipped');
    toast(bits.join(' · '));
  }

  /* A page drawn from a new copy of itself: page 1 of src, which Edit Object
     made with a shape cut out of its content (js/editobj.js). Undo goes back
     to the copy before (snapshot keeps it.src). */
  function swapSource(it, src) {
    if (it.task) { try { it.task.cancel(); } catch (e) {} }
    it.src = src; it.num = 1; it.page = null;
    it.rendered = false; it.thumbDone = false;
    if (it.tl) it.tl.innerHTML = '';
    if (S.query) invalidateSearch();
    return relayout().then(function () { drawThumb(it); updateMeta(); });
  }

  /* Register a PDF the modules produced (merge, insert, blank, stamp sheet)
     so its pages can join S.items like any opened file. */
  /* synthetic: made here rather than read from a file (its bytes go in a saved
     project); blank: an inserted blank page, which says so on the page */
  async function addSource(name, bytes, synthetic, blank) {
    const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
    const src = { id: ++srcId, name: name, bytes: bytes, doc: doc };
    if (synthetic) src.synthetic = true;
    if (blank) src.blank = true;
    S.sources.push(src);
    return src;
  }

  async function insertBlank() {
    const ref = S.items[S.current - 1];
    await ensurePage(ref);
    const v = ref.page.view;
    const d = await PDFLib.PDFDocument.create();
    d.addPage([v[2] - v[0], v[3] - v[1]]);
    const bytes = await d.save();
    const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
    snapshot();
    const src = { id: ++srcId, name: 'Blank page', bytes: bytes, doc: doc, synthetic: true, blank: true };
    S.sources.push(src);
    S.items.splice(S.current, 0, newItem(src, 1, 0, true));
    await syncAll();
    goTo(S.current + 1);
    toast('Blank page added');
  }

  /* ---------------- saving ---------------- */
  /* Source documents are kept in an optional cache so that splitting a file page by
     page does not re-parse the same original once for every page it produces. */
  async function loadSrc(s, cache) { return E.loadSrc(s, cache); }

  /* rebuilds the given items into a fresh PDF, carrying rotation, crop, marks and
     text. The work is in the engine; core supplies what only it knows: the
     modules' painters and hooks, and how photo pins are drawn. */
  /* Characters the standard PDF fonts cannot draw (✓ →, Greek, Cyrillic…) are
     saved in DejaVu Sans, and emoji in Noto Emoji, each embedded as a subset.
     They and fontkit, which pdf-lib needs to embed them, load the first time a
     save needs them. The service worker installs fontkit and DejaVu Sans with
     the app (1.5 MB); Noto Emoji (1.9 MB) is cached the first time it is used. */
  let unicodeFont = null;
  function loadUnicodeFont() {
    if (!unicodeFont) {
      const kit = window.fontkit ? Promise.resolve(window.fontkit) : new Promise(function (ok, fail) {
        const sc = document.createElement('script');
        sc.src = 'js/vendor/fontkit.umd.min.js';
        sc.onload = function () { window.fontkit ? ok(window.fontkit) : fail(new Error('fontkit missing')); };
        sc.onerror = function () { sc.remove(); fail(new Error('fontkit did not load')); };
        document.head.appendChild(sc);
      });
      const font = fetch('assets/fonts/DejaVuSans.ttf').then(function (r) {
        if (!r.ok) throw new Error('font: HTTP ' + r.status);
        return r.arrayBuffer();
      });
      unicodeFont = Promise.all([kit, font]).then(function (got) {
        return { fontkit: got[0], bytes: new Uint8Array(got[1]) };
      });
      /* a failed load (offline before it was ever cached) is tried again next save */
      unicodeFont.catch(function () { unicodeFont = null; });
    }
    return unicodeFont;
  }

  /* the font for a script DejaVu Sans lacks (E.scriptOf: 'Mlym', 'Hani'…),
     fetched the first time a save has text in it */
  const scriptFonts = {};
  function loadScriptFont(sc) {
    const path = GF && GF.scriptFile(sc, 0);
    if (!path) return Promise.resolve(null);
    if (!scriptFonts[path]) {
      scriptFonts[path] = fetch(path).then(function (r) {
        if (!r.ok) throw new Error(sc + ' font: HTTP ' + r.status);
        return r.arrayBuffer();
      }).then(function (buf) { return new Uint8Array(buf); });
      scriptFonts[path].catch(function () { delete scriptFonts[path]; });
    }
    return scriptFonts[path];
  }

  let emojiFont = null;
  function loadEmojiFont() {
    if (!emojiFont) {
      emojiFont = fetch('assets/fonts/NotoEmoji.ttf').then(function (r) {
        if (!r.ok) throw new Error('emoji font: HTTP ' + r.status);
        return r.arrayBuffer();
      }).then(function (buf) { return new Uint8Array(buf); });
      emojiFont.catch(function () { emojiFont = null; });
    }
    return emojiFont;
  }

  /* What a save needs from the page, as plain data: the save worker builds
     the same hooks from it as the page does (E.saveHooks). */
  function saveState() {
    const g = EXT.saveState;
    const get = function (k) { try { return g[k] ? g[k]() : null; } catch (e) { return null; } };
    return {
      scale: get('scale'), values: get('values'), meta: get('meta'),
      totalPages: S.items.length, fileName: S.baseName, today: new Date().toLocaleDateString(),
      locs: S.locs, docName: S.baseName
    };
  }

  /* Builds the PDF: in the save worker when it can, so a large file does not
     freeze the page; otherwise here, the same way. want 'blob' gives a Blob
     (for a download: the worker's comes back without another copy), else
     the bytes. */
  async function buildPdf(items, cache, opts, want) {
    /* a file read as needed (RANGED) is read whole for this, and let go after */
    return withBytes(items.map(function (it) { return it.src; }), function () {
      return buildPdfNow(items, cache, opts, want);
    });
  }
  async function buildPdfNow(items, cache, opts, want) {
    thumbsPause();
    try {
      await Promise.all(EXT.beforeSave.map(function (fn) { return fn(); }));
      const state = saveState();
      if (await SW.usable()) {
        try {
          const r = await SW.build(items, cache, opts || {}, state, want === 'blob');
          EXT.savedBy = 'worker'; EXT.appended = !!r.appended;
          /* in the Windows app a big file's copy in the save worker is let go
             once saved; the next save reads it again (from the file, cheaply) */
          if (window.ADDDOTS_HOST && !cache) {
            const used = {};
            items.forEach(function (it) { if (it.src) used[it.src.id] = it.src; });
            const srcs = Object.keys(used).map(function (k) { return used[k]; });
            if (srcs.reduce(function (n, x) { return n + (x.bytes ? x.bytes.length : 0); }, 0) > 32 * 1048576) {
              srcs.forEach(function (x) { SW.forget(x.id); });
            }
          }
          return r.out;
        } catch (e) { if (!e || e.name !== 'SaveWorkerUnavailable') throw e; }
      }
      EXT.savedBy = 'page';
      const hooks = function () {
        return E.saveHooks(state, {
          measure: textWidth,
          unicode: { load: loadUnicodeFont, loadEmoji: loadEmojiFont, loadScript: loadScriptFont },
          fonts: { load: loadFileFont },
          breathe: breathe
        });
      };
      /* onto the original, when the pages allow it (E.appendPdf) */
      const got = opts && opts.append ? await E.appendPdf(items, opts, hooks()) : null;
      EXT.appended = !!got;
      const parts = got ? [got.src.bytes, got.update] : [await E.buildPdf(items, cache, opts, hooks())];
      if (want === 'blob') return new Blob(parts, { type: 'application/pdf' });
      if (parts.length === 1) return parts[0];
      const all = new Uint8Array(parts[0].length + parts[1].length);
      all.set(parts[0], 0); all.set(parts[1], parts[0].length);
      return all;
    } finally { thumbsResume(); }
  }

  /* ---- the save worker (js/save-worker.js) ----
     Each source file is sent once and kept there until the document closes.
     A build it cannot take (the worker failed to start or died, or a mark
     that cannot be posted) is done on the page instead. */
  const SW = (function () {
    let worker = null, starting = null, rid = 0;
    const waiting = new Map(), sent = new Map(), cacheIds = new WeakMap();
    let cacheSeq = 0;
    function unavailable(why) {
      const e = new Error('save worker unavailable' + (why ? ': ' + why : ''));
      e.name = 'SaveWorkerUnavailable';
      return e;
    }
    function stop(why) {
      if (why && window.ADDPDF_HEALTH) window.ADDPDF_HEALTH.log('save worker', why);
      if (worker) { try { worker.terminate(); } catch (e) {} }
      worker = null; sent.clear();
      waiting.forEach(function (w) { w.rej(unavailable(why)); });
      waiting.clear();
    }
    /* a source, sent to the worker once (again if its bytes changed) */
    function send(src) {
      if (sent.get(src.id) === srcKey(src)) return;
      /* the file as opened is read by the worker itself: posting the
         bytes copies them here first, a quarter-second for 84 MB */
      const file = src.file && src.fileOf === src.bytes ? src.file : null;
      worker.postMessage({ op: 'source', id: src.id, file: file, bytes: file ? null : src.bytes, name: src.name || '' });
      sent.set(src.id, srcKey(src));
    }
    function start() {
      if (starting) return starting;
      starting = new Promise(function (res) {
        if (typeof Worker === 'undefined' || /[?&]saveworker=0\b/.test(location.search)) { res(false); return; }
        try { worker = new Worker('js/save-worker.js'); } catch (e) { res(false); return; }
        const timer = setTimeout(function () { stop('no answer'); res(false); }, 10000);
        worker.onmessage = function (e) {
          const m = e.data;
          if (m.op === 'hello') { clearTimeout(timer); if (!m.ok) stop(m.why); res(!!m.ok); return; }
          const w = waiting.get(m.rid);
          if (!w) return;
          waiting.delete(m.rid);
          if (m.error) {
            const err = new Error(m.error.message);
            err.name = m.error.name;
            w.rej(err);
          } else w.res(m);
        };
        worker.onerror = function (e) { e.preventDefault(); clearTimeout(timer); stop('failed: ' + (e.message || 'error')); res(false); };
        worker.postMessage({ op: 'hello' });
      });
      return starting;
    }
    return {
      usable: function () { return start().then(function (ok) { return ok && !!worker; }); },
      build: function (items, cache, opts, state, blob) {
        const self = this;
        return this.post(items, cache, opts, state, blob).catch(function (e) {
          if (!e || e.name !== 'SaveSourceUnreadable') throw e;
          /* a file changed on disk since it was opened: send its bytes */
          items.forEach(function (it) { it.src.fileOf = null; sent.delete(it.src.id); });
          return self.post(items, cache, opts, state, blob);
        });
      },
      post: function (items, cache, opts, state, blob) {
        if (!worker) return Promise.reject(unavailable());
        let cacheId = null;
        if (cache) {
          if (!cacheIds.has(cache)) cacheIds.set(cache, ++cacheSeq);
          cacheId = cacheIds.get(cache);
        }
        const plain = items.map(function (it) {
          return { src: it.src.id, num: it.num, rot: it.rot, crop: it.crop || null, shapes: it.shapes, fields: it.fields || null };
        });
        return new Promise(function (res, rej) {
          const id = ++rid;
          try {
            items.forEach(function (it) { send(it.src); });
            worker.postMessage({ op: 'build', rid: id, items: plain, state: state, opts: opts, cacheId: cacheId, blob: !!blob });
          } catch (e) {
            /* something in the marks cannot be posted: the page builds it */
            rej(unavailable(e && e.message));
            return;
          }
          waiting.set(id, { res: res, rej: rej });
        });
      },
      /* Edit Object's work on a page (save-worker.js 'eo'): fn 'shapes' or
         'lines' read it, 'cutShapes' or 'cutText' cut from it */
      edit: function (src, fn, index, extra) {
        return start().then(function (ok) {
          if (!ok || !worker) throw unavailable();
          const go = function () {
            return new Promise(function (res, rej) {
              const id = ++rid;
              try {
                send(src);
                worker.postMessage(Object.assign({ op: 'eo', rid: id, src: src.id, fn: fn, index: index }, extra || {}));
              } catch (e) { rej(unavailable(e && e.message)); return; }
              waiting.set(id, { res: res, rej: rej });
            });
          };
          /* a file read as needed is read whole only to be sent */
          return (sent.get(src.id) === srcKey(src) ? go() : withBytes([src], go)).then(function (m) { return m.out; });
        });
      },
      forget: function (id) {
        if (!worker || !sent.has(id)) return;
        sent.delete(id);
        worker.postMessage({ op: 'forget', id: id });
      }
    };
  })();

  /* What went wrong in building a PDF, for the reader: an encrypted source
     (the engine refuses it, since its pages would come out blank) or
     anything else, with the error's own words. Plain text; esc() it for
     HTML. */
  function saveError(err, what) {
    const doing = what || 'This PDF could not be built';
    if (window.ADDPDF_HEALTH) {
      window.ADDPDF_HEALTH.log('save', (err && err.name ? err.name + ': ' : '') + (err && err.message || err), err && err.stack);
    }
    if (err && err.name === 'EncryptedSourceError') {
      return doing + ': the original is password-protected (encrypted), and its pages would come ' +
        'out blank. Save an unprotected copy of it in the app that made it, then open that.';
    }
    const why = err && err.message ? String(err.message).slice(0, 160) : 'an unexpected error';
    return doing + ' (' + why + '). Nothing is lost: the document is still open. Try again; if it ' +
      'keeps failing, the original file may be damaged.';
  }

  /* Marks are painted into the page, fixed in every reader, unless the Save
     dialog's box is turned off: then the markups that can be go as PDF
     comments, which a reader can move and edit. */
  function keepComments() { return !$('saveFlat').checked; }

  /* ---------------- Save: a standard PDF or an editable one ----------------
     Two kinds of PDF, as a design program saves:
     - standard: the pages with what is on each artboard painted in, for
       anyone to open; the pasteboard is left out (engine artboard.ts);
     - editable: the same pages, which any reader shows, carrying the whole
       document inside (engine project.ts): every object with all its
       properties, layers, groups, the pasteboard and the workspace. It opens
       here again ready to edit.
     Save asks which only when it has to: a document with something drawn
     on it, not saved yet in either kind. A plain PDF only read, or turned,
     saves as a PDF; an editable PDF saves as itself; once a kind (and
     place) is chosen, Save goes straight there. Save as… always asks. */
  function hasDrawing() { return S.items.some(function (it) { return it.shapes.length > 0; }); }
  /* the project as it travels inside an editable PDF */
  function projectData() {
    const d = buildProject(false);
    d.version = 3;
    d.layers = S.layers ? S.layers.map(function (l) { return Object.assign({}, l); }) : null;
    d.items.forEach(function (x, i) { const f = S.items[i] && S.items[i].fields; if (f) x.fields = f; });
    d.workspace = {
      board: !!S.board, zoom: S.scale, fit: S.fit, current: S.current,
      scale: EXT.saveState && EXT.saveState.scale ? EXT.saveState.scale() : null
    };
    return d;
  }
  /* how many marks a standard PDF would leave out, or cut, being off their page */
  function offBoard() {
    let out = 0, edge = 0;
    S.items.forEach(function (it) {
      if (!it.page) return;
      const v = it.page.view, c = it.crop;
      const b = c ? { x1: c.x, y1: c.y, x2: c.x + c.w, y2: c.y + c.h } : { x1: v[0], y1: v[1], x2: v[2], y2: v[3] };
      it.shapes.forEach(function (sh) {
        if (sh.hide) return;
        const p = E.markPlace(sh, b);
        if (p === 'out') out++; else if (p === 'edge') edge++;
      });
    });
    return { out: out, edge: edge };
  }
  function buildKind(kind, std) {
    if (kind === 'project') {
      return buildPdf(S.items, null, { photos: false, annots: false, project: { json: JSON.stringify(projectData()) } }, 'blob');
    }
    /* onto the original where it can be: a few kilobytes appended, and what
       a rebuild drops (bookmarks, links) kept */
    return buildPdf(S.items, null, Object.assign({ photos: livePins().length > 0, append: true, annots: keepComments() }, std || {}), 'blob');
  }
  function pdfName(n) {
    n = String(n || '').trim() || S.baseName + '-edited.pdf';
    return /\.pdf$/i.test(n) ? n : n + '.pdf';
  }

  /* Saves the document as `kind` ('pdf' or 'project'). o.ask: asks where
     (o.download: saved under the name typed, as Save as… always has); else
     into the place this kind was last saved to, without a
     dialog, where the platform allows; o.path: a file on disk to write (the
     one a plain PDF was opened from); o.name, o.std: the name, and the
     standard PDF's own choices. */
  let saving = false;
  async function saveDoc(kind, o) {
    o = o || {};
    if (!S.items.length || saving) return false;
    /* Save as…'s popover stays up until the file is saved: a Save dialog
       cancelled leaves it there to try again */
    if (!o.ask) closePops();
    const name = pdfName(o.name || (S.target && S.target.kind === kind ? S.target.name : $('saveName').value));
    const reuse = !o.ask && S.target && S.target.kind === kind ? S.target : null;
    let handle = reuse && reuse.handle ? reuse.handle : null;
    let path = reuse && reuse.path && EXT.saveFile ? reuse.path : (!o.ask && o.path && EXT.saveFile ? o.path : null);
    /* where the browser can (Chrome, Edge), its own Save dialog: first, while
       the click still counts. The Windows and phone apps have their own
       (EXT.saveFile); other browsers save it as a download. */
    if (!handle && !path && !EXT.saveFile && window.showSaveFilePicker && !o.download) {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: kind === 'project' ? 'Editable PDF' : 'PDF document', accept: { 'application/pdf': ['.pdf'] } }]
        });
      } catch (e) {
        if (e && e.name === 'AbortError') return false;     /* the dialog was cancelled */
        handle = null;                                       /* not allowed here: a download instead */
      }
    }
    saving = true;
    const btn = $('btnSave'), was = btn.textContent;
    btn.disabled = true; btn.textContent = 'Saving…';
    $('saveGo').disabled = true;
    try {
      if (kind === 'project') toast('Building the editable PDF…');
      const blob = await buildKind(kind, o.std);
      let saved = name;
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
        saved = handle.name;
      } else {
        const done = await download(blob, name, 'application/pdf', path ? { path: path } : null);
        if (done === false) return false;                    /* the app's dialog, cancelled */
        if (typeof done === 'string') saved = done;
        if (EXT.lastSavedPath) path = EXT.lastSavedPath() || path;
      }
      closePops();
      /* Save goes there again, in this kind, without asking. A plain save of
         a document with nothing drawn on it decides nothing for later: once
         something is drawn, Save asks which kind (o.plain). */
      S.target = { kind: kind, name: saved, handle: handle, path: handle ? null : path, plain: !!o.plain };
      if (kind === 'project') S.fileKind = 'project';
      $('saveName').value = saved;
      toast('Saved <b>' + esc(saved) + '</b>' + (kind === 'project' ? ' · editable PDF' : ''));
      S.baseCount = S.items.length;
      clearRecovery();
      EXT.emit('saved', { kind: kind, name: saved });
      return true;
    } catch (e) {
      /* said in Save as…'s popover when it is up, else as a notice */
      if (!$('savePop').hidden) $('saveNote').innerHTML = '<span style="color:var(--danger)">' + esc(saveError(e)) + '</span>';
      else toast(esc(saveError(e)), true);
      return false;
    } finally {
      saving = false;
      btn.disabled = false; btn.textContent = was;
      $('saveGo').disabled = false;
    }
  }

  /* Save (Ctrl+S): asks only when there is a choice to make */
  /* Save (Ctrl+S): always the Save dialog, with the kind and the name it
     would save as already chosen. Its Save then goes back onto the same
     file, with no second dialog, while the kind and name are unchanged. */
  function quickSave() {
    if (!S.items.length || saving) return;
    const shown = ['btnQSave', 'btnSave', 'btnSaveAs'].map($).filter(function (b) { return b && b.getClientRects().length; })[0];
    openSaveDialog(shown, true);
  }
  /* the file a plain PDF was opened from, where the app knows it (the
     Windows app), to save back onto */
  function ownFile() {
    return S.fileKind === 'pdf' && S.sources.length === 1 && S.sources[0].path && !S.sources[0].synthetic ? S.sources[0] : null;
  }
  /* Save as…, and Save's question: the name and the kind */
  let saveAsking = false;        /* the dialog is Save's question, not Save as… */
  function openSaveDialog(anchor, fromSave) {
    if (!S.items.length) return;
    saveAsking = !!fromSave;
    const kind = S.target && !(S.target.plain && hasDrawing()) ? S.target.kind : (S.fileKind === 'project' ? 'project' : 'pdf');
    const own = fromSave && !hasDrawing() ? ownFile() : null;
    if (S.target) $('saveName').value = S.target.name;
    else if (own) $('saveName').value = own.name;
    else if (S.fileKind !== 'project') $('saveName').value = S.baseName + '-edited.pdf';
    Array.prototype.forEach.call(document.querySelectorAll('input[name="saveFmt"]'), function (r) { r.checked = r.value === kind; });
    openPop('savePop', anchor || $('btnSaveAs'));
    syncSaveFmt();
  }
  function saveFmt() {
    const r = document.querySelector('input[name="saveFmt"]:checked');
    return r ? r.value : 'pdf';
  }
  function syncSaveFmt() {
    const project = saveFmt() === 'project', image = saveFmt() === 'image';
    $('saveFlatRow').hidden = project || image;
    $('savePhotosRow').hidden = project || image || !livePins().length;
    if (EXT.imageSave) EXT.imageSave.sync(image);
    const off = offBoard();
    /* a standard PDF that leaves something out says so, as a notice */
    const warn = !project && (off.out || off.edge);
    const n = function (k, one) { return k + ' ' + one + (k > 1 ? 's' : ''); };
    $('saveFmtNote').textContent = !warn ? '' :
      [off.out ? n(off.out, 'object') + ' outside the page will be left out' : '',
       off.edge ? n(off.edge, 'object') + ' crossing the page edge will be trimmed' : '']
        .filter(Boolean).join('; ') + '. Choose Editable PDF to keep everything.';
    $('saveFmtNote').classList.toggle('warn', !!warn);
    $('saveTitle').textContent = saveAsking ? 'Save' : 'Save as';
    $('saveGo').textContent = 'Save';
  }

  /* Send a copy (the phone app): the document as it stands, handed to the
     app the reader picks from the system's share sheet (EXT.shareFile, in
     js/mobile.js). Nothing is saved here, so the work stays unsaved. */
  async function shareCopy() {
    if (!S.items.length || saving || !EXT.shareFile) return;
    closePops();
    const name = /\.pdf$/i.test($('saveName').value.trim()) ? $('saveName').value.trim() : S.baseName + '-edited.pdf';
    toast('Preparing to share…');
    try {
      const blob = await buildPdf(S.items, null, { photos: livePins().length > 0, append: true, annots: keepComments() }, 'blob');
      await EXT.shareFile(blob, name);
    } catch (e) {
      toast(esc(saveError(e, 'The document could not be prepared for sharing')), true);
    }
  }

  /* Print: the system's print dialog, in the browser and the desktop app */
  function printDoc() {
    /* the app's own Print dialog (js/printdlg.js), where it is loaded */
    if (EXT.openPrintDialog) return EXT.openPrintDialog();
    return printSystem();
  }

  /* Print the document as it stands, marks and all, with the browser's own
     print dialog: the PDF is built with the marks painted in, loaded into
     a hidden frame, and printed from there. */
  async function printSystem() {
    if (!S.items.length) return;
    toast('Preparing to print…');
    try {
      printFrame(await buildPdf(S.items, null, { photos: false, annots: false }, 'blob'));
    } catch (e) {
      toast(esc(saveError(e, 'The document could not be prepared for printing')), true);
    }
  }

  /* a PDF (its bytes or a Blob) printed from a hidden frame, with the
     browser's own print dialog */
  function printFrame(pdf) {
    const url = URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }));
    const old = document.getElementById('printFrame');
    if (old) old.remove();
    const f = document.createElement('iframe');
    f.id = 'printFrame'; f.title = 'Print';
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    f.src = url;
    f.onload = function () {
      setTimeout(function () {
        try { f.contentWindow.focus(); f.contentWindow.print(); }
        catch (e) { window.open(url, '_blank'); }   /* no printing from a frame here: a tab of its own */
      }, 300);
    };
    document.body.appendChild(f);
    setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
  }

  /* Resolves false only when the reader turned the save down (the desktop
     app's Save dialog, cancelled); a browser download cannot say. */
  async function download(bytes, name, type, where) {
    /* the browser is copying the file out and writing it to disk: thumbnails,
       drawn in a worker alongside, wait until that is done rather than
       compete with it */
    thumbsPause();
    setTimeout(thumbsResume, 1500);
    /* the desktop app asks where, and writes it there (js/desktop.js) */
    if (EXT.saveFile) return EXT.saveFile(bytes, name, type || 'application/pdf', where || undefined);
    const url = URL.createObjectURL(new Blob([bytes], { type: type || 'application/pdf' }));
    try {
      const a = document.createElement('a');
      a.href = url; a.download = name; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { window.open(url, '_blank'); }
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    return Promise.resolve(true);
  }

  /* ---------------- extracting pages ---------------- */
  /* A store-only zip. PDF streams are already compressed, so deflating them again
     would cost time and save almost nothing — and this keeps the writer tiny. */
  function zipStore(files) { return new Blob([E.zipStore(files)], { type: 'application/zip' }); }

  /* "2, 5-7, 4" -> [2,4,5,6,7], clamped to the pages that exist */
  function parseRanges(str, max) { return E.parseRanges(str, max); }
  function formatRanges(nums) { return E.formatRanges(nums); }
  function rangeTag(nums) { return E.rangeTag(nums); }
  function allPages() { return S.items.map(function (_, i) { return i + 1; }); }
  function pickedPages() {
    const out = [];
    S.items.forEach(function (it, i) { if (it.pick) out.push(i + 1); });
    return out;
  }
  /* let the browser paint the progress line between builds; a backgrounded tab
     never fires requestAnimationFrame, so a timer has to be able to win the race */
  function breathe() {
    return new Promise(function (r) {
      let done = false;
      const go = function () { if (!done) { done = true; r(); } };
      requestAnimationFrame(function () { setTimeout(go, 0); });
      setTimeout(go, 60);
    });
  }

  /* Selecting pages in the sidebar, as in Acrobat and WPS: a click goes to
     the page, Ctrl/Cmd+click adds a page or takes it out, Shift+click takes
     the run from the last one clicked. The selection is the same set the
     border marks, and Extract and Organize use (it.pick). */
  let pickAnchor = -1;
  function thumbClick(it, e) {
    const i = S.items.indexOf(it);
    if (i < 0) return;
    const add = e.ctrlKey || e.metaKey;
    if (e.shiftKey) {
      const a = pickAnchor >= 0 && pickAnchor < S.items.length ? pickAnchor : S.current - 1;
      const lo = Math.min(a, i), hi = Math.max(a, i);
      S.items.forEach(function (x, k) {
        if (k >= lo && k <= hi) x.pick = true;
        else if (!add) x.pick = false;
      });
      syncPicks();
      return;
    }
    if (add) {
      /* the page last clicked (else the one on screen) counts as picked */
      const cur = S.items[pickAnchor >= 0 && pickAnchor < S.items.length ? pickAnchor : S.current - 1];
      if (!pickedPages().length && cur && cur !== it) cur.pick = true;
      it.pick = !it.pick;
      pickAnchor = i;
      syncPicks();
      return;
    }
    pickAnchor = i;
    if (pickedPages().length) setPicks([]);
    goTo(i + 1);
    if (isMobile()) setRail(false);
  }

  /* the bar under the thumbnails while pages are selected */
  const pickBar = document.createElement('div');
  pickBar.className = 'pickbar'; pickBar.id = 'pickBar'; pickBar.hidden = true;
  pickBar.innerHTML =
    '<div class="pickhead"><b id="pickN"></b><span class="grow"></span>' +
    '<button class="btn" data-a="all" title="Select every page (Ctrl+A)">All</button>' +
    '<button class="btn" data-a="none" title="Clear the selection (Esc)">Clear</button></div>' +
    '<div class="pickacts">' +
    '<button class="btn" data-a="rotl" title="Rotate the selected pages left">' + icon(ICON.rotL) + '</button>' +
    '<button class="btn" data-a="rotr" title="Rotate the selected pages right">' + icon(ICON.rotR) + '</button>' +
    '<button class="btn" data-a="dup" title="Duplicate the selected pages">Duplicate</button>' +
    '<button class="btn" data-a="ext" title="Save the selected pages as a new PDF">Extract</button>' +
    '<button class="btn del" data-a="del" title="Remove the selected pages (Delete)">' + icon(ICON.del) + '</button>' +
    '</div>';
  $('railPages').after(pickBar);
  /* under the thumbnails: whether they show the marks */
  const thumbFoot = document.createElement('label');
  thumbFoot.className = 'thumbfoot'; thumbFoot.title = 'Show highlights, comments and drawings on the thumbnails';
  thumbFoot.innerHTML = '<input type="checkbox" id="thumbMarks"> Marks on thumbnails';
  pickBar.after(thumbFoot);
  $('thumbMarks').checked = S.thumbMarks;
  $('thumbMarks').addEventListener('change', function () { setThumbMarks(this.checked); });
  pickBar.addEventListener('click', function (e) {
    const b = e.target.closest('button'); if (!b) return;
    const O = EXT.organize || {};
    const a = b.dataset.a;
    if (a === 'all') setPicks(allPages());
    if (a === 'none') setPicks([]);
    if (a === 'rotl' && O.rotateSelected) O.rotateSelected(-90);
    if (a === 'rotr' && O.rotateSelected) O.rotateSelected(90);
    if (a === 'dup' && O.duplicateSelected) O.duplicateSelected();
    if (a === 'ext' && O.extractSelected) O.extractSelected(b);
    if (a === 'del' && O.removeSelected) O.removeSelected();
  });

  /* keys for the selection while the sidebar's pages are what was last used */
  let railHot = false;
  document.addEventListener('pointerdown', function (e) {
    railHot = !!(e.target.closest && e.target.closest('#railPages, #pickBar'));
  }, true);
  /* on the window, so it comes before the page's own Ctrl+A for marks */
  window.addEventListener('keydown', function (e) {
    if (!railHot || $('railPages').hidden || !S.items.length) return;
    const t = e.target, tag = (t.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable) return;
    const mod = e.ctrlKey || e.metaKey, n = pickedPages().length;
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault(); e.stopImmediatePropagation();
      setPicks(allPages());
    } else if (!mod && n && e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      setPicks([]);
    } else if (!mod && n && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (EXT.organize && EXT.organize.removeSelected) EXT.organize.removeSelected();
    }
  }, true);

  /* pages selected in the sidebar */
  function syncPicks() {
    let n = 0;
    S.items.forEach(function (it) {
      if (it.pick) n++;
      if (it.thumb) it.thumb.classList.toggle('picked', !!it.pick);
    });
    document.body.classList.toggle('picking', n > 0);
    const c = $('exCount');
    c.textContent = n ? String(n) : '';
    c.hidden = !n;
    $('btnExtract').classList.toggle('on', n > 0);
    pickBar.hidden = !n;
    $('pickN').textContent = n + (n === 1 ? ' page' : ' pages') + ' selected';
    if (!$('extractPop').hidden) exUpdate();
    if (!$('jpgPop').hidden) jpgUpdate();
    return n;
  }
  function setPicks(nums) {
    const want = {};
    nums.forEach(function (n) { want[n] = 1; });
    S.items.forEach(function (it, i) { it.pick = !!want[i + 1]; });
    syncPicks();
  }

  function exNums() { return parseRanges($('exRange').value, S.items.length); }

  function exUpdate() {
    const n = S.items.length, picked = pickedPages().length;
    const chips = $('exChips');
    const chipPick = chips.querySelector('[data-r="pick"]');
    const chipClear = chips.querySelector('[data-r="clear"]');
    chipPick.disabled = !picked;
    chipPick.textContent = picked ? 'Ticked (' + picked + ')' : 'Ticked';
    chipClear.disabled = !picked;
    $('exAllNote').textContent = n === 1
      ? 'One click \u00b7 this document has a single page'
      : 'One click \u00b7 ' + n + ' pages \u2192 ' + n + ' files in one .zip';

    const p = exNums();
    $('exOne').disabled = $('exSep').disabled = !p.length || exBusy;
    $('exSep').textContent = p.length === 1 ? 'Separate PDF' : 'Separate PDFs';
    if (exBusy) return;
    $('exNote').innerHTML = p.length
      ? '<b>' + p.length + '</b> of ' + n + ' pages \u00b7 ' + esc(formatRanges(p)) +
        '<br>Numbers follow the order shown in the sidebar.'
      : 'Type page numbers \u2014 <b>1-3, 7, 12-15</b> \u2014 or Ctrl+click pages in the sidebar.';
  }

  function prepExtract() {
    const picked = pickedPages();
    if (picked.length) $('exRange').value = formatRanges(picked);
    else if (!exNums().length) $('exRange').value = formatRanges(allPages());
    exUpdate();
  }

  async function runExtract(nums, separate) {
    if (exBusy || !nums.length || !S.items.length) return;
    exBusy = true;
    const note = $('exNote');
    $('exAll').disabled = $('exOne').disabled = $('exSep').disabled = true;
    try {
      if (!separate || nums.length === 1) {
        note.textContent = 'Building\u2026';
        await breathe();
        const bytes = await buildPdf(nums.map(function (i) { return S.items[i - 1]; }), new Map());
        const name = S.baseName + '-p' + rangeTag(nums) + '.pdf';
        download(bytes, name);
        toast('Extracted <b>' + nums.length + '</b> ' + (nums.length === 1 ? 'page' : 'pages') +
              ' to <b>' + esc(name) + '</b>');
      } else {
        const cache = new Map(), files = [];
        const pad = String(S.items.length).length;
        for (let i = 0; i < nums.length; i++) {
          note.textContent = 'Building page ' + nums[i] + ' \u2014 ' + (i + 1) + ' of ' + nums.length + '\u2026';
          await breathe();
          const bytes = await buildPdf([S.items[nums[i] - 1]], cache);
          files.push({
            name: S.baseName + '-p' + String(nums[i]).padStart(pad, '0') + '.pdf',
            data: new Uint8Array(bytes)
          });
        }
        note.textContent = 'Packing ' + files.length + ' files into a .zip\u2026';
        await breathe();
        const name = S.baseName + '-pages.zip';
        download(zipStore(files), name, 'application/zip');
        toast('Extracted <b>' + files.length + '</b> separate PDFs to <b>' + esc(name) + '</b>');
      }
      exBusy = false;
      closePops(true);
    } catch (err) {
      note.innerHTML = '<span style="color:var(--danger)">' +
        esc(saveError(err, 'These pages could not be extracted')) + '</span>';
    } finally {
      exBusy = false;
      $('exAll').disabled = false;
      if (!$('extractPop').hidden) exUpdate();
    }
  }

  /* ---------------- pages as JPG ---------------- */
  /* A page becomes an image exactly as it reads on screen — rotated, cropped and
     with every mark burned in. The reading theme is a screen filter only, so the
     paper in the file always comes out white. */
  let jpgBusy = false;
  const JPG_MAX_SIDE = 10000;   /* past this a canvas quietly fails on phones */

  function jpgNums() { return parseRanges($('jpgRange').value, S.items.length); }
  function jpgDpi() { return parseInt($('jpgDpi').value, 10) || 150; }
  function jpgQuality() { return parseFloat($('jpgQ').value) || 0.92; }

  function jpgViewport(it, dpi) {
    const rot = it.page.rotate + it.rot;
    let scale = dpi / 72;
    const v1 = it.page.getViewport({ scale: 1, rotation: rot });
    const c1 = cropRectIn(v1, it.crop);
    const cap = JPG_MAX_SIDE / Math.max(c1 ? c1.width : v1.width, c1 ? c1.height : v1.height);
    if (scale > cap) scale = cap;
    return it.page.getViewport({ scale: scale, rotation: rot });
  }

  /* the marks, rebuilt at export size — S.scale drives their stroke and type
     sizes, so it stands in for the export scale while the tree is built */
  function annoSvg(it, vp, noPins) {
    const list = it.shapes.filter(function (sh) { return !(noPins && sh.t === 'pin'); });
    if (!list.length) return null;
    const keepScale = S.scale, keepSel = S.sel;
    S.scale = vp.scale; S.sel = null;
    const svg = document.createElementNS(SVGNS, 'svg');
    try {
      svg.setAttribute('xmlns', SVGNS);
      svg.setAttribute('width', vp.width);
      svg.setAttribute('height', vp.height);
      svg.setAttribute('viewBox', '0 0 ' + vp.width + ' ' + vp.height);
      /* the page stylesheet does not travel with a serialised SVG */
      const st = document.createElementNS(SVGNS, 'style');
      st.textContent = '.sh{fill:none;stroke-linecap:round;stroke-linejoin:round}' +
                       '.tx{stroke:none;white-space:pre}.patch{stroke:none}';
      svg.appendChild(st);
      list.forEach(function (sh) { svg.appendChild(shapeEl(it, sh, vp, -1)); });
    } finally { S.scale = keepScale; S.sel = keepSel; }
    return svg;
  }

  /* text a module draws itself (Edit Object: retyped in the page's own
     font) drawn at this size first, so a page kept as a picture has it and
     not the closest font; a mark retyped meanwhile is drawn too, as it is
     what the picture will show; after 5 s, the closest font rather than a
     wait */
  function textArtReady(it, vp) {
    if (!EXT.textArtReady) return Promise.resolve();
    const texts = function () { return it.shapes.filter(function (sh) { return sh.t === 'text'; }); };
    const asNow = function () {
      return JSON.stringify(texts().map(function (sh) { return [sh.text, sh.size, sh.c, sh.a, sh.r]; }));
    };
    const all = function () {
      const was = asNow();
      return Promise.all(texts().map(function (sh) {
        return EXT.textArtReady(it, sh, vp).catch(function () {});
      })).then(function () { return asNow() === was ? null : all(); });
    };
    return Promise.race([all(), new Promise(function (res) { setTimeout(res, 5000); })]);
  }

  function svgImage(svg) {
    return new Promise(function (res) {
      const xml = new XMLSerializer().serializeToString(svg);
      const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
      const img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); res(img); };
      img.onerror = function () { URL.revokeObjectURL(url); res(null); };
      img.src = url;
    });
  }

  function canvasJpeg(cv, q) {
    return new Promise(function (res, rej) {
      if (cv.toBlob) {
        cv.toBlob(function (b) { b ? res(b) : rej(new Error('encode failed')); }, 'image/jpeg', q);
        return;
      }
      const bin = atob(cv.toDataURL('image/jpeg', q).split(',')[1]);
      const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      res(new Blob([u], { type: 'image/jpeg' }));
    });
  }

  async function pageToJpeg(it, dpi, q, noPins) {
    const cv = await pageCanvas(it, dpi, noPins);
    const blob = await canvasJpeg(cv, q);
    cv.width = cv.height = 1;     /* drop the bitmap before the next page starts */
    return blob;
  }
  /* A page drawn as an image, as it reads on screen (rotated, cropped,
     every mark on it), `dpi` dots an inch: the canvas, for JPG here and the
     other image formats (js/imgexport.js) */
  async function pageCanvas(it, dpi, noPins) {
    await ensurePage(it);
    /* the viewer may be painting this same page — let that finish first */
    if (it.task) { try { await it.task.promise; } catch (e) {} }
    const vp = jpgViewport(it, dpi);
    const c = cropRectIn(vp, it.crop);
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(c ? c.width : vp.width));
    cv.height = Math.max(1, Math.round(c ? c.height : vp.height));
    const ctx = cv.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, cv.width, cv.height);
    const ox = c ? -c.left : 0, oy = c ? -c.top : 0;
    await drawPageInto(it, vp, ctx, {
      background: '#FFFFFF', transform: (ox || oy) ? [1, 0, 0, 1, ox, oy] : null
    });
    await textArtReady(it, vp);
    const svg = annoSvg(it, vp, noPins);
    if (svg) {
      const img = await svgImage(svg);
      if (img) ctx.drawImage(img, ox, oy, vp.width, vp.height);
    }
    return cv;
  }

  function jpgUpdate(keepNote) {
    const n = S.items.length, picked = pickedPages().length;
    const chips = $('jpgChips');
    const chipPick = chips.querySelector('[data-r="pick"]');
    const chipClear = chips.querySelector('[data-r="clear"]');
    chipPick.disabled = !picked;
    chipPick.textContent = picked ? 'Ticked (' + picked + ')' : 'Ticked';
    chipClear.disabled = !picked;
    $('jpgAllNote').textContent = n === 1
      ? 'One click \u00b7 this document has a single page'
      : 'One click \u00b7 ' + n + ' pages \u2192 ' + n + ' images in one .zip';

    const p = jpgNums();
    $('jpgGo').disabled = !p.length || jpgBusy;
    $('jpgGo').textContent = p.length === 1 ? 'Save JPG' : 'Save JPGs';
    $('jpgAll').disabled = jpgBusy;
    if (jpgBusy || keepNote) return;
    $('jpgNote').innerHTML = p.length
      ? '<b>' + p.length + '</b> of ' + n + ' ' + (n === 1 ? 'page' : 'pages') + ' \u00b7 ' +
        esc(formatRanges(p)) +
        (p.length === 1 ? '<br>One .jpg, at the size you pick above.'
                        : '<br>One .jpg per page, delivered together in a .zip.')
      : 'Type page numbers \u2014 <b>1-3, 7, 12-15</b> \u2014 or Ctrl+click pages in the sidebar.';
  }

  function prepJpg() {
    const picked = pickedPages();
    if (picked.length) $('jpgRange').value = formatRanges(picked);
    else if (!jpgNums().length) $('jpgRange').value = formatRanges(allPages());
    jpgUpdate();
  }

  async function runJpg(nums) {
    if (jpgBusy || !nums.length || !S.items.length) return;
    jpgBusy = true;
    let failed = false;
    const note = $('jpgNote'), dpi = jpgDpi(), q = jpgQuality();
    const pad = String(S.items.length).length;
    $('jpgAll').disabled = $('jpgGo').disabled = true;
    try {
      if (nums.length === 1) {
        note.textContent = 'Rendering page ' + nums[0] + '\u2026';
        await breathe();
        const blob = await pageToJpeg(S.items[nums[0] - 1], dpi, q);
        const name = S.baseName + '-p' + String(nums[0]).padStart(pad, '0') + '.jpg';
        download(blob, name, 'image/jpeg');
        toast('Saved <b>' + esc(name) + '</b> \u00b7 ' + bytesLabel(blob.size));
      } else {
        const files = [];
        let total = 0;
        for (let i = 0; i < nums.length; i++) {
          note.textContent = 'Rendering page ' + nums[i] + ' \u2014 ' + (i + 1) +
                             ' of ' + nums.length + '\u2026';
          await breathe();
          const blob = await pageToJpeg(S.items[nums[i] - 1], dpi, q);
          total += blob.size;
          files.push({
            name: S.baseName + '-p' + String(nums[i]).padStart(pad, '0') + '.jpg',
            data: new Uint8Array(await blob.arrayBuffer())
          });
        }
        note.textContent = 'Packing ' + files.length + ' images into a .zip\u2026';
        await breathe();
        const name = S.baseName + '-jpg.zip';
        download(zipStore(files), name, 'application/zip');
        toast('Saved <b>' + files.length + '</b> JPGs to <b>' + esc(name) + '</b> \u00b7 ' +
              bytesLabel(total));
      }
      jpgBusy = false;
      closePops(true);
    } catch (err) {
      failed = true;
      note.innerHTML = '<span style="color:var(--danger)">These pages could not be turned into ' +
        'images \u2014 try a lower detail setting, or fewer pages at a time.</span>';
    } finally {
      jpgBusy = false;
      if (!$('jpgPop').hidden) jpgUpdate(failed);
      else { $('jpgAll').disabled = false; $('jpgGo').disabled = false; }
    }
  }

  /* ---------------- navigation ---------------- */
  /* a jump holds its page in view while pages load (see jumpHold); the
     reader scrolling, touching, clicking or typing in the pages lets go */
  ['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (type) {
    /* on the way down: the middle button's pan stops the event at the stage */
    stage.addEventListener(type, function () { jumpHold = null; }, { passive: true, capture: true });
  });

  /* Dragging across words, the browser scrolls as soon as the pointer nears
     the edge of the stage. Zoomed in, nearly everything under the mouse is a
     word, so a click that slipped a pixel near the edge ran away down the
     document. The view now stays put while the pointer is on it; dragged past
     the edge, it scrolls as before, to select on from there. */
  let selHold = null, selX = 0, selY = 0;
  stage.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !e.target.closest || !e.target.closest('.textLayer')) return;
    selHold = { top: stage.scrollTop, left: stage.scrollLeft };
    selX = e.clientX; selY = e.clientY;
  }, { passive: true });
  document.addEventListener('pointermove', function (e) {
    if (!selHold) return;
    if (!e.buttons) { selHold = null; return; }     /* let go outside the window */
    selX = e.clientX; selY = e.clientY;
  }, { passive: true });
  function selLetGo() { selHold = null; }
  document.addEventListener('pointerup', selLetGo);
  document.addEventListener('pointercancel', selLetGo);
  window.addEventListener('blur', selLetGo);
  stage.addEventListener('wheel', selLetGo, { passive: true });
  stage.addEventListener('scroll', function () {
    if (!selHold) return;
    const r = stage.getBoundingClientRect();
    if (selX <= r.left || selX >= r.right || selY <= r.top || selY >= r.bottom) {
      selHold.top = stage.scrollTop; selHold.left = stage.scrollLeft;
    } else if (stage.scrollTop !== selHold.top || stage.scrollLeft !== selHold.left) {
      stage.scrollTo({ top: selHold.top, left: selHold.left, behavior: 'instant' });
    }
  }, { passive: true });

  function goTo(n) {
    n = Math.max(1, Math.min(S.items.length, n));
    /* two to a row: the pair's left page, on the same row */
    n = pairStart(n);
    const it = S.items[n - 1]; if (!it) return;
    S.jumping = true;
    stage.scrollTop = it.box.offsetTop - 14;
    jumpHold = it; jumpAt = performance.now();
    mountPage(it);
    setCurrent(n);
    setTimeout(function () { S.jumping = false; }, 320);
  }

  let curMarked = null;
  function setCurrent(n) {
    S.current = Math.max(1, Math.min(S.items.length, n));
    $('pageIn').value = String(S.current);
    const it = S.items[S.current - 1];
    /* only the page that stops being current and the one that starts */
    if (curMarked && curMarked !== it) {
      curMarked.thumb && curMarked.thumb.classList.remove('active');
      curMarked.box && curMarked.box.classList.remove('cur');
    }
    if (it) {
      it.thumb && it.thumb.classList.add('active');
      it.box && it.box.classList.add('cur');
    }
    curMarked = it || null;
    if (it && it.thumb && !rail.hidden) {
      const host = $('railPages'), t = it.thumb.offsetTop;
      if (t < host.scrollTop || t > host.scrollTop + host.clientHeight - 70) host.scrollTop = t - 40;
    }
  }

  let rafPending = false;
  stage.addEventListener('scroll', function () {
    if (!S.items.length) return;
    thumbsYield();
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () {
      rafPending = false;
      if (!S.jumping) {
        /* the last page starting above the reading line, by bisection */
        const mid = stage.scrollTop + stage.clientHeight * .35;
        let lo = 0, hi = S.items.length - 1, best = 1;
        while (lo <= hi) {
          const m = (lo + hi) >> 1;
          if (S.items[m].box.offsetTop <= mid) { best = m + 1; lo = m + 1; } else hi = m - 1;
        }
        /* two to a row: the pair is known by its first, left-hand page */
        best = pairStart(best);
        if (best !== S.current) setCurrent(best);
      }
      renderVisible();
      detailSoon();
    });
  });

  /* ---------------- search ---------------- */
  function invalidateSearch() {
    S.hits = []; S.hitIndex = -1; $('hitList').innerHTML = ''; hitsShown = 0; showFindNow();
    if (S.query) runSearch();
    else { $('hitExtra').innerHTML = ''; extraHits = { books: [], comments: [] }; }
  }

  async function textOf(it) {
    const key = it.src.id + ':' + it.num;
    if (S.textCache.has(key)) return withOcr(it, S.textCache.get(key));
    /* a page pdf.js cannot load reads as empty, and is tried again next time */
    try { await ensurePage(it); } catch (e) { return ''; }
    let s = '';
    try {
      const tc = await it.page.getTextContent();
      s = tc.items.map(function (x) { return x.str; }).join(' ');
    } catch (e) {}
    S.textCache.set(key, s);
    return withOcr(it, s);
  }
  /* and the text OCR read on the page (js/ocr.js), never cached: it changes */
  function withOcr(it, s) {
    const o = EXT.ocrText ? EXT.ocrText(it) : '';
    return o ? (s ? s + ' ' + o : o) : s;
  }

  let findTimer;
  $('findIn').addEventListener('input', function () {
    clearTimeout(findTimer); findTimer = setTimeout(runSearch, 220);
  });
  $('findIn').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); if (S.hits.length) stepHit(e.shiftKey ? -1 : 1); }
  });
  $('findPrev').addEventListener('click', function () { stepHit(-1); });
  $('findNext').addEventListener('click', function () { stepHit(1); });

  /* Whole words, case sensitive, and widening the search past the page text
     to bookmarks and your own comments — a dropdown under the "…" button,
     the way Acrobat's own search options sit under its search box. */
  $('findOptsBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    const on = $('findOptsPop').hidden;
    $('findOptsPop').hidden = !on;
    $('findOptsBtn').classList.toggle('on', on);
    $('findOptsBtn').setAttribute('aria-expanded', on ? 'true' : 'false');
  });
  document.addEventListener('click', function (e) {
    if ($('findOptsPop').hidden) return;
    if (e.target.closest('#findOptsPop') || e.target.closest('#findOptsBtn')) return;
    $('findOptsPop').hidden = true;
    $('findOptsBtn').classList.remove('on');
    $('findOptsBtn').setAttribute('aria-expanded', 'false');
  });
  ['foWhole', 'foCase', 'foBooks', 'foComments'].forEach(function (id) {
    $(id).addEventListener('change', function () { if (S.query) runSearch(); });
  });
  /* on a word's own boundaries: neither side is a letter, digit or underscore */
  function wordBoundary(hay, at, len) {
    const before = hay.charAt(at - 1), after = hay.charAt(at + len);
    return !/[\w]/.test(before) && !/[\w]/.test(after);
  }
  /* where you are in the matches, big enough to read at a glance, as in Foxit */
  function showFindNow() {
    const n = S.hits.length, h = S.hits[S.hitIndex];
    $('findPrev').disabled = $('findNext').disabled = n < 2;
    $('findNow').hidden = !h;
    if (h) {
      $('findNow').innerHTML = '<b>' + (S.hitIndex + 1).toLocaleString() + '</b> of ' + n.toLocaleString() +
        (n >= MAX_HITS ? '+' : '') + '<span>Page ' + h.page + '</span>';
    }
  }

  async function runSearch() {
    thumbsPause();
    try { await searchNow(); }
    finally { thumbsResume(); }
  }
  /* read once per search, and again by markItem so the on-page highlights
     match what the list found */
  let findCase = false, findWhole = false;
  async function searchNow() {
    const q = $('findIn').value.trim();
    findCase = $('foCase').checked; findWhole = $('foWhole').checked;
    S.query = q; S.hits = []; S.hitIndex = -1;
    $('hitList').innerHTML = ''; hitsShown = 0; revealFor = null; clearMarks(); showFindNow();
    if (q.length < 2) {
      $('hitCount').textContent = q ? 'Type at least two characters' : '';
      $('hitExtra').innerHTML = ''; extraHits = { books: [], comments: [] };
      return;
    }
    $('hitCount').textContent = 'Reading text…';
    const needle = findCase ? q : q.toLowerCase();
    /* pages are read a few at a time, so the pdf.js worker always has the next
       one to work on, and looked through in order */
    const items = S.items.slice(), total = items.length, BATCH = 8;
    for (let at = 0; at < total; at += BATCH) {
      const texts = await Promise.all(items.slice(at, at + BATCH).map(textOf));
      if (S.query !== q) return;
      for (let k = 0; k < texts.length; k++) {
        const t = texts[k], hay = findCase ? t : t.toLowerCase();
        let from = 0, idx, nth = 0;
        /* every match (the list is written as it is read, see showHits); only
           a word found tens of thousands of times stops early. There used to
           be a limit of 400 that stopped only the page it was reached on, so
           every later page then listed just its first match. */
        while (S.hits.length < MAX_HITS && (idx = hay.indexOf(needle, from)) !== -1) {
          if (findWhole && !wordBoundary(hay, idx, needle.length)) { from = idx + 1; continue; }
          S.hits.push({ page: at + k + 1, nth: nth++, snippet: snippetOf(t, idx, q.length) });
          from = idx + needle.length;
        }
      }
      if (S.hits.length >= MAX_HITS) break;
      if (total > 40) $('hitCount').textContent = 'Reading text… ' + Math.min(total, at + BATCH) + ' of ' + total + ' pages';
    }
    $('hitCount').textContent = S.hits.length >= MAX_HITS
      ? 'The first ' + MAX_HITS.toLocaleString() + ' matches · Enter to step through'
      : S.hits.length
        ? S.hits.length + (S.hits.length === 1 ? ' match' : ' matches') + ' · Enter to step through'
        : 'No matches';
    hitsShown = 0;
    showHits(HIT_CHUNK);
    S.items.forEach(function (it) { if (it.rendered) markItem(it); });
    if (S.hits.length) activateHit(0);
    await searchExtra(q, needle);
  }

  /* "Include bookmarks" and "Include comments": outside the page text, so
     outside S.hits and its Enter-to-step-through and on-page highlights —
     their own short list under the text matches, each a plain jump. */
  let extraHits = { books: [], comments: [] };
  function textMatches(s, needle) {
    s = String(s || ''); if (!s) return false;
    const hay = findCase ? s : s.toLowerCase();
    const idx = hay.indexOf(needle);
    return idx !== -1 && (!findWhole || wordBoundary(hay, idx, needle.length));
  }
  async function searchExtra(q, needle) {
    const wantBooks = $('foBooks').checked, wantComments = $('foComments').checked;
    const books = [], comments = [];
    if (wantBooks && EXT.bookmarks) {
      const flat = [];
      (function walk(list) {
        (list || []).forEach(function (n) { flat.push(n); if (n.kids && n.kids.length) walk(n.kids); });
      })(await (EXT.bookmarks.tree ? EXT.bookmarks.tree() : []));
      flat.forEach(function (n) { if (n.p && textMatches(n.title, needle)) books.push({ p: n.p, title: n.title }); });
      (EXT.bookmarks.own ? EXT.bookmarks.own() : []).forEach(function (m) {
        const title = m.name || ('Page ' + m.p);
        if (textMatches(title, needle)) books.push({ p: m.p, title: title });
      });
    }
    if (wantComments && EXT.allComments) {
      EXT.allComments().forEach(function (c) {
        const text = (c.s.note && c.s.note.text) || '', quote = c.s.quote || '';
        if (textMatches(text, needle) || textMatches(quote, needle)) {
          comments.push({ it: c.it, idx: c.idx, page: c.page, text: text || quote });
        }
      });
    }
    if (S.query !== q) return;
    extraHits = { books: books, comments: comments };
    renderExtra();
  }
  function renderExtra() {
    const host = $('hitExtra');
    const parts = [];
    if (extraHits.books.length) {
      parts.push('<div class="hit-sec">Bookmarks</div>' + extraHits.books.map(function (b, i) {
        return '<button type="button" class="hit-item hit-book" data-kind="book" data-i="' + i + '">' +
          '<span class="pg">Page ' + b.p + '</span>' + esc(b.title) + '</button>';
      }).join(''));
    }
    if (extraHits.comments.length) {
      parts.push('<div class="hit-sec">Comments</div>' + extraHits.comments.map(function (c, i) {
        return '<button type="button" class="hit-item hit-comment" data-kind="comment" data-i="' + i + '">' +
          '<span class="pg">Page ' + c.page + '</span>' + esc(c.text.slice(0, 90)) + '</button>';
      }).join(''));
    }
    host.innerHTML = parts.join('');
  }
  $('hitExtra').addEventListener('click', function (e) {
    const b = e.target.closest('.hit-item'); if (!b) return;
    const kind = b.dataset.kind, i = +b.dataset.i;
    if (kind === 'book') {
      const h = extraHits.books[i]; if (!h) return;
      goTo(h.p);
    } else {
      const h = extraHits.comments[i]; if (!h) return;
      goTo(S.items.indexOf(h.it) + 1);
      if (EXT.openThread) setTimeout(function () { EXT.openThread(h.it, h.idx); }, 260);
    }
    if (isMobile()) setRail(false);
  });

  /* The list of results is written a chunk at a time: the first ones, and
     more as it is scrolled near its end or a step reaches past them. A word
     found thousands of times made thousands of rows (7,000 elements for
     2,376 matches), most of them never looked at. */
  const HIT_CHUNK = 150;
  const MAX_HITS = 50000;
  let hitsShown = 0;
  function showHits(upTo) {
    const n = Math.min(S.hits.length, upTo);
    if (n <= hitsShown) return;
    const frag = document.createDocumentFragment();
    for (let i = hitsShown; i < n; i++) {
      const h = S.hits[i];
      const b = document.createElement('button');
      b.className = 'hit-item';
      b.dataset.i = i;
      if (i === S.hitIndex) b.classList.add('active');
      b.innerHTML = '<span class="pg">Page ' + h.page + '</span>' + h.snippet;
      frag.appendChild(b);
    }
    $('hitList').appendChild(frag);
    hitsShown = n;
  }
  $('hitList').addEventListener('click', function (e) {
    const b = e.target.closest('.hit-item');
    if (!b) return;
    activateHit(+b.dataset.i);
    if (isMobile()) setRail(false);
  });
  $('railFind').addEventListener('scroll', function () {
    const r = $('railFind');
    if (hitsShown < S.hits.length && r.scrollTop + r.clientHeight > r.scrollHeight - 600) {
      showHits(hitsShown + HIT_CHUNK);
    }
  }, { passive: true });

  function snippetOf(t, at, len) {
    const a = Math.max(0, at - 42), b = Math.min(t.length, at + len + 52);
    return (a > 0 ? '…' : '') + esc(t.slice(a, at)) + '<mark>' + esc(t.slice(at, at + len)) +
           '</mark>' + esc(t.slice(at + len, b)) + (b < t.length ? '…' : '');
  }

  function activateHit(i) {
    if (!S.hits[i]) return;
    const was = $('hitList').children[S.hitIndex];
    if (was) was.classList.remove('active');
    S.hitIndex = i;
    showFindNow();
    showHits(i + 1);                              /* a step past the rows written so far */
    const el = $('hitList').children[i];
    if (el) el.classList.add('active');
    if (el) el.scrollIntoView({ block: 'nearest' });
    const hit = S.hits[i];
    const it = S.items[hit.page - 1];
    if (!it) return;
    /* the match stepped from may be on another page: it is current no more */
    stage.querySelectorAll('mark.hitw.now').forEach(function (m) { m.classList.remove('now'); });
    /* the match is shown where it is on its page: a step to the next match
       on the page being read scrolls there, rather than back to the top */
    revealFor = it;
    if (it.box && it.mounted && it.tl && it.tl.firstChild && screenGap(it) === 0) markAndReveal(it);
    else {
      goTo(hit.page);
      /* hold the hit itself: a new search may have emptied the list by then;
         a page drawn meanwhile marks and reveals it itself (paintItem) */
      setTimeout(function () { markAndReveal(it); }, 280);
    }
  }
  function stepHit(d) { if (S.hits.length) activateHit((S.hitIndex + d + S.hits.length) % S.hits.length); }
  /* Each match is marked where it is in the words of the page, not the whole
     run of text around it, and the one stepped to more strongly. The run's
     text is split around its matches; clearing puts it back whole. */
  let revealFor = null;          /* the page whose current match still wants showing */
  function clearMarks() {
    S.items.forEach(function (it) { if (it.tl) unmark(it); });
  }
  function unmark(it) {
    it.tl.querySelectorAll('mark.hitw').forEach(function (m) {
      const span = m.parentNode;
      if (span && span.parentNode) { const whole = span.textContent; span.textContent = whole; }
    });
  }
  function markItem(it) {
    if (!it.tl) return;
    unmark(it);
    if (!S.query) return;
    const q = findCase ? S.query : S.query.toLowerCase();
    const cur = S.hits[S.hitIndex];
    const nth = cur && S.items[cur.page - 1] === it ? cur.nth : -1;
    const marks = [];
    /* in the file's order, which the search counted its matches in */
    const spans = Array.from(it.tl.querySelectorAll('span'));
    spans.sort(function (a, b) { return a.dataset.i - b.dataset.i; });
    spans.forEach(function (span) {
      const t = span.textContent, low = findCase ? t : t.toLowerCase();
      let idx = low.indexOf(q);
      while (idx !== -1 && findWhole && !wordBoundary(low, idx, q.length)) idx = low.indexOf(q, idx + 1);
      if (idx === -1) return;
      const frag = document.createDocumentFragment();
      let from = 0;
      while (idx !== -1) {
        if (idx > from) frag.appendChild(document.createTextNode(t.slice(from, idx)));
        const m = document.createElement('mark');
        m.className = 'hitw';
        m.textContent = t.slice(idx, idx + q.length);
        frag.appendChild(m);
        marks.push(m);
        from = idx + q.length;
        idx = low.indexOf(q, from);
        while (idx !== -1 && findWhole && !wordBoundary(low, idx, q.length)) idx = low.indexOf(q, idx + 1);
      }
      if (from < t.length) frag.appendChild(document.createTextNode(t.slice(from)));
      span.textContent = '';
      span.appendChild(frag);
    });
    /* a match the search found across two runs of text has no mark of its
       own: the last one on the page stands in */
    if (nth >= 0 && marks.length) marks[Math.min(nth, marks.length - 1)].classList.add('now');
  }
  function markAndReveal(it) {
    if (!S.query) return;
    markItem(it);
    if (revealFor !== it) return;
    const m = it.tl && it.tl.querySelector('mark.hitw.now');
    if (!m) return;
    revealFor = null;
    /* the reader's place is the match now: a jump's hold on the top of its
       page (flushResizes) must not pull the view back there */
    jumpHold = null;
    bringIntoView(m);
    keepShown(it, 4);
  }
  function bringIntoView(m) {
    const r = m.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    const dy = r.top < sr.top + 40 || r.bottom > sr.bottom - 40 ? r.top - (sr.top + sr.height / 2) : 0;
    const dx = r.left < sr.left || r.right > sr.right ? r.left - (sr.left + sr.width / 2) : 0;
    if (dx || dy) stage.scrollBy({ top: dy, left: dx, behavior: 'instant' });
  }
  /* For a moment after a step, the match is kept in view: pages above it can
     still take their real size, or its page redraw its words, just after the
     scroll — which moved the match off screen, or took its mark, with nothing
     to put it back. The reader scrolling or clicking ends this at once. */
  let shownCheck = 0;
  function keepShown(it, n) {
    clearTimeout(shownCheck);
    shownCheck = setTimeout(function () {
      const h = S.hits[S.hitIndex];
      if (!S.query || !h || S.items[h.page - 1] !== it || !it.tl) return;
      let m = it.tl.querySelector('mark.hitw.now');
      if (!m && it.tl.firstChild) { markItem(it); m = it.tl.querySelector('mark.hitw.now'); }
      if (m) bringIntoView(m);
      if (n > 1) keepShown(it, n - 1);
    }, 250);
  }
  ['wheel', 'pointerdown', 'touchstart', 'keydown'].forEach(function (ev) {
    stage.addEventListener(ev, function () { clearTimeout(shownCheck); }, { passive: true });
  });

  /* ---------------- tools & mode bar ---------------- */
  const TOOL_BTN = { select: 'tSelect', rect: 'tRect', line: 'tLine', arrow: 'tArrow', text: 'tText', crop: 'tCrop', pin: 'tPin' };
  const HINTS = {
    rect: 'Drag to draw a rectangle. <b>Shift</b>: a square. <b>Alt</b>: from the centre. Hold <b>Space</b> to move it while drawing. ' +
          '<b>↑</b>/<b>↓</b> round its corners, <b>←</b> squares them, <b>→</b> rounds them fully. <b>Esc</b> cancels. Click without dragging to type its size.',
    line: 'Drag on a page to draw a line. Hold <b>Shift</b> to keep it level, plumb or at 45°.',
    arrow: 'Drag from the tail to the head. Hold <b>Shift</b> to keep it level, plumb or at 45°.',
    pin: 'Click a drawing to drop a numbered <b>photo pin</b>. Drag a pin to move it, tap it to edit and add photos.',
    crop: 'Drag on a page to crop it. <b>Shift-drag</b> applies the same crop to every page.',
    text: 'Click a line to retype it, or click blank space to add text. <b>Enter</b> starts a new line; click away to finish, <b>Esc</b> cancels.'
  };

  var ribOn = 'ribView', ribbonReady = false;   /* var: setTool may run before the ribbon is wired */

  /* tools that only read or mark up the page as it is: they leave the
     reading layout alone; any other is drawing, and brings the pasteboard */
  const VIEW_TOOLS = { select: 1, pan: 1, zoombox: 1, highlight: 1, underline: 1, strike: 1, hlarea: 1, crop: 1, pin: 1, note: 1 };
  function setTool(t) {
    if (S.editing) closeEditor(true);
    closePinEditor();
    if (!S.board && S.items.length && !VIEW_TOOLS[t]) setBoard(true);
    S.tool = t;
    S.sel = null;
    document.body.dataset.tool = t;
    /* the Move button's own "looks like Select" cursor (toolbar.js); any
       real tool change drops it, Move puts it straight back on afterward */
    document.body.classList.remove('move-mode');
    const BTNS = Object.assign({}, TOOL_BTN, EXT.toolBtn);   /* modules register after boot */
    Object.keys(BTNS).forEach(function (k) {
      const el = $(BTNS[k]); if (el) el.classList.toggle('on', k === t);
    });
    /* a second button for the same tool — Select appears on more than one tab */
    Array.prototype.forEach.call(document.querySelectorAll('[data-tool-btn]'), function (el) {
      el.classList.toggle('on', el.dataset.toolBtn === t);
    });
    /* Show the tab the tool actually lives on. It used to always jump to Edit,
       which was right when that was the only tool tab — but the drawing tools
       have their own now, and picking a circle would have thrown you back to
       Edit every time. */
    /* ...unless the tab you are on already has a button for it — Pan and
       Select sit on every tab, and picking them must not move you. */
    const onPan = ribbonReady && $(RIBBON.filter(function (r) { return r[0] === ribOn; })[0][1]);
    const here = onPan && (onPan.querySelector('[data-tool-btn="' + t + '"]') ||
                           (BTNS[t] && onPan.contains($(BTNS[t]))));
    if (ribbonReady && t !== 'select' && !here && !isMobile()) {
      const btn = $(BTNS[t]) || document.querySelector('[data-tool-btn="' + t + '"]');
      const pan = btn && btn.closest ? btn.closest('.rpan') : null;
      const pair = pan && RIBBON.filter(function (r) { return r[1] === pan.id; })[0];
      if (pair && ribOn !== pair[0]) setRibbon(pair[0]);
    }
    hideMarkPop();
    const bar = $('modeBar');
    const extTool = EXT.tools[t];
    /* A view tool such as Pan is not an editing mode: there is nothing to
       configure and nothing to finish, so it declares itself bare and the
       mode bar stays out of the way. */
    if (t === 'select' || (extTool && extTool.bare)) { bar.classList.remove('show'); }
    else {
      bar.classList.add('show');
      $('modeHint').innerHTML = HINTS[t] || EXT.hints[t] || '';
      const ext = EXT.tools[t];
      const shape = (t === 'rect' || t === 'line' || t === 'arrow') || (ext && ext.colors && ext.widths);
      $('swatches').style.display = (shape || t === 'text' || (ext && ext.colors)) ? 'flex' : 'none';
      $('widths').style.display = (shape || (ext && ext.widths)) ? 'flex' : 'none';
      $('txctl').hidden = t !== 'text';
      $('pinShowList').hidden = t !== 'pin';
      $('cropAll').hidden = t !== 'crop';
      $('cropReset').hidden = t !== 'crop';
    }
    EXT.emit('tool', t);
    S.items.forEach(function (x) { drawShapes(x); });
  }

  /* the tool's colour: ten quick squares, and "More" for the whole palette */
  function pickToolColor(c) {
    S.color = c;
    Array.prototype.forEach.call($('swatches').querySelectorAll('.sw'), function (x) {
      x.classList.toggle('on', x.dataset.c.toUpperCase() === String(c).toUpperCase());
    });
    $('swMoreChip').style.background = c;
    if (S.editing) colorText(c);
  }
  /* one dropdown for the colour: the chip shows it, the palette chooses it */
  (function () {
    const more = document.createElement('button');
    more.className = 'swmore'; more.id = 'swMore'; more.type = 'button';
    more.title = 'Colour';
    more.innerHTML = '<i id="swMoreChip"></i><span>Colour</span><b>▾</b>';
    $('swatches').appendChild(more);
    $('swMoreChip').style.background = S.color;
    const pop = document.createElement('div');
    pop.className = 'swpop palette'; pop.id = 'toolPalette'; pop.hidden = true;
    document.body.appendChild(pop);
    more.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!pop.hidden) { pop.hidden = true; return; }
      pop.innerHTML = '';
      buildPalette(pop, S.color, function (c) { pickToolColor(c); pop.hidden = true; });
      pop.hidden = false;
      const r = more.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
      pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left)) + 'px';
      let top = r.bottom + 6;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
      pop.style.top = top + 'px';
    });
    document.addEventListener('click', function (e) {
      if (!pop.hidden && !pop.contains(e.target) && !more.contains(e.target)) pop.hidden = true;
    });
  })();
  /* line width: one dropdown, each choice drawn at its own weight */
  (function () {
    function linePx(w) { return Math.max(1, Math.min(6, Math.round(w * 1.2 * 2) / 2)); }
    const btn = document.createElement('button');
    btn.className = 'wdrop'; btn.id = 'wdDrop'; btn.type = 'button'; btn.title = 'Line width';
    $('widths').appendChild(btn);
    const menu = document.createElement('div');
    menu.className = 'wdmenu'; menu.id = 'wdMenu'; menu.hidden = true;
    menu.setAttribute('role', 'listbox');
    document.body.appendChild(menu);
    function paint() {
      btn.innerHTML = '<i style="height:' + linePx(S.width) + 'px"></i><span>' + S.width + ' pt</span><b>▾</b>';
    }
    paint();
    EXT.on('tool', paint);
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!menu.hidden) { menu.hidden = true; return; }
      menu.innerHTML = WIDTHS.map(function (w) {
        return '<button type="button" role="option" data-w="' + w + '" class="' + (w === S.width ? 'on' : '') + '">' +
          '<i style="height:' + linePx(w) + 'px"></i><span>' + w + ' pt</span></button>';
      }).join('');
      menu.hidden = false;
      const r = btn.getBoundingClientRect(), h = menu.offsetHeight;
      menu.style.left = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.left)) + 'px';
      let top = r.bottom + 4;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
      menu.style.top = top + 'px';
    });
    menu.addEventListener('click', function (e) {
      const o = e.target.closest('button'); if (!o) return;
      e.stopPropagation();
      S.width = parseFloat(o.dataset.w);
      menu.hidden = true;
      paint();
    });
    document.addEventListener('click', function (e) {
      if (!menu.hidden && !menu.contains(e.target) && !btn.contains(e.target)) menu.hidden = true;
    });
  })();

  /* A tool button is a toggle: press it to pick the tool up, press it again to
     put it down. Before this, the only way out of a tool was the Done button
     in the mode bar, which is not where anyone looks for it. */
  function toggleTool(t) { setTool(S.tool === t ? 'select' : t); }

  /* Anything a module has put on top of the page and that owns Escape itself. */
  function overlayOpen() {
    const on = document.querySelector(
      '.sigmodal:not([hidden]), .docmodal:not([hidden]), ' +
      '.orgview:not([hidden]), .cthread:not([hidden]), .sheet.show, .pop:not([hidden])'
    );
    return !!on;
  }

  $('tSelect').addEventListener('click', function () { setTool('select'); });
  $('tRect').addEventListener('click', function () { toggleTool('rect'); });
  $('tLine').addEventListener('click', function () { toggleTool('line'); });
  $('tArrow').addEventListener('click', function () { toggleTool('arrow'); });
  $('tText').addEventListener('click', function () { toggleTool('text'); });
  $('tCrop').addEventListener('click', function () { toggleTool('crop'); });
  $('tPin').addEventListener('click', function () { toggleTool('pin'); });
  $('txFont').addEventListener('change', function () {
    const v = $('txFont').value;
    if (!v) return;
    /* the next box starts in it, unless it went on part of this one */
    const tg = editTarget();
    if (!tg || tg.whole) S.font = v;
    styleText('f', v);
  });
  $('txBold').addEventListener('click', function () {
    toggleTextStyle('b');
  });
  $('txItal').addEventListener('click', function () {
    toggleTextStyle('i');
  });
  $('txUnd').addEventListener('click', function () {
    toggleTextStyle('u');
  });
  $('txStrike').addEventListener('click', function () {
    toggleTextStyle('k');
  });
  /* Enter keeps the size: its line break must not land in the open text
     box, which takes the focus back as the size goes on its selection */
  $('txSize').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
  });
  $('txSize').addEventListener('change', function () {
    const v = parseFloat($('txSize').value);
    if (!(v > 0 && v < 400)) { syncTextButtons(); return; }
    const tg = editTarget();
    if (!tg || tg.whole) S.size = v;
    styleText('size', v);
  });
  function setAlign(v) {
    S.align = v;
    ['L', 'C', 'R'].forEach(function (k) {
      $('txAlign' + k).classList.toggle('on', v === ({ L: 'left', C: 'center', R: 'right' })[k]);
    });
    liveStyle('align');
  }
  $('txAlignL').addEventListener('click', function () { setAlign('left'); });
  $('txAlignC').addEventListener('click', function () { setAlign('center'); });
  $('txAlignR').addEventListener('click', function () { setAlign('right'); });
  setAlign(S.align);

  /* background fill: a colour-picker dropdown, same shape as the main tool
     colour swatch, plus an opacity slider and a "No background" escape */
  function paintBgChip() { $('txBgChip').style.background = S.bg || 'transparent'; }
  function setBg(c) { S.bg = c; paintBgChip(); liveStyle('bg'); }
  (function () {
    const btn = $('txBgBtn'), pop = $('txBgPop');
    paintBgChip();
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!pop.hidden) { pop.hidden = true; return; }
      const existing = pop.querySelector('.pgrid,.phead,.pcustom');
      if (existing) { Array.prototype.slice.call(pop.querySelectorAll('.pgrid,.phead,.pcustom')).forEach(function (x) { x.remove(); }); }
      buildPalette(pop, S.bg || '', function (c) { setBg(c); pop.hidden = true; });
      $('txBgNone').classList.toggle('on', !S.bg);
      pop.hidden = false;
      const r = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
      pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left)) + 'px';
      let top = r.bottom + 6;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
      pop.style.top = top + 'px';
    });
    $('txBgNone').addEventListener('click', function (e) {
      e.stopPropagation(); setBg(null); pop.hidden = true;
    });
    $('txBgOp').addEventListener('input', function () {
      S.bgOp = parseFloat($('txBgOp').value) / 100; liveStyle('bg');
    });
    $('txBgOp').addEventListener('click', function (e) { e.stopPropagation(); });
    document.addEventListener('click', function (e) {
      if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) pop.hidden = true;
    });
  })();

  /* alignment and background on an editor that is open: the whole box's
     (font and size go on the selection: styleText) */
  function liveStyle(what) {
    const ed = S.editing;
    if (!ed) return;
    if (what === 'align') ed.item.align = S.align;
    if (what === 'bg') { ed.item.bg = S.bg; ed.item.bgOp = S.bgOp; }
    const ta = ed.el;
    edSpacing(ta, ed.item);
    if (ed.item.bg) {
      ta.style.background = cssRgba(ed.item.bg, ed.item.bgOp == null ? 1 : ed.item.bgOp);
    } else if (!ed.item.patch) {
      ta.style.background = 'transparent';
    }
    ta.style.fontSize = editPx(ed.item) + 'px';
  }
  /* the editor box set out as the text will be: alignment (justify all
     spreads every line, the last one too), leading and tracking */
  function edSpacing(ta, item) {
    const k = E.alignKind(item.align);
    ta.style.textAlign = k === 'all' ? 'justify' : k;
    ta.style.textAlignLast = k === 'all' ? 'justify' : '';
    ta.style.lineHeight = (E.leading(item) / item.size).toFixed(3);
    ta.style.letterSpacing = item.tr ? (item.tr / 1000) + 'em' : '';
  }
  /* a hex colour at a given opacity, for the one place CSS needs it rather
     than an SVG fillOpacity attribute */
  function cssRgba(hex, op) {
    const n = parseInt(String(hex).slice(1), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + op + ')';
  }
  /* underline and strikethrough are independent toggles, so the CSS value
     is built from whichever of the two are on */
  function textDecoLine(item) {
    const parts = [];
    if (item.u) parts.push('underline');
    if (item.k) parts.push('line-through');
    return parts.length ? parts.join(' ') : 'none';
  }
  $('modeDone').addEventListener('click', function () { setTool('select'); });
  $('cropReset').addEventListener('click', function () { resetCrop(false); });
  $('cropAll').addEventListener('click', function () {
    const it = S.items[S.current - 1];
    if (!it || !it.crop) { toast('Crop one page first, then apply it to the rest'); return; }
    applyCrop(it, it.crop, true);
  });

  /* ---------------- parallel translation ---------------- */
  /* The page keeps its own column; the facing panel carries the same paragraphs in
     another language, so the two read side by side the way a bilingual edition does. */

  const LANGS = [
    ['en', 'English'], ['hi', 'Hindi — हिन्दी'], ['ml', 'Malayalam — മലയാളം'],
    ['ta', 'Tamil — தமிழ்'], ['te', 'Telugu — తెలుగు'], ['kn', 'Kannada — ಕನ್ನಡ'],
    ['mr', 'Marathi — मराठी'], ['gu', 'Gujarati — ગુજરાતી'], ['bn', 'Bengali — বাংলা'],
    ['pa', 'Punjabi — ਪੰਜਾਬੀ'], ['or', 'Odia — ଓଡ଼ିଆ'], ['as', 'Assamese — অসমীয়া'],
    ['ne', 'Nepali — नेपाली'], ['si', 'Sinhala — සිංහල'], ['ur', 'Urdu — اردو'],
    ['ar', 'Arabic — العربية'], ['fa', 'Persian — فارسی'], ['he', 'Hebrew — עברית'],
    ['zh-CN', 'Chinese (Simplified)'], ['zh-TW', 'Chinese (Traditional)'],
    ['ja', 'Japanese — 日本語'], ['ko', 'Korean — 한국어'],
    ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['pt', 'Portuguese'],
    ['it', 'Italian'], ['nl', 'Dutch'], ['ru', 'Russian'], ['uk', 'Ukrainian'],
    ['pl', 'Polish'], ['tr', 'Turkish'], ['vi', 'Vietnamese'], ['th', 'Thai'],
    ['id', 'Indonesian'], ['ms', 'Malay'], ['sw', 'Swahili'], ['el', 'Greek'],
    ['sv', 'Swedish'], ['fi', 'Finnish'], ['cs', 'Czech'], ['ro', 'Romanian'],
    ['hu', 'Hungarian'], ['da', 'Danish'], ['no', 'Norwegian'], ['tl', 'Filipino']
  ];
  const LANG_NAME = {};
  LANGS.forEach(function (l) { LANG_NAME[l[0]] = l[1].split(' — ')[0]; });
  LANG_NAME.auto = 'Detected';

  const TR = {
    on: false, from: 'auto', to: 'en', prov: 'google', url: '', key: '',
    cache: new Map(), epoch: 0, gap: 16, stop: false, running: 0
  };

  function trSideBySide() { return TR.on && !isMobile(); }
  function trPair() {
    return (LANG_NAME[TR.from] || TR.from) + ' → ' + (LANG_NAME[TR.to] || TR.to);
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* --- remembered settings --- */
  function trLoad() {
    try {
      const raw = localStorage.getItem('adddots.translate');
      if (!raw) return;
      const v = JSON.parse(raw);
      if (v.from) TR.from = v.from;
      if (v.to) TR.to = v.to;
      if (v.prov) TR.prov = v.prov;
      if (v.url) TR.url = v.url;
      if (v.key) TR.key = v.key;
    } catch (e) {}
  }
  function trSave() {
    try {
      localStorage.setItem('adddots.translate', JSON.stringify(
        { from: TR.from, to: TR.to, prov: TR.prov, url: TR.url, key: TR.key }));
    } catch (e) {}
  }

  /* --- paragraphs out of a page --- */
  function joinLine(L) {
    L.parts.sort(function (a, b) { return a.x - b.x; });
    let s = '';
    L.parts.forEach(function (p, i) {
      if (i) {
        const q = L.parts[i - 1];
        const gap = p.x - (q.x + q.w);
        if (gap > q.h * 0.16 && !/\s$/.test(s) && !/^\s/.test(p.s)) s += ' ';
      }
      s += p.s;
    });
    return s.replace(/\s+/g, ' ').trim();
  }

  /* Two-column pages are common in papers and reports. Lines on the two sides share
     a baseline, so they have to be separated before anything is joined up, otherwise
     the columns interleave. Look for a clear vertical gutter no word crosses. */
  function gutterOf(raw, pageW) {
    if (raw.length < 12) return null;
    const lo = pageW * 0.3, hi = pageW * 0.7;
    const step = Math.max(1.5, pageW / 240);
    const slack = Math.max(1, Math.floor(raw.length * 0.04));
    let run = null, best = null;
    for (let x = lo; x <= hi; x += step) {
      let cross = 0, left = 0, right = 0;
      for (let i = 0; i < raw.length; i++) {
        const o = raw[i];
        if (o.x < x - 1 && o.x + o.w > x + 1) cross++;
        else if (o.x + o.w <= x) left++;
        else right++;
      }
      const ok = cross <= slack && left >= raw.length * 0.25 && right >= raw.length * 0.25;
      if (ok) {
        if (!run) run = { a: x, b: x };
        else run.b = x;
        if (!best || run.b - run.a > best.b - best.a) best = { a: run.a, b: run.b };
      } else run = null;
    }
    if (!best || best.b - best.a < pageW * 0.02) return null;
    return (best.a + best.b) / 2;
  }

  function paragraphs(lines, med, widest) {
    const out = [];
    let cur = null;
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i], prev = lines[i - 1];
      let brk = !cur;
      if (cur && prev) {
        const gap = prev.y - L.y;
        if (gap > Math.max(prev.h, L.h) * 1.44) brk = true;
        if (Math.abs(L.h - prev.h) > Math.max(1.1, med * 0.22)) brk = true;
        if (Math.abs(L.x0 - cur.x0) > med * 1.1) brk = true;
        if ((prev.x1 - cur.x0) < widest * 0.66) brk = true;
        if (/^([•·●▪‣⁃]|[-–—]\s|\(?\d{1,3}[.)]\s|[a-z]\)\s)/.test(L.text)) brk = true;
      }
      if (brk) {
        cur = { text: L.text, h: L.h, x0: L.x0, head: L.h > med * 1.16 };
        out.push(cur);
      } else {
        if (/[-‐­]$/.test(cur.text) && /^[a-zà-ÿ]/.test(L.text)) {
          cur.text = cur.text.replace(/[-‐­]$/, '') + L.text;
        } else cur.text += ' ' + L.text;
        cur.h = Math.max(cur.h, L.h);
      }
    }
    return out;
  }

  function blocksFrom(raw) {
    const lines = [];
    raw.forEach(function (o) {
      const L = lines[lines.length - 1];
      if (L && Math.abs(L.y - o.y) <= Math.max(1.5, o.h * 0.55)) {
        L.parts.push(o);
        L.h = Math.max(L.h, o.h);
        L.x0 = Math.min(L.x0, o.x);
        L.x1 = Math.max(L.x1, o.x + o.w);
      } else lines.push({ y: o.y, h: o.h, x0: o.x, x1: o.x + o.w, parts: [o] });
    });
    lines.forEach(function (L) { L.text = joinLine(L); });
    const good = lines.filter(function (L) { return L.text; });
    if (!good.length) return [];
    const hs = good.map(function (L) { return L.h; }).sort(function (a, b) { return a - b; });
    const med = hs[Math.floor(hs.length / 2)] || 10;
    const widest = Math.max.apply(null, good.map(function (L) { return L.x1 - L.x0; })) || 1;
    return paragraphs(good, med, widest);
  }

  async function blocksOf(it) {
    await ensurePage(it);
    let tc;
    try { tc = await it.page.getTextContent(); } catch (e) { return []; }
    const raw = [];
    tc.items.forEach(function (x) {
      if (!x.str || !x.str.trim()) return;
      const t = x.transform;
      const h = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || 10;
      raw.push({ s: x.str, x: t[4], y: t[5], w: x.width || 0, h: h });
    });
    if (!raw.length) return [];
    raw.sort(function (a, b) { return (b.y - a.y) || (a.x - b.x); });

    const pageW = it.page.getViewport({ scale: 1 }).width || 612;
    const g = gutterOf(raw, pageW);
    let out;
    if (g == null) out = blocksFrom(raw);
    else {
      /* anything straddling the gutter is a banner or a footer: it reads first */
      const span = [], left = [], right = [];
      raw.forEach(function (o) {
        if (o.x < g - 1 && o.x + o.w > g + 1) span.push(o);
        else (o.x + o.w <= g ? left : right).push(o);
      });
      out = blocksFrom(span).concat(blocksFrom(left), blocksFrom(right));
    }
    return out.filter(function (b) { return /\S/.test(b.text); });
  }

  /* --- the services --- */
  function trChunks(text, max) {
    if (text.length <= max) return [text];
    const out = [];
    let s = text;
    while (s.length > max) {
      let cut = s.lastIndexOf('. ', max);
      if (cut < max * 0.4) cut = s.lastIndexOf(' ', max);
      if (cut < max * 0.3) cut = max; else cut += 1;
      out.push(s.slice(0, cut));
      s = s.slice(cut);
    }
    if (s) out.push(s);
    return out;
  }

  async function viaGoogle(text, from, to) {
    const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
      encodeURIComponent(from) + '&tl=' + encodeURIComponent(to) +
      '&dt=t&q=' + encodeURIComponent(text);
    const r = await fetch(u);
    if (!r.ok) throw new Error(r.status === 429 ? 'busy' : 'http ' + r.status);
    const j = await r.json();
    if (!j || !j[0]) throw new Error('empty');
    return j[0].map(function (s) { return (s && s[0]) || ''; }).join('');
  }
  async function viaMyMemory(text, from, to) {
    const src = from === 'auto' ? 'en' : from;
    const u = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) +
      '&langpair=' + encodeURIComponent(src + '|' + to);
    const r = await fetch(u);
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    const t = j && j.responseData && j.responseData.translatedText;
    if (!t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) throw new Error('limit');
    return t;
  }
  async function viaCustom(text, from, to) {
    if (!TR.url) throw new Error('no endpoint');
    const body = { q: text, source: from === 'auto' ? 'auto' : from, target: to, format: 'text' };
    if (TR.key) body.api_key = TR.key;
    const r = await fetch(TR.url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    const t = j && (j.translatedText ||
      (j.data && j.data.translations && j.data.translations[0] && j.data.translations[0].translatedText));
    if (!t) throw new Error('empty');
    return t;
  }

  async function trCall(text, from, to) {
    let err;
    for (let a = 0; a < 3; a++) {
      try {
        if (TR.prov === 'mymemory') return await viaMyMemory(text, from, to);
        if (TR.prov === 'custom') return await viaCustom(text, from, to);
        return await viaGoogle(text, from, to);
      } catch (e) {
        err = e;
        if (a < 2) await sleep(420 * (a + 1) + Math.random() * 320);
      }
    }
    throw err || new Error('failed');
  }

  async function trText(text, from, to) {
    const max = TR.prov === 'mymemory' ? 450 : 1500;
    const parts = trChunks(text, max), out = [];
    for (let i = 0; i < parts.length; i++) out.push(await trCall(parts[i], from, to));
    return out.join(' ');
  }

  /* --- painting the facing panel --- */
  function paneFont(h) {
    return Math.max(9, Math.min(44, h * S.scale * 1.02));
  }

  function paintPane(it) {
    ensurePane(it);
    if (!it.trPane) return;
    it.trLang.textContent = trPair();
    const b = it.trBody;
    b.replaceChildren();
    it.trEls = [];
    if (!it.trBlocks || !it.trBlocks.length) {
      const s = document.createElement('div');
      s.className = 'trstate';
      if (it.trState === 'busy') { s.appendChild(dot()); s.appendChild(document.createTextNode('Reading this page…')); }
      else if (!it.trBlocks) s.textContent = 'Scroll here to translate this page.';
      else s.textContent = 'No text to translate on this page.';
      b.appendChild(s);
      return;
    }
    it.trBlocks.forEach(function (bl, i) {
      const p = document.createElement('p');
      const t = it.trOut && it.trOut[i];
      p.textContent = t != null ? t : bl.text;
      if (t == null) p.className = 'raw';
      if (bl.head) p.classList.add('head');
      p.style.fontSize = paneFont(bl.h).toFixed(1) + 'px';
      b.appendChild(p);
      it.trEls.push(p);
    });
    const s = document.createElement('div');
    if (it.trState === 'busy') {
      s.className = 'trstate';
      s.appendChild(dot());
      const n = (it.trOut || []).filter(function (x) { return x != null; }).length;
      s.appendChild(document.createTextNode('Translating ' + n + ' / ' + it.trBlocks.length + ' paragraphs'));
      b.appendChild(s);
    } else if (it.trState === 'err' || it.trState === 'part') {
      s.className = 'trstate bad';
      s.textContent = it.trState === 'err'
        ? 'The translation service did not answer.'
        : 'Some paragraphs came back empty.';
      const r = document.createElement('button');
      r.type = 'button'; r.textContent = 'Try again';
      r.addEventListener('click', function () { translatePage(it, true); });
      s.appendChild(r);
      b.appendChild(s);
    }
  }
  function dot() { const d = document.createElement('span'); d.className = 'trdot'; return d; }

  function setBlockText(it, i, text) {
    const el = it.trEls && it.trEls[i];
    if (!el) return;
    el.textContent = text;
    el.classList.remove('raw');
  }
  function bumpCount(it) {
    if (it.trState !== 'busy' || !it.trBody) return;
    const s = it.trBody.querySelector('.trstate');
    if (!s || !it.trBlocks) return;
    const n = (it.trOut || []).filter(function (x) { return x != null; }).length;
    s.lastChild.textContent = 'Translating ' + n + ' / ' + it.trBlocks.length + ' paragraphs';
  }

  /* --- one page at a time, three paragraphs in flight --- */
  function trStamp() { return TR.prov + '|' + TR.from + '|' + TR.to + '|' + TR.url; }

  function translatePage(it, force) {
    if (!TR.on || !it) return Promise.resolve();
    const stamp = trStamp();
    if (!force && it.trKey === stamp && it.trState !== 'idle' && it.trState !== 'err') {
      return it.trJob || Promise.resolve();
    }
    it.trKey = stamp;
    it.trJob = runPage(it, TR.epoch);
    return it.trJob;
  }

  async function runPage(it, epoch) {
    it.trState = 'busy';
    if (!it.trBlocks || it.trSrcKey !== it.src.id + ':' + it.num) {
      paintPane(it);
      it.trBlocks = await blocksOf(it);
      it.trSrcKey = it.src.id + ':' + it.num;
    }
    if (epoch !== TR.epoch) return;
    it.trOut = new Array(it.trBlocks.length).fill(null);

    const from = TR.from, to = TR.to;
    it.trBlocks.forEach(function (bl, i) {
      const k = TR.prov + '|' + from + '|' + to + '|' + bl.text;
      if (TR.cache.has(k)) it.trOut[i] = TR.cache.get(k);
    });
    if (!it.trBlocks.length) { it.trState = 'done'; paintPane(it); return; }
    paintPane(it);

    let next = 0, failed = 0;
    TR.running++;
    async function worker() {
      while (next < it.trBlocks.length) {
        const i = next++;
        if (epoch !== TR.epoch || !TR.on || TR.stop) return;
        if (it.trOut[i] != null) continue;
        const src = it.trBlocks[i].text;
        const k = TR.prov + '|' + from + '|' + to + '|' + src;
        try {
          const t = await trText(src, from, to);
          TR.cache.set(k, t);
          if (epoch !== TR.epoch) return;
          it.trOut[i] = t;
          setBlockText(it, i, t);
        } catch (e) { failed++; }
        if (epoch === TR.epoch) bumpCount(it);
      }
    }
    const n = Math.min(3, it.trBlocks.length);
    const jobs = [];
    for (let i = 0; i < n; i++) jobs.push(worker());
    try { await Promise.all(jobs); } finally { TR.running--; }

    if (epoch !== TR.epoch) return;
    it.trState = failed === 0 ? 'done' : (failed >= it.trBlocks.length ? 'err' : 'part');
    paintPane(it);
  }

  function copyTranslation(it) {
    const lines = (it.trBlocks || []).map(function (b, i) {
      return (it.trOut && it.trOut[i]) || b.text;
    });
    const text = lines.join('\n\n');
    if (!text) { toast('Nothing to copy yet'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { toast('Translation copied'); },
        function () { toast('Copying was blocked by the browser'); });
    } else toast('Copying is not available here');
  }

  function resetTranslations() {
    TR.epoch++;
    S.items.forEach(function (it) {
      it.trBlocks = null; it.trOut = null; it.trState = 'idle'; it.trKey = ''; it.trJob = null;
      if (it.trBody) it.trBody.replaceChildren();
    });
  }

  function setParallel(on) {
    if (TR.on === on) return;
    TR.on = on;
    if (on) S.items.forEach(function (it) { mountPage(it); ensurePane(it); });
    document.body.classList.toggle('parallel', on);
    $('btnTr').classList.toggle('on', on);
    $('btnTr').dataset.label = on ? 'Translation on' : 'Translate';
    if (!on) TR.epoch++;
    relayout().then(function () {
      if (!on) return;
      renderVisible();
      const it = S.items[S.current - 1];
      if (it) translatePage(it);
    });
    toast(on ? 'Parallel translation · <b>' + trPair() + '</b>' : 'Parallel translation off');
  }

  /* --- whole document as a text file --- */
  async function exportTranslation() {
    if (!S.items.length) return;
    TR.stop = false;
    const was = TR.on;
    if (!was) { TR.on = true; }
    const parts = [];
    for (let i = 0; i < S.items.length; i++) {
      if (TR.stop) { toast('Stopped — nothing saved'); TR.on = was; return; }
      toast('Translating page <b>' + (i + 1) + '</b> of ' + S.items.length);
      const it = S.items[i];
      try { await translatePage(it, true); } catch (e) {}
      const body = (it.trBlocks || []).map(function (b, k) {
        return (it.trOut && it.trOut[k]) || b.text;
      }).join('\n\n');
      parts.push('—— Page ' + (i + 1) + ' ——\n\n' + (body || '(no text)'));
    }
    TR.on = was;
    const head = S.baseName + '\n' + trPair() + '\n\n';
    download(head + parts.join('\n\n\n'), S.baseName + '-' + TR.to + '.txt', 'text/plain;charset=utf-8');
    toast('Saved the translation as a text file');
  }

  /* --- wiring --- */
  (function buildTrUI() {
    trLoad();
    const from = $('trFrom'), to = $('trTo');
    const auto = document.createElement('option');
    auto.value = 'auto'; auto.textContent = 'Detect language';
    from.appendChild(auto);
    LANGS.forEach(function (l) {
      const a = document.createElement('option');
      a.value = l[0]; a.textContent = l[1]; from.appendChild(a);
      const b = document.createElement('option');
      b.value = l[0]; b.textContent = l[1]; to.appendChild(b);
    });
    from.value = TR.from; to.value = TR.to;
    $('trProv').value = TR.prov;
    $('trUrl').value = TR.url; $('trKey').value = TR.key;
    $('trCustom').hidden = TR.prov !== 'custom';
  })();

  $('btnTr').addEventListener('click', function () {
    if (!S.items.length) return;
    if ($('trPop').hidden) openPop('trPop', $('btnTr'));
    else closePops();
  });
  $('trProv').addEventListener('change', function () {
    $('trCustom').hidden = this.value !== 'custom';
  });
  $('trSwap').addEventListener('click', function () {
    const f = $('trFrom'), t = $('trTo');
    if (f.value === 'auto') { f.value = t.value; return; }
    const a = f.value; f.value = t.value; t.value = a;
  });
  $('trCancel').addEventListener('click', function () {
    closePops();
    if (TR.on) setParallel(false);
  });

  function readTrForm() {
    const from = $('trFrom').value, to = $('trTo').value;
    const prov = $('trProv').value, url = $('trUrl').value.trim(), key = $('trKey').value.trim();
    if (prov === 'custom' && !url) { toast('Add the address of your translation server'); return false; }
    if (from !== 'auto' && from === to) { toast('Pick two different languages'); return false; }
    const changed = from !== TR.from || to !== TR.to || prov !== TR.prov || url !== TR.url || key !== TR.key;
    TR.from = from; TR.to = to; TR.prov = prov; TR.url = url; TR.key = key;
    trSave();
    if (changed) resetTranslations();
    return true;
  }

  $('trGo').addEventListener('click', function () {
    if (!S.items.length) return;
    if (!readTrForm()) return;
    closePops();
    if (TR.on) {
      /* already open — the languages may have changed, so redraw what is on screen */
      S.items.forEach(function (it) { if (it.trPane) it.trLang.textContent = trPair(); });
      renderVisible();
      const it = S.items[S.current - 1];
      if (it) translatePage(it);
      toast('Translating into <b>' + (LANG_NAME[TR.to] || TR.to) + '</b>');
    } else setParallel(true);
  });
  $('trTxt').addEventListener('click', function () {
    if (!S.items.length) return;
    if (!readTrForm()) return;
    closePops();
    exportTranslation();
  });

  /* ---------------- responsive layout ---------------- */
  const MOBILE = window.matchMedia('(max-width:760px)');
  function isMobile() { return MOBILE.matches; }

  /* groups that relocate between the top bar, the bottom dock and the more-sheet */
  const MOVES = ['meta', 'grpTools', 'grpZoom', 'grpPage', 'grpExtract', 'grpImages',
                 'grpTr', 'grpView', 'grpUi'].map(function (id) {
    const el = $(id);
    return { node: el, parent: el.parentNode, next: el.nextSibling };
  });

  /* A module tab is invisible on a phone, where the ribbon is replaced by the
     dock. Anything registered here rides into the more-sheet instead, so the
     Form and Document tools are not simply unreachable there. */
  /* Tool groups that belong in the phone dock beside grpTools. */
  const DOCK_EXTRA = [];
  EXT.dockGroup = function (el) {
    if (!el || DOCK_EXTRA.some(function (x) { return x.node === el; })) return;
    const entry = { node: el, parent: el.parentNode, next: el.nextSibling };
    DOCK_EXTRA.push(entry);
    MOVES.push(entry);
    if (laidOut === true) $('dock').appendChild(el);
  };

  const SHEET_EXTRA = [];
  EXT.mobileSheet = function (el) {
    if (!el || SHEET_EXTRA.some(function (x) { return x.node === el; })) return;
    const entry = { node: el, parent: el.parentNode, next: el.nextSibling };
    SHEET_EXTRA.push(entry);
    MOVES.push(entry);
    if (laidOut === true) $('moreBody').appendChild(el);   /* already on a phone */
  };

  var laidOut = null;                       /* var: mobileSheet reads it early */
  function applyLayout() {
    const m = isMobile();
    if (laidOut === m) return;
    laidOut = m;
    if (m) {
      $('dock').appendChild($('grpTools'));
      /* file name heads the sheet, then zoom, page ops, view */
      ['meta', 'grpZoom', 'grpPage', 'grpExtract', 'grpImages', 'grpTr', 'grpView', 'grpUi']
        .forEach(function (id) {
        $('moreBody').appendChild($(id));
      });
      DOCK_EXTRA.forEach(function (x) { $('dock').appendChild(x.node); });
      SHEET_EXTRA.forEach(function (x) { $('moreBody').appendChild(x.node); });
      $('btnMore').hidden = false;
      if (!rail.hidden) setRail(false);   /* the rail is a drawer here, not a column */
    } else {
      closeSheet(true);
      MOVES.forEach(function (x) { x.parent.insertBefore(x.node, x.next); });
      $('btnMore').hidden = true;
    }
    closePops();
    syncScrim();
    if (S.items.length && S.fit) relayout();
  }
  if (MOBILE.addEventListener) MOBILE.addEventListener('change', applyLayout);
  else if (MOBILE.addListener) MOBILE.addListener(applyLayout);
  /* Belt and braces. applyLayout is a no-op when the breakpoint has not
     actually changed, so the cost is a comparison. */
  window.addEventListener('resize', applyLayout);
  window.addEventListener('orientationchange', applyLayout);

  /* ---------------- drawer, sheet, scrim ---------------- */
  let sheetOpen = false;

  function syncScrim() {
    $('scrim').classList.toggle('show', isMobile() && (sheetOpen || !rail.hidden));
  }

  function setRail(open) {
    if (!rail.hidden === !!open) { syncScrim(); return; }
    rail.hidden = !open;
    $('btnRail').classList.toggle('on', !!open);
    syncScrim();
    if (!isMobile() && S.fit) relayout();
    if (open) drawVisibleThumbs();
  }

  function openSheet() {
    const s = $('moreSheet');
    closePops();
    s.hidden = false;
    sheetOpen = true;
    $('btnMore').setAttribute('aria-expanded', 'true');
    void s.offsetHeight;            /* flush layout so the slide-in animates */
    s.classList.add('show');
    syncScrim();
  }
  let sheetTimer;
  function closeSheet(now) {
    const s = $('moreSheet');
    sheetOpen = false;
    $('btnMore').setAttribute('aria-expanded', 'false');
    s.classList.remove('show');
    clearTimeout(sheetTimer);
    if (now) s.hidden = true;
    else sheetTimer = setTimeout(function () { if (!sheetOpen) s.hidden = true; }, 240);
    syncScrim();
  }

  $('btnMore').addEventListener('click', function () { sheetOpen ? closeSheet() : openSheet(); });
  $('moreClose').addEventListener('click', function () { closeSheet(); });
  $('scrim').addEventListener('click', function () {
    closeSheet(); setRail(false); closePops();
  });
  /* one-shot actions dismiss the sheet; zoom and theme stay put for repeat taps */
  $('moreBody').addEventListener('click', function (e) {
    const b = e.target.closest('.btn');
    if (!b || b.id === 'btnIn' || b.id === 'btnOut' || b.id === 'btnTheme' || b.id === 'btnUi') return;
    closeSheet();
  });

  /* ---------------- popovers ---------------- */
  /* the button a popover opened from: focus goes back to it on closing */
  let popFrom = null;
  function openPop(id, anchor) {
    closePops();
    const p = $(id); p.hidden = false;
    popFrom = anchor || null;
    if (id === 'extractPop') prepExtract();
    if (id === 'jpgPop') prepJpg();
    if (id === 'savePop') $('savePhotosRow').hidden = $('savePinsRow').hidden = !livePins().length;
    if (id === 'trPop') {
      $('trGo').textContent = TR.on ? 'Update translation' : 'Show translation';
      $('trCancel').textContent = TR.on ? 'Turn off' : 'Cancel';
    }
    const r = anchor.getBoundingClientRect(), w = p.offsetWidth;
    p.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    let top = r.bottom + 6;
    const h = p.offsetHeight;
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - h);
    p.style.top = top + 'px';
    if (id === 'savePop') { $('saveNote').textContent = summary(); $('saveName').focus(); $('saveName').select(); }
    else {
      /* a keyboard user lands on the popover's first control */
      const first = p.querySelector('button:not([disabled]),input:not([disabled]),select,textarea,[tabindex="0"]');
      if (first) first.focus({ preventScroll: true });
    }
  }
  function closePops(force) {
    const inPop = document.activeElement && document.activeElement.closest &&
      document.activeElement.closest('.pop');
    $('addPop').hidden = true; $('savePop').hidden = true; $('trPop').hidden = true;
    $('expPop').hidden = true;
    /* a running split owns its popover — that is where its progress is shown */
    if (!exBusy || force) $('extractPop').hidden = true;
    if (!jpgBusy || force) $('jpgPop').hidden = true;
    EXT_POPS.forEach(function (x) { const p = $(x.id); if (p) p.hidden = true; });
    if (inPop && inPop.hidden) {
      /* let go of the field in the popover just hidden first: when the button
         it came from cannot take focus back (on a phone it is hidden), a
         field left focused keeps the phone's keyboard up, and Android then
         spends the next Back press on closing that keyboard */
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      if (popFrom && popFrom.isConnected) popFrom.focus({ preventScroll: true });
    }
  }

  /* Popovers a module owns. Registering one is what lets closePops shut it,
     which is what makes its button toggle like every other. */
  const EXT_POPS = [];
  /* Entries are objects, never bare strings: the click guard reads `.anchor`,
     and a string has a built-in `.anchor` method that would sail past a
     truthiness check and then blow up as a selector. */
  EXT.registerPop = function (id, anchorId) {
    if (typeof id !== 'string' || !id) return;
    if (EXT_POPS.some(function (p) { return p.id === id; })) return;
    EXT_POPS.push({ id: id, anchor: typeof anchorId === 'string' ? anchorId : null });
  };
  /* One definition of "press the button again to put it away". */
  EXT.togglePop = function (id, anchor) {
    const p = $(id);
    if (!p) return;
    if (p.hidden) openPop(id, anchor);
    else closePops(true);
  };
  EXT.popOpen = function (id) {
    const p = $(id);
    return !!p && !p.hidden;
  };

  function summary() {
    const n = S.items.length;
    const added = S.items.filter(function (it) { return it.added; }).length;
    const rot = S.items.filter(function (it) { return it.rot; }).length;
    const cropped = S.items.filter(function (it) { return it.crop; }).length;
    const marks = S.items.reduce(function (a, it) {
      return a + it.shapes.filter(function (s) { return s.t !== 'text' && s.t !== 'pin'; }).length;
    }, 0);
    const texts = S.items.reduce(function (a, it) {
      return a + it.shapes.filter(function (s) { return s.t === 'text'; }).length;
    }, 0);
    const removed = Math.max(0, S.baseCount - (n - added));
    const bits = [n + (n === 1 ? ' page' : ' pages')];
    if (removed) bits.push(removed + ' removed');
    if (added) bits.push(added + ' added');
    if (rot) bits.push(rot + ' rotated');
    if (cropped) bits.push(cropped + ' cropped');
    if (marks) bits.push(marks + (marks === 1 ? ' mark' : ' marks'));
    const pins = livePins().length;
    if (pins) bits.push(pins + ' photo pins');
    if (texts) bits.push(texts + ' text edits');
    return bits.join(' · ');
  }

  document.addEventListener('click', function (e) {
    /* the text's properties (the Type tool's bar, or the Properties panel
       with its Character section, colours and menus) work on the words
       selected in the box, so a click there keeps it open */
    if (S.editing && !e.target.closest('.texted') && !e.target.closest('.modebar') &&
        !(editingSel() && e.target.closest('#markPop, .tpmenu, #mpSwatches')) &&
        !e.target.closest('#toolPalette, #txBgPop') &&
        Date.now() - S.editing.at > 350) {
      closeEditor(true);
    }
    if (e.target.closest('.pop') || e.target.closest('#btnAdd') ||
        e.target.closest('#btnSave') || e.target.closest('#btnQSave') || e.target.closest('#btnSaveAs') || e.target.closest('#moreSaveAs') ||
        e.target.closest('#btnTr') ||
        e.target.closest('#btnExtract') || e.target.closest('#btnJpg') ||
        e.target.closest('#pinExpGo')) return;
    if (e.target.closest('[data-a="add"]')) return;
    /* the same courtesy for a popover a module owns */
    if (EXT_POPS.some(function (x) {
      return typeof x.anchor === 'string' && x.anchor && e.target.closest('#' + x.anchor);
    })) return;
    closePops();
  });

  /* ---------------- wiring ---------------- */
  function setZoom(m) { zoomGlide(glideTarget() * zoomStep(m)); }
  $('btnIn').addEventListener('click', function () { setZoom(1.2); });
  $('btnOut').addEventListener('click', function () { setZoom(1 / 1.2); });
  $('btnFitW').addEventListener('click', function () { S.fit = 'width'; relayout(); });
  $('btnSpread').addEventListener('click', function () { setSpread(!S.spread); });
  $('btnBoard').addEventListener('click', function () { setBoard(!S.board); });
  $('btnCover').addEventListener('click', function () { setCover(!S.cover); });
  paintSpread();
  $('btnRotL').addEventListener('click', function (e) { e.shiftKey ? rotateAll(-90) : rotateItem(S.current - 1, -90); });
  $('btnRotR').addEventListener('click', function (e) { e.shiftKey ? rotateAll(90) : rotateItem(S.current - 1, 90); });
  $('btnDel').addEventListener('click', function () { if (S.items.length) removeItem(S.current - 1); });
  $('btnUndo').addEventListener('click', function () { undo(true); });
  if ($('btnRedo')) $('btnRedo').addEventListener('click', redo);

  $('btnAdd').addEventListener('click', function () {
    if (!S.items.length) return;
    $('addPop').hidden ? openPop('addPop', $('btnAdd')) : closePops();
  });
  let addMode = 'after';
  $('addPdf').addEventListener('click', function () { closePops(); addMode = 'after'; $('fileAdd').click(); });
  $('addMerge').addEventListener('click', function () { closePops(); addMode = 'end'; $('fileAdd').click(); });
  $('addBlank').addEventListener('click', function () {
    closePops();
    if (EXT.openBlankPageDialog) EXT.openBlankPageDialog(); else insertBlank();
  });
  $('fileAdd').addEventListener('change', function (e) {
    const files = e.target.files;
    /* Insert PDF (after the page on screen) asks which pages; Merge adds them all */
    if (files && files.length) insertPdfs(files, addMode === 'end' ? S.items.length : S.current, { choose: addMode !== 'end' });
    addMode = 'after';
    e.target.value = '';
  });

  $('btnExtract').addEventListener('click', function () {
    if (!S.items.length) return;
    $('extractPop').hidden ? openPop('extractPop', $('btnExtract')) : closePops();
  });
  $('exAll').addEventListener('click', function () { runExtract(allPages(), true); });
  $('exOne').addEventListener('click', function () { runExtract(exNums(), false); });
  $('exSep').addEventListener('click', function () { runExtract(exNums(), true); });
  $('exCancel').addEventListener('click', function () { closePops(); });
  $('exRange').addEventListener('input', exUpdate);
  $('exRange').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); $('exOne').click(); }
  });
  $('exChips').addEventListener('click', function (e) {
    const b = e.target.closest('.chip');
    if (!b || b.disabled) return;
    const f = $('exRange');
    if (b.dataset.r === 'all') f.value = formatRanges(allPages());
    if (b.dataset.r === 'cur') f.value = String(S.current);
    if (b.dataset.r === 'odd') f.value = formatRanges(allPages().filter(function (i) { return i % 2; }));
    if (b.dataset.r === 'even') f.value = formatRanges(allPages().filter(function (i) { return !(i % 2); }));
    if (b.dataset.r === 'pick') f.value = formatRanges(pickedPages());
    if (b.dataset.r === 'clear') { setPicks([]); f.value = formatRanges(allPages()); }
    exUpdate();
  });

  $('btnJpg').addEventListener('click', function () {
    if (!S.items.length) return;
    $('jpgPop').hidden ? openPop('jpgPop', $('btnJpg')) : closePops();
  });
  $('jpgAll').addEventListener('click', function () { runJpg(allPages()); });
  $('jpgGo').addEventListener('click', function () { runJpg(jpgNums()); });
  $('jpgCancel').addEventListener('click', function () { closePops(); });
  $('jpgRange').addEventListener('input', function () { jpgUpdate(); });
  $('jpgRange').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); $('jpgGo').click(); }
  });
  $('jpgDpi').addEventListener('change', function () { jpgUpdate(); });
  $('jpgQ').addEventListener('change', function () { jpgUpdate(); });
  $('jpgChips').addEventListener('click', function (e) {
    const b = e.target.closest('.chip');
    if (!b || b.disabled) return;
    const f = $('jpgRange');
    if (b.dataset.r === 'all') f.value = formatRanges(allPages());
    if (b.dataset.r === 'cur') f.value = String(S.current);
    if (b.dataset.r === 'odd') f.value = formatRanges(allPages().filter(function (i) { return i % 2; }));
    if (b.dataset.r === 'even') f.value = formatRanges(allPages().filter(function (i) { return !(i % 2); }));
    if (b.dataset.r === 'pick') f.value = formatRanges(pickedPages());
    if (b.dataset.r === 'clear') { setPicks([]); f.value = formatRanges(allPages()); }
    jpgUpdate();
  });

  /* Save, as in any PDF editor: straight to the system's own Save dialog —
     pick the folder and the name there — with nothing of ours in between.
     The choices that used to come first (file name, flatten, the site-photo
     report) are under Save as… (the arrow beside Undo). */
  $('btnSave').addEventListener('click', quickSave);
  $('btnQSave').addEventListener('click', quickSave);
  $('btnSaveAs').addEventListener('click', function () {
    if (!S.items.length) return;
    $('savePop').hidden ? openSaveDialog($('btnSaveAs')) : closePops();
  });
  Array.prototype.forEach.call(document.querySelectorAll('input[name="saveFmt"]'), function (r) {
    r.addEventListener('change', function () {
      /* the name follows: an editable copy told apart from the plain one */
      const n = $('saveName').value.trim();
      if (saveFmt() === 'project' && !/-editable\.pdf$/i.test(n) && !(S.target && S.target.kind === 'project') && S.fileKind !== 'project') {
        $('saveName').value = n.replace(/(-edited)?\.(pdf|jpe?g|png|webp|tiff?|bmp)$/i, '') + '-editable.pdf';
      } else if (saveFmt() === 'pdf' && !/\.pdf$/i.test(n)) {
        $('saveName').value = n.replace(/\.(jpe?g|png|webp|tiff?|bmp|zip)$/i, '').replace(/(-p\d+|-(jpg|png|webp|tif|bmp))+$/i, '') + '.pdf';
      }
      syncSaveFmt();
    });
  });
  /* phones: Save as… from the More sheet, which shuts as the popover opens */
  $('moreSaveAs').addEventListener('click', function () { $('btnSaveAs').click(); });
  $('btnQOpen').addEventListener('click', function () { pickNew(); });
  $('btnQPrint').addEventListener('click', printDoc);
  $('saveCancel').addEventListener('click', closePops);
  $('saveGo').addEventListener('click', function () {
    /* pages as pictures (js/imgexport.js) */
    if (saveFmt() === 'image' && EXT.imageSave) { EXT.imageSave.go(); return; }
    const photos = !$('savePhotosRow').hidden && $('savePhotos').checked;
    const kind = saveFmt(), name = pdfName($('saveName').value), std = { photos: photos };
    /* Save, the kind and name as before: back onto the same file */
    const t = S.target, own = ownFile();
    if (saveAsking && t && t.kind === kind && t.name === name) return saveDoc(kind, { name: name, std: std, plain: t.plain });
    if (saveAsking && !t && kind === 'pdf' && own && own.name === name) return saveDoc('pdf', { path: own.path, name: name, std: std, plain: true });
    /* a new kind or name: where, in the browser's own Save dialog (Save), or
       as a download under that name (Save as…, as it always has) */
    saveDoc(kind, { ask: true, download: !saveAsking, name: name, std: std, plain: kind === 'pdf' && !hasDrawing() });
  });
  $('saveName').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('saveGo').click(); });

  /* Light or dark interface, remembered on this device. The page's reading
     theme (Paper, Sepia, Night) is its own choice and is not touched. */
  function setUi(mode) {
    mode = mode === 'dark' ? 'dark' : 'light';
    document.body.dataset.ui = mode;
    try { localStorage.setItem('adpdf-ui', mode); } catch (e) { /* private window */ }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', mode === 'light' ? '#FFFFFF' : '#050505');
    const next = mode === 'light' ? 'dark' : 'light';
    ['btnUi', 'hUi'].forEach(function (id) {
      const b = $(id); if (!b) return;
      b.title = 'Switch to ' + next + ' interface';
      b.setAttribute('aria-label', b.title);
      b.dataset.label = next === 'dark' ? 'Dark mode' : 'Light mode';
    });
    if ($('hUiLbl')) $('hUiLbl').textContent = next === 'dark' ? 'Dark mode' : 'Light mode';
  }
  ['btnUi', 'hUi'].forEach(function (id) {
    $(id).addEventListener('click', function () {
      setUi(document.body.dataset.ui === 'light' ? 'dark' : 'light');
    });
  });
  setUi(document.body.dataset.ui);
  /* One setting for every window of the app: each document tab is a frame of
     its own (tabs.js), and a tab moved out is a window of its own, so a switch
     made in any of them reaches the rest through the setting they share.
     The window that made it gets no event, and the others write back the
     same value, which fires none. */
  window.addEventListener('storage', function (e) {
    if (e.key === 'adpdf-ui' && e.newValue && e.newValue !== document.body.dataset.ui) setUi(e.newValue);
  });

  /* The reading theme (Paper, Sepia, Night) the same way: remembered, and
     changed in every tab and window at once. */
  function setTheme(t) {
    S.theme = THEMES.indexOf(t) >= 0 ? t : 'paper';
    document.body.dataset.theme = S.theme;
    try { localStorage.setItem('adpdf-reading', S.theme); } catch (e) { /* private window */ }
    $('themeLbl').textContent = THEME_LABEL[S.theme];
    $('btnTheme').dataset.label = 'Reading theme · ' + THEME_LABEL[S.theme];
  }
  $('btnTheme').addEventListener('click', function () {
    setTheme(THEMES[(THEMES.indexOf(S.theme) + 1) % THEMES.length]);
  });
  window.addEventListener('storage', function (e) {
    if (e.key === 'adpdf-reading' && e.newValue && e.newValue !== S.theme) setTheme(e.newValue);
  });
  $('btnPrev').addEventListener('click', function () { goTo(S.current - pageStep()); });
  $('btnNext').addEventListener('click', function () { goTo(S.current + pageStep()); });
  $('pageIn').addEventListener('change', function () {
    const v = parseInt($('pageIn').value, 10);
    if (!isNaN(v)) goTo(v); else $('pageIn').value = String(S.current);
  });
  /* ---------------- ribbon tabs ---------------- */
  const RIBBON = [['ribView', 'panView'], ['ribEdit', 'panEdit'], ['ribPage', 'panPage']];
  /* the tab a button lives on, brought forward: its popup opens beside it */
  function showBtn(el) {
    const pan = el && el.closest ? el.closest('.rpan') : null;
    const pair = pan && RIBBON.filter(function (r) { return r[1] === pan.id; })[0];
    if (pair && ribOn !== pair[0]) setRibbon(pair[0]);
  }
  EXT.addRibbonTab = function (tabId, panId) {
    if (RIBBON.some(function (r) { return r[0] === tabId; })) return;
    RIBBON.push([tabId, panId]);
    $(tabId).addEventListener('click', function () { setRibbon(tabId); });
  };
  function setRibbon(tab) {
    ribOn = tab;
    RIBBON.forEach(function (r) {
      const on = r[0] === tab;
      $(r[0]).classList.toggle('on', on);
      $(r[0]).setAttribute('aria-selected', on ? 'true' : 'false');
      $(r[1]).hidden = !on;
    });
    closePops();
  }
  RIBBON.forEach(function (r) {
    $(r[0]).addEventListener('click', function () { setRibbon(r[0]); });
  });
  ribbonReady = true;
  setRibbon('ribView');          /* land on View, whatever the markup says */

  /* Home tab shortcuts into the sidebar panels */
  $('btnFind').addEventListener('click', function () {
    if (!S.items.length) return;
    if (rail.hidden) setRail(true);
    switchTab('find');
  });
  $('btnPinPanel').addEventListener('click', function () {
    if (!S.items.length) return;
    if (rail.hidden) setRail(true);
    switchTab('pins');
  });

  $('btnRail').addEventListener('click', function () { setRail(rail.hidden); });
  $('tabPages').addEventListener('click', function () { switchTab('pages'); });
  $('tabFind').addEventListener('click', function () { switchTab('find'); });
  $('railClose').addEventListener('click', function () { setRail(false); });
  $('tabPins').addEventListener('click', function () { switchTab('pins'); });
  function switchTab(w) {
    const f = w === 'find', pn = w === 'pins';
    $('railPages').hidden = f || pn; $('railFind').hidden = !f; $('railPins').hidden = !pn;
    $('tabPages').classList.toggle('on', !f && !pn); $('tabFind').classList.toggle('on', f);
    $('tabPins').classList.toggle('on', pn);
    if (f) $('findIn').focus();
    else if (pn) renderPins();
    else drawVisibleThumbs();
  }

  /* ---------------- home screen ---------------- */
  let pendingTool = null;

  function isDirty() {
    return !!S.items.length && (S.items.length !== S.baseCount ||
      S.items.some(function (it) { return it.shapes.length || it.crop || it.rot; }));
  }
  function homeShown() { return !$('openPanel').hidden; }
  function docName() { return (S.sources[0] && S.sources[0].name) || (S.baseName + '.pdf'); }

  function showHome() {
    closePops();
    if (S.editing) closeEditor(true);
    closeLb();
    if (sheetOpen) closeSheet(true);
    $('hResume').hidden = !S.items.length;
    $('hResumeName').textContent = docName();
    renderHealth();
    renderRecovery();
    $('openPanel').hidden = false;
    $('hMain').scrollTop = 0;
    navOn('hTop');
    $('hFind').value = ''; filterTools();
    renderRecent();
  }
  /* The home screen covers the app: what is under it is out of reach of the
     keyboard and screen readers until it closes. */
  function behindHome() {
    const on = homeShown();
    ['bar', 'ribbon', 'modeBar', 'rail', 'stage', 'dock'].forEach(function (id) {
      const el = $(id);
      if (el) el.inert = on;
    });
  }
  new MutationObserver(behindHome).observe($('openPanel'), { attributes: true, attributeFilter: ['hidden'] });
  behindHome();
  function hideHome() {
    if (!S.items.length) return;
    $('openPanel').hidden = true;
    $('errMsg').hidden = true;
    stage.focus();
  }

  /* ask before a new file replaces unsaved work */
  function okToReplace() {
    return !isDirty() || confirm('Open another file? Unsaved changes to "' + docName() + '" will be lost.');
  }
  /* with a document open, another one opens in a tab of its own (js/tabs.js) */
  function inNewTab() { return !!(S.items.length && EXT.tabs && EXT.tabs.available()); }
  function pickNew(tool) {
    if (!inNewTab() && !okToReplace()) return;
    pendingTool = tool || null;
    $('fileIn').click();
  }

  function runTool(t) {
    if (!S.items.length) return;
    if (t === 'text' || t === 'crop') setTool(t);
    else if (t === 'mark') setTool('rect');
    else if (t === 'pin') { setTool('pin'); showPinPanel(); }
    else if (t === 'organize') { setRail(true); switchTab('pages'); }
    else if (t === 'extract') openPop('extractPop', $('btnExtract'));
    else if (t === 'jpg') openPop('jpgPop', $('btnJpg'));
    else if (t === 'translate') openPop('trPop', $('btnTr'));
    else if (t === 'merge') toast('Merged');
    else if (t === 'sign' && $('btnSign')) $('btnSign').click();
  }

  $('toolGrid').addEventListener('click', function (e) {
    const c = e.target.closest('.tcard'); if (!c) return;
    const t = c.dataset.tool;
    if (S.items.length) {
      /* a document is open: the tool works on it */
      hideHome();
      /* with tabs, the files picked become a new merged document of their
         own; without (the Windows and phone apps), they join this one */
      if (t === 'merge') {
        if (inNewTab()) { pendingTool = 'merge'; $('fileIn').click(); }
        else { addMode = 'end'; $('fileAdd').click(); }
        return;
      }
      setTimeout(function () { runTool(t); }, 0);   /* after this click finishes bubbling */
      return;
    }
    if (t === 'merge') toast('Select two or more PDFs — they are joined into one, in order');
    pickNew(t);
  });

  /* the search box over the tool list: filters it as you type, Enter runs
     the first tool left, Ctrl+K (Cmd+K) jumps to it from anywhere on Home */
  const TOOL_WORDS = {
    text: 'type write words font', mark: 'comment annotate draw arrow box line highlight note',
    pin: 'pins photo camera site report viewer', merge: 'combine join add append',
    organize: 'reorder rotate delete remove insert move pages', extract: 'split separate pages save',
    jpg: 'image png picture photo export convert', crop: 'trim margin cut', translate: 'language'
  };
  function filterTools() {
    const q = $('hFind').value.trim().toLowerCase();
    let shown = 0;
    Array.prototype.forEach.call($('toolGrid').querySelectorAll('.tcard'), function (c) {
      const hay = (c.textContent + ' ' + c.dataset.tool + ' ' + (TOOL_WORDS[c.dataset.tool] || '')).toLowerCase();
      const ok = !q || q.split(/\s+/).every(function (w) { return hay.indexOf(w) >= 0; });
      c.hidden = !ok;
      c.classList.remove('sel');
      if (ok && !shown && q) c.classList.add('sel');
      if (ok) shown++;
    });
    $('toolNone').hidden = shown > 0;
  }
  $('hFind').addEventListener('input', filterTools);
  $('hFind').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      const c = $('toolGrid').querySelector('.tcard:not([hidden])');
      if (c) { e.preventDefault(); c.click(); }
    } else if (e.key === 'Escape' && this.value) {
      e.preventDefault(); e.stopPropagation();
      this.value = ''; filterTools();
    } else if (e.key === 'ArrowDown') {
      const c = $('toolGrid').querySelector('.tcard:not([hidden])');
      if (c) { e.preventDefault(); c.focus(); }
    }
  });
  document.addEventListener('keydown', function (e) {
    if (!homeShown() || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return;
    e.preventDefault();
    $('hFind').focus();
    $('hFind').select();
  });

  $('hResume').addEventListener('click', hideHome);
  $('btnHome').addEventListener('click', showHome);

  function navOn(id) {
    Array.prototype.forEach.call(document.querySelectorAll('.hnav nav button'), function (b) {
      b.classList.toggle('on', b.dataset.go === id);
    });
  }
  document.querySelector('.hnav nav').addEventListener('click', function (e) {
    const b = e.target.closest('button'); if (!b) return;
    navOn(b.dataset.go);
    if (b.dataset.go === 'hTop') $('hMain').scrollTo({ top: 0, behavior: 'smooth' });
    else $(b.dataset.go).scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /* ---- recent files: kept in this browser (IndexedDB) so they reopen in one click ---- */
  const RECENT_MAX = 8, RECENT_KEEP = 60 * 1048576;
  function idb() {
    return new Promise(function (res, rej) {
      try {
        const r = indexedDB.open('adddots-pdf', 2);
        r.onupgradeneeded = function () {
          const db = r.result;
          if (!db.objectStoreNames.contains('recent')) db.createObjectStore('recent', { keyPath: 'key' });
          /* crash recovery: a tab's unsaved session, and its source files */
          if (!db.objectStoreNames.contains('recovery')) db.createObjectStore('recovery', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('recoverySrc')) db.createObjectStore('recoverySrc', { keyPath: 'key' });
        };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      } catch (e) { rej(e); }
    });
  }
  function idbRun(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        const tx = db.transaction('recent', mode), st = tx.objectStore('recent');
        const q = fn(st);
        tx.oncomplete = function () { db.close(); res(q && q.result); };
        tx.onerror = tx.onabort = function () { db.close(); rej(tx.error); };
      });
    });
  }
  function recentAll() {
    return idbRun('readonly', function (st) { return st.getAll(); })
      .then(function (a) { return (a || []).sort(function (x, y) { return y.time - x.time; }); })
      .catch(function () { return []; });
  }
  async function addRecent(file, pages) {
    try {
      const rec = {
        key: file.name + '|' + file.size, name: file.name, size: file.size, pages: pages,
        time: Date.now(), blob: file.size <= RECENT_KEEP ? file : null
      };
      await idbRun('readwrite', function (st) { st.put(rec); });
      const all = await recentAll();
      const extra = all.slice(RECENT_MAX);
      if (extra.length) await idbRun('readwrite', function (st) { extra.forEach(function (r) { st.delete(r.key); }); });
    } catch (e) { /* private window or storage blocked — the list just stays empty */ }
  }

  function whenLabel(t) {
    const d = new Date(t), now = new Date();
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const day = 86400000, start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (t >= start) return 'Today, ' + hm;
    if (t >= start - day) return 'Yesterday, ' + hm;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function refreshHello() { $('hHello').textContent = 'What do you need to do?'; }

  let recentToken = 0, recentRecs = [];
  async function renderRecent() {
    const my = ++recentToken;
    const all = await recentAll();
    if (my !== recentToken) return;
    recentRecs = all;
    refreshHello();
    EXT.emit('recent', all);
    $('recentClear').hidden = !all.length;
    const list = $('recentList');
    if (!all.length) {
      list.innerHTML = '<div class="rempty">Files you open will appear here, so you can pick up where you left off.</div>';
      return;
    }
    list.innerHTML = all.map(function (r, i) {
      const bits = [bytesLabel(r.size)];
      if (r.pages) bits.push(r.pages + (r.pages === 1 ? ' page' : ' pages'));
      if (!r.blob) bits.push('select again to open');
      return '<div class="rrow" role="button" tabindex="0" data-i="' + i + '">' +
        '<span class="fi"></span>' +
        '<span class="nm"><b>' + esc(r.name) + '</b><small>' + esc(bits.join(' · ')) + '</small></span>' +
        '<span class="when">' + esc(whenLabel(r.time)) + '</span>' +
        '<button class="x" data-x="' + i + '" title="Remove from list" aria-label="Remove ' + esc(r.name) + ' from list">&times;</button>' +
        '</div>';
    }).join('');
  }

  async function openRecent(i) {
    const r = recentRecs[i]; if (!r) return;
    if (!r.blob) { toast('That file was too large to keep here — select it again'); pickNew(); return; }
    const file = new File([r.blob], r.name, { type: 'application/pdf' });
    /* in the Windows app, with a document open: in a tab of its own, as a file picked is */
    if (window.ADDDOTS_HOST && inNewTab()) { EXT.tabs.openFiles([file]); return; }
    if (!okToReplace()) return;
    await openFile(file);
  }
  $('recentList').addEventListener('click', async function (e) {
    const x = e.target.closest('[data-x]');
    if (x) {
      e.stopPropagation();
      const r = recentRecs[+x.dataset.x];
      if (r) { try { await idbRun('readwrite', function (st) { st.delete(r.key); }); } catch (err) {} }
      renderRecent();
      return;
    }
    const row = e.target.closest('.rrow');
    if (row) openRecent(+row.dataset.i);
  });
  $('recentList').addEventListener('keydown', function (e) {
    const row = e.target.closest('.rrow');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openRecent(+row.dataset.i); }
  });
  $('recentClear').addEventListener('click', async function () {
    try { await idbRun('readwrite', function (st) { st.clear(); }); } catch (e) {}
    renderRecent();
  });

  $('btnOpen').addEventListener('click', function () { pickNew(); });
  $('pickBtn').addEventListener('click', function () { pickNew(); });
  /* The picker, and anything else that arrives holding File objects — the
     desktop app hands PDFs here when the operating system opens one with it. */
  async function takeFiles(files, opts) {
    if (!files.length) return;
    /* Merge PDFs: every file picked is joined into one document, in order,
       like a binder — never a tab each */
    const merge = !!(opts && opts.merge) || pendingTool === 'merge';
    if (inNewTab() && files.some(isPdf)) {
      if (merge && EXT.tabs.openMerged) { pendingTool = null; EXT.tabs.openMerged(files.filter(isPdf)); }
      else EXT.tabs.openFiles(files);
      return;
    }
    const pdfs = files.filter(isPdf);
    const tool = pendingTool; pendingTool = null;
    const proj = await takeProjectFiles(files);
    if (!pdfs.length) {
      /* a report on its own: hold it until the drawing is opened */
      if (proj) {
        if (await applyProject(proj.d, proj.pool, proj.name) === 'need-pdf') {
          stashProject(proj.d, proj.pool, proj.name);
        }
        return;
      }
      openFile(files[0]);                               /* lets openFile report why */
      return;
    }
    if (!(await openFile(pdfs[0]))) return;
    /* the other PDFs each open in a tab of their own, as in Acrobat and WPS;
       without tabs (an app shell that has none) they merge on, non-PDFs
       included so they show up in the tally */
    const rest = files.filter(function (f) {
      return f !== pdfs[0] && !isProjectFile(f) && !isImageFile(f);
    });
    if (rest.length && S.items.length && !merge && EXT.tabs && EXT.tabs.available() && rest.some(isPdf)) {
      EXT.tabs.openFiles(rest.filter(isPdf));
    } else if (rest.length && S.items.length) await insertPdfs(rest, S.items.length);
    if (proj && S.items.length) await applyProject(proj.d, proj.pool, proj.name);
    else flushProject();
    if (merge && pdfs.length > 1) {
      /* one binder made from scratch: no page in it is "new", and it opens at its start */
      S.items.forEach(function (it) {
        it.added = false;
        if (it.box) it.box.classList.remove('added');
        const nb = it.thumbContent && it.thumbContent.querySelector('.badge');
        if (nb) nb.remove();
      });
      goTo(1);
      toast('Merged <b>' + pdfs.length + ' PDFs</b> into one · ' + S.items.length + ' pages');
    }
    else if (tool) setTimeout(function () { runTool(tool); }, 60);
  }

  $('fileIn').addEventListener('change', function (e) {
    const files = Array.prototype.slice.call(e.target.files || []);
    e.target.value = '';
    takeFiles(files);
  });

  const drop = $('drop');
  ['dragenter', 'dragover'].forEach(function (ev) {
    document.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('hot'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    document.addEventListener(ev, function (e) {
      e.preventDefault();
      if (ev === 'dragleave' && e.relatedTarget) return;
      drop.classList.remove('hot');
    });
  });
  document.addEventListener('drop', async function (e) {
    const dropped = e.dataTransfer && e.dataTransfer.files;
    if (!dropped || !dropped.length) return;
    if (S.items.length && !homeShown()) { insertPdfs(dropped, S.current); return; }
    if (inNewTab() && Array.prototype.some.call(dropped, isPdf)) { EXT.tabs.openFiles(Array.prototype.slice.call(dropped)); return; }
    if (S.items.length && !okToReplace()) return;

    /* nothing open yet: the first PDF becomes the document, the rest merge onto it */
    $('openPanel').hidden = false;
    const all = Array.prototype.slice.call(dropped);
    const pdfs = all.filter(isPdf);
    const proj = await takeProjectFiles(all);
    if (!pdfs.length) {
      if (proj) {
        if (await applyProject(proj.d, proj.pool, proj.name) === 'need-pdf') {
          stashProject(proj.d, proj.pool, proj.name);
        }
        return;
      }
      openFile(all[0]); return;
    }
    await openFile(pdfs[0]);
    const rest = all.filter(function (f) {
      return f !== pdfs[0] && !isProjectFile(f) && !isImageFile(f);
    });
    if (rest.length && S.items.length) await insertPdfs(rest, S.items.length);
    if (proj && S.items.length) await applyProject(proj.d, proj.pool, proj.name);
    else flushProject();
  });

  document.addEventListener('keydown', function (e) {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea';
    const mod = e.ctrlKey || e.metaKey;

    if (homeShown()) {
      if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); pickNew(); }
      else if (e.key === 'Escape' && S.items.length) hideHome();
      return;
    }
    if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); pickNew(); return; }

    /* marks: cut and duplicate (copy and paste are js/enhance.js's keys,
       onto copySelected / pasteMarks here); with words selected, the words */
    if (mod && !e.altKey && !e.shiftKey && !typing && !S.editing) {
      const k = e.key.toLowerCase();
      const marks = S.tool === 'select' && !!S.sel && selectedText() == null;
      if (k === 'x' && marks) { e.preventDefault(); copySelected(true); return; }
      if (k === 'd' && marks) { e.preventDefault(); duplicateSelected(); return; }
    }
    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault(); setRail(true); switchTab('find'); return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); openSaveDialog(); return; }
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); quickSave(); return; }
    if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); printDoc(); return; }
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(true); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.key === 'Escape') {
      closePops();
      TR.stop = true;
      if (sheetOpen) { closeSheet(); return; }
      if (S.editing) { closeEditor(false); return; }
      if (isMobile() && !rail.hidden) { setRail(false); return; }
      /* A dialog on top owns Escape. Dropping the tool as well would be a
         second, unasked-for thing happening on one key press. */
      if (overlayOpen()) return;
      /* Move looks like its own tool but is Select underneath (toolbar.js),
         so dropping a real tool here never touches it — clear the one thing
         that actually says Move is on, the same way any other tool goes
         down on Escape */
      document.body.classList.remove('move-mode');
      if (S.tool !== 'select') { setTool('select'); return; }
      /* on Select (or Move, which is Select) already: the same thing a
         click outside every mark already does, so one key drops whatever
         was picked up without needing to find empty space to click on */
      if (S.sel) {
        S.sel = null; S.multi = null;
        S.items.forEach(function (x) { drawShapes(x); });
        hideMarkPop();
      }
      return;
    }
    if (typing || !S.items.length) return;
    /* every case below is a bare-letter tool shortcut — Ctrl/Cmd plus that
       same letter usually means something else entirely (Ctrl+C is Copy,
       not the Crop tool), so a held modifier here falls through untouched
       rather than hijacking it */
    if (mod) return;

    /* a mark selected: the arrow keys move it, 1 pt a press (10 with
       Shift), as Acrobat nudges an object; one undo takes back a run */
    if (/^Arrow/.test(e.key) && S.sel && S.sel.it && S.tool === 'select') {
      e.preventDefault();
      nudgeSelected(e.key, e.shiftKey ? 10 : 1, e.altKey);
      return;
    }

    switch (e.key) {
      case 'ArrowRight': case 'PageDown': case 'j': e.preventDefault(); goTo(S.current + pageStep()); break;
      case 'ArrowLeft': case 'PageUp': case 'k': e.preventDefault(); goTo(S.current - pageStep()); break;
      case 'Home': e.preventDefault(); goTo(1); break;
      case 'End': e.preventDefault(); goTo(S.items.length); break;
      case '+': case '=': e.preventDefault(); setZoom(1.2); break;
      case '-': e.preventDefault(); setZoom(1 / 1.2); break;
      case 'w': S.fit = 'width'; relayout(); break;
      /* P is the Pen and A Direct Selection, as in Illustrator (js/pen.js); Fit page is Ctrl+0 */
      case 'v': setTool('select'); break;
      case 'x': setTool('rect'); break;
      /* L is the Ellipse tool, as in Illustrator (js/draw.js); the Line is the backslash, Illustrator's Line Segment key */
      case '\\': setTool('line'); break;
      /* T is the Type tool, as in Illustrator (E still picks it up too) */
      case 'e': case 't': setTool('text'); break;
      case 'c': setTool('crop'); break;
      case 'z': setTool('pin'); break;
      case 'm': if (EXT.activateMove) EXT.activateMove(); break;
      case 'M': setRail(true); switchTab('pins'); break;
      case 'r': case 'R': e.shiftKey ? rotateAll(90) : rotateItem(S.current - 1, 90); break;
      case 'Delete': case 'Backspace':
        e.preventDefault();
        if (!deleteSelected() && S.tool === 'select') removeItem(S.current - 1);
        break;
      case 'E': $('btnExtract').click(); break;
      case 'J': $('btnJpg').click(); break;
      case 'T': $('btnTheme').click(); break;
      case 'g': TR.on ? setParallel(false) : $('btnTr').click(); break;
      case 's': $('btnRail').click(); break;
      case 'o': e.preventDefault(); pickNew(); break;
      case 'h': showHome(); break;
      case '/': e.preventDefault(); setRail(true); switchTab('find'); break;
    }
  });

  stage.addEventListener('wheel', function (e) {
    if (!e.ctrlKey || !S.items.length) return;
    e.preventDefault();
    /* a trackpad sends many small deltas — scale by the amount, not a fixed
       step; Firefox counts in lines or pages rather than pixels */
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 33; else if (e.deltaMode === 2) dy *= 600;
    const k = Math.exp(-dy * 0.0022);
    zoomGlide(glideTarget() * zoomStep(Math.max(0.8, Math.min(1.25, k))), e.clientX, e.clientY);
  }, { passive: false });

  /* ---------------- pinch to zoom ---------------- */
  function touchSpan(t) {
    return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  }
  function touchMid(t) {
    return [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
  }
  let pinch = null;
  stage.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 2 || !S.items.length) return;
    if (S.editing) closeEditor(true);
    glideStop();
    clearTimeout(zoomTimer);
    document.body.classList.add('zooming');
    pinch = { d: touchSpan(e.touches) || 1, s: S.scale, want: null };
    S.fit = null;
    const mid0 = touchMid(e.touches);
    anchorBox = null;
    const a0 = grabAnchor(mid0[0], mid0[1]);
    anchorBox = a0 ? a0.box : null;      /* the page under the fingers, held for the gesture */
  }, { passive: true });
  stage.addEventListener('touchmove', function (e) {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const mid = touchMid(e.touches);
    pinch.want = { s: pinch.s * (touchSpan(e.touches) / pinch.d), x: mid[0], y: mid[1] };
    /* one resize per frame, so the fingers never outrun the page */
    if (zoomRaf) return;
    zoomRaf = requestAnimationFrame(function () {
      zoomRaf = 0;
      const w = pinch && pinch.want;
      if (w) zoomTo(w.s, w.x, w.y);
    });
  }, { passive: false });
  function endPinch(e) {
    if (!pinch || (e.touches && e.touches.length > 1)) return;
    pinch = null;
    anchorBox = null;
    if (zoomRaf) { cancelAnimationFrame(zoomRaf); zoomRaf = 0; }
    zoomSettle(60);
  }
  stage.addEventListener('touchend', endPinch, { passive: true });
  stage.addEventListener('touchcancel', endPinch, { passive: true });

  /* A phone keyboard opening fires resize with the same width — re-fitting then
     would close the text editor mid-edit, so only a real width change refits. */
  let rsTimer, lastFitKey = '';
  function onResize() {
    applyLayout();
    if (!S.items.length || !S.fit || S.editing) return;
    const key = stage.clientWidth + (S.fit === 'page' ? 'x' + stage.clientHeight : '');
    if (key === lastFitKey) return;
    lastFitKey = key;
    clearTimeout(rsTimer); rsTimer = setTimeout(relayout, 160);
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);

  window.addEventListener('beforeunload', function (e) {
    if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  let readingTheme = 'paper';
  try { readingTheme = localStorage.getItem('adpdf-reading') || 'paper'; } catch (e) { /* private window */ }
  setTheme(readingTheme);
  document.body.dataset.tool = 'select';
  document.body.classList.add('no-doc');
  applyLayout();
  renderRecent();

  /* ---- crash recovery ----
     While there is unsaved work, the session (page order, turns, crops,
     marks, pins) is kept in this browser a few seconds after each change,
     with its source files, once each. If the tab crashes or is closed, the
     next start offers to restore it. A tab keeps its own record and says
     it is alive every half minute; only records whose tab has gone are
     offered. Saving, or opening another file, clears it. Files over 150 MB
     in all are not kept (browser storage is not meant for that much). */
  const TAB = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const REC_MAX_BYTES = 150 * 1048576, REC_STALE_MS = 45000, REC_MAX_AGE = 14 * 86400000;
  const rec = { sig: '', srcs: new Set(), aliveAt: 0, changedAt: 0, busy: false, tooBig: false };
  function recRun(stores, mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        const tx = db.transaction(stores, mode);
        const q = fn(tx);
        tx.oncomplete = function () { db.close(); res(q && q.result); };
        tx.onerror = tx.onabort = function () { db.close(); rej(tx.error); };
      });
    });
  }
  /* what changed: the pages and marks, and the pins without their photos' bytes */
  function recSignature() {
    const locs = Object.keys(S.locs).map(function (k) {
      const L = S.locs[k];
      return [k, L.n, L.ref, L.desc, L.boq, L.note, (L.photos || []).length];
    });
    return JSON.stringify([S.baseName, S.items.map(function (it) {
      return [it.src && it.src.id, it.num, it.rot || 0, it.crop, it.shapes];
    }), locs]);
  }
  async function recoverTick() {
    if (rec.busy || !S.items.length || rec.tooBig) return;
    if (!isDirty()) { if (rec.sig) clearRecovery(); return; }
    const now = Date.now(), sig = recSignature();
    if (sig === rec.sig && now - rec.aliveAt < REC_STALE_MS / 2) return;
    const used = {};
    S.items.forEach(function (it) { if (it.src) used[it.src.id] = it.src; });
    const srcs = Object.keys(used).map(function (k) { return used[k]; });
    /* a file read as needed is over the limit anyway (see open_plan) */
    if (srcs.some(function (s) { return s.lazy; }) ||
        srcs.reduce(function (n, s) { return n + s.bytes.length; }, 0) > REC_MAX_BYTES) { rec.tooBig = true; return; }
    if (sig !== rec.sig) rec.changedAt = now;
    const fresh = srcs.filter(function (s) { return !rec.srcs.has(s.id); });
    const project = sig === rec.sig ? null : buildProject(false);
    rec.busy = true;
    try {
      await recRun(['recovery', 'recoverySrc'], 'readwrite', function (tx) {
        fresh.forEach(function (s) {
          /* the file as opened is stored as it is; otherwise its bytes */
          const blob = s.file && s.fileOf === s.bytes ? s.file : new Blob([s.bytes], { type: 'application/pdf' });
          tx.objectStore('recoverySrc').put({ key: TAB + ':' + s.id, tab: TAB, blob: blob });
        });
        const st = tx.objectStore('recovery');
        if (project) {
          st.put({
            key: TAB, tab: TAB, time: rec.changedAt, alive: now, name: docName(), pages: S.items.length,
            marks: S.items.reduce(function (n, it) { return n + it.shapes.length; }, 0), project: project
          });
        } else {
          const q = st.get(TAB);
          q.onsuccess = function () { if (q.result) { q.result.alive = now; st.put(q.result); } };
        }
      });
      fresh.forEach(function (s) { rec.srcs.add(s.id); });
      rec.sig = sig; rec.aliveAt = now;
    } catch (e) {
      /* storage full or blocked: recovery is a nicety, never an error for the reader */
      if (window.ADDPDF_HEALTH) window.ADDPDF_HEALTH.log('recovery', e && e.message);
    } finally { rec.busy = false; }
  }
  function dropRecord(tab) {
    try { localStorage.removeItem(GONE + tab); } catch (e) { /* fine */ }
    return recRun(['recovery', 'recoverySrc'], 'readwrite', function (tx) {
      tx.objectStore('recovery').delete(tab);
      const src = tx.objectStore('recoverySrc');
      const q = src.getAllKeys();
      q.onsuccess = function () {
        (q.result || []).forEach(function (k) { if (String(k).indexOf(tab + ':') === 0) src.delete(k); });
      };
    }).catch(function () {});
  }
  function clearRecovery() {
    rec.sig = ''; rec.srcs.clear(); rec.aliveAt = 0; rec.tooBig = false;
    return dropRecord(TAB);
  }
  /* a tab being closed says so, in localStorage (a database write started
     now would not finish): its record is offered at once next time */
  const GONE = 'adpdf.tabGone.';
  window.addEventListener('pagehide', function () {
    if (!rec.sig) return;
    try { localStorage.setItem(GONE + TAB, String(Date.now())); } catch (e) { /* the half-minute rule still holds */ }
  });
  window.addEventListener('pageshow', function (e) {
    /* back from the browser's page cache: still alive after all */
    if (e.persisted) { try { localStorage.removeItem(GONE + TAB); } catch (err) { /* fine */ } }
  });
  function tabGone(tab) {
    try { return localStorage.getItem(GONE + tab) != null; } catch (e) { return false; }
  }
  setInterval(recoverTick, 4000);

  async function renderRecovery() {
    const host = $('recoverList');
    if (!host) return;
    let all = [];
    try { all = await recRun(['recovery'], 'readonly', function (tx) { return tx.objectStore('recovery').getAll(); }) || []; }
    catch (e) { all = []; }
    const now = Date.now();
    all.filter(function (r) { return now - r.time > REC_MAX_AGE; }).forEach(function (r) { dropRecord(r.tab); });
    const gone = all.filter(function (r) {
      return r.tab !== TAB && now - r.time <= REC_MAX_AGE && (tabGone(r.tab) || now - (r.alive || 0) > REC_STALE_MS);
    }).sort(function (a, b) { return b.time - a.time; }).slice(0, 3);
    host.innerHTML = '';
    $('hRecover').hidden = !gone.length;
    gone.forEach(function (r) {
      const row = document.createElement('div'); row.className = 'rrow';
      const what = document.createElement('span'); what.className = 'rwhat';
      what.innerHTML = '<b>' + esc(r.name || 'document.pdf') + '</b> · ' + r.pages + ' page' + (r.pages === 1 ? '' : 's') +
        ' · ' + r.marks + ' mark' + (r.marks === 1 ? '' : 's') + ' · ' + esc(whenLabel(r.time));
      const go = document.createElement('button'); go.className = 'btn primary'; go.textContent = 'Restore';
      const no = document.createElement('button'); no.className = 'btn'; no.textContent = 'Discard';
      go.addEventListener('click', function () { restoreRecord(r); });
      no.addEventListener('click', function () { dropRecord(r.tab).then(renderRecovery); });
      row.appendChild(what); row.appendChild(go); row.appendChild(no);
      host.appendChild(row);
    });
  }
  async function restoreRecord(r) {
    let blobs;
    try {
      blobs = await recRun(['recoverySrc'], 'readonly', function (tx) { return tx.objectStore('recoverySrc').getAll(); });
    } catch (e) { toast('That work could not be read back'); return; }
    const mine = {};
    (blobs || []).forEach(function (b) { if (b.tab === r.tab) mine[b.key.slice(r.tab.length + 1)] = b.blob; });
    const d = Object.assign({}, r.project);
    try {
      d.sources = await Promise.all((r.project.sources || []).map(async function (s) {
        const b = mine[String(s.id)];
        if (!b) throw new Error('missing');
        return Object.assign({}, s, { bytes: new Uint8Array(await b.arrayBuffer()) });
      }));
    } catch (e) { toast('Its file is no longer kept in this browser'); return; }
    if (await openProject(d)) {
      /* it lives in this tab now */
      await dropRecord(r.tab);
      S.metaBase = '<b>' + esc(r.name || S.baseName) + '</b> · restored';
      $('meta').innerHTML = S.metaBase;
      toast('Restored your unsaved work on <b>' + esc(r.name || S.baseName) + '</b>');
    }
  }
  EXT.recoverNow = recoverTick;

  /* ---- "Something not working?": the errors kept in this browser (js/health.js) ---- */
  function renderHealth() {
    const H = window.ADDPDF_HEALTH, note = $('diagNote');
    if (!H || !note) return;
    const n = H.errors().length;
    note.textContent = n
      ? n + (n === 1 ? ' error' : ' errors') + ' recorded in this browser. Copy the diagnostics and paste them into your report.'
      : 'No errors recorded in this browser. If something goes wrong, copy the diagnostics into your report.';
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (res, rej) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      ok ? res() : rej(new Error('copy refused'));
    });
  }
  $('diagCopy').addEventListener('click', function () {
    const H = window.ADDPDF_HEALTH;
    if (!H) return;
    const text = H.diagnostics({
      'Render worker': RW.state,
      'Low-memory mode': (MEM.low ? 'on' : 'off') + (MEM.pressed ? ', memory short now' : '') +
        (MEM.relieved ? ', pictures released ' + MEM.relieved + (MEM.relieved === 1 ? ' time' : ' times') : ''),
      'Document open': S.items.length ? S.items.length + ' pages' : 'none'
    });
    EXT.lastDiagnostics = text;
    copyText(text).then(function () { toast('Diagnostics copied: paste them into your report'); },
      function () { toast('Could not copy: your browser blocked it'); });
  });
  renderHealth();
  renderRecovery();

  /* ---- memory running short ----
     Chrome says how much the page's script holds and how much it may; other
     browsers do not, and there low-memory mode (MEM.low) is what there is.
     Past three quarters of the limit, every page and thumbnail off screen
     gives its picture back now rather than when scrolled far enough, and the
     smaller caps hold until use falls under half. */
  function relieveMemory() {
    const pages = [], thumbs = [];
    LIVE.forEach(function (it) { if (!it.box || !it.box.isConnected || screenGap(it) > 0) pages.push(it); });
    const host = $('railPages'), top = host.scrollTop, bot = top + host.clientHeight;
    TLIVE.forEach(function (it) {
      const th = it.thumb;
      if (!th || !th.isConnected || rail.hidden || th.offsetTop + th.offsetHeight < top || th.offsetTop > bot) thumbs.push(it);
    });
    pages.forEach(releaseBitmap);
    thumbs.forEach(function (it) {
      it.thumbCanvas.width = it.thumbCanvas.height = 1;
      it.thumbDone = false;
      TLIVE.delete(it);
    });
    MEM.relieved++;
    return { pages: pages.length, thumbs: thumbs.length };
  }
  function setPressed(on) {
    if (on === MEM.pressed) return null;
    MEM.pressed = on;
    return on ? relieveMemory() : null;
  }
  if (performance.memory) {
    setInterval(function () {
      const m = performance.memory, use = m.usedJSHeapSize / m.jsHeapSizeLimit;
      if (!MEM.pressed && use > 0.75) setPressed(true);
      else if (MEM.pressed && use < 0.5) setPressed(false);
    }, 5000);
  }
  /* for the tests: which mode this is, and memory running short on demand */
  EXT.lowMemory = MEM.low;
  EXT.memoryPressure = setPressed;

  /* ---- hand the feature modules what they need, and nothing more ---- */
  Object.assign(EXT, {
    S: S, SVGNS: SVGNS, COLORS: COLORS, WIDTHS: WIDTHS, FONTS: FONTS,
    $: $, toast: toast, ask: ask, dialog: dialog, esc: esc, icon: icon, refreshHello: refreshHello, ICON: ICON, download: download, zipStore: zipStore,
    pageCanvas: pageCanvas, parseRanges: parseRanges, formatRanges: formatRanges, pickedPages: pickedPages,
    snapLine: snapLine, snapBox: snapBox, constrainPt: constrainPt,
    selList: selList, setGroup: setGroup, markKids: markKids,
    nudgeIncrement: nudgeIncrement, copiesUnder: copiesUnder,
    groupSelected: groupSelected, ungroupSelected: ungroupSelected, groupMembers: groupMembers,
    snapshot: snapshot, setUndoState: setUndoState,
    drawShapes: drawShapes, drawThumb: drawThumb, drawVisibleThumbs: drawVisibleThumbs,
    relayout: relayout, syncAll: syncAll, applyLayout: applyLayout,
    setTool: setTool, toggleTool: toggleTool, setCurrent: setCurrent,
    goTo: goTo, updateMeta: updateMeta,
    /* the artboard (Properties): its size as shown, in points, and its name */
    boardSize: function (it) { if (!it || !it.page) return null; const c = boardView(it).c; return { w: c.width, h: c.height }; },
    resizeBoard: resizeBoard, renameBoard: renameBoard,
    /* a text mark's frame as the page shows it (area text: Auto Size grown) */
    textRect: textRect,
    /* a style set on a whole text mark: its runs lose their own of it */
    dropRuns: dropRuns,
    /* the text open in its box (typepanel.js): what the words selected
       in it have, and a change from the panel made on them */
    textLook: function () { return editingSel() ? textLook() : null; },
    editOpenText: function (fn) { return editingSel() && editOpenText(fn); },
    /* its leading as the text in the box now is (auto follows the biggest size) */
    openLeading: function () {
      const ed = S.editing;
      if (!ed || !ed.el) return null;
      const got = edRead(ed.el, ed.item);
      return E.leading({ size: ed.item.size, lh: ed.item.lh, runs: edRuns(got.styles, ed.item), text: got.text });
    },
    setRibbon: function (id) { setRibbon(id); },
    setRail: setRail, openSheet: openSheet,
    removeItem: removeItem, moveItem: moveItem, rotateItem: rotateItem,
    syncPicks: syncPicks, setPicks: setPicks,
    newItem: newItem, ensureEls: ensureEls,
    buildPdf: buildPdf, withBytes: withBytes,
    /* Edit Object's page work in the save worker; rejects SaveWorkerUnavailable */
    editWork: function (src, fn, index, extra) { return SW.edit(src, fn, index, extra); }, loadSrc: loadSrc, addSource: addSource, swapSource: swapSource,
    syncMarkPop: syncMarkPop, redrawAll: redrawAll,
    /* type in text mark idx of page it, the caret at its end */
    editText: function (it, idx) { openEditor(it, null, idx, true); }, saveError: saveError, selectedText: selectedText,
    insertBlank: insertBlank, ensurePage: ensurePage, ensureAllPages: ensureAllPages, renderIdle: renderIdle,
    drawPageInto: drawPageInto, pagePreview: pagePreview, showBtn: showBtn,
    thumbsPause: thumbsPause, thumbsResume: thumbsResume,
    /* 'on' when pages are drawn in the render worker, 'wait' while it starts, 'off' */
    renderWorker: function () { return RW.state; },
    /* the screen density pages are drawn at (dprNow): for the tests */
    drawDpr: function () { return DPR; },
    /* for Print's Current View: the pages in the editor's own viewport now */
    visibleRegions: visibleRegions,
    /* for the performance panel */
    perf: function () {
      return {
        open: PERF.open, drawn: PERF.drawn, pages: S.items.length,
        drawnNow: LIVE.size, thumbsNow: TLIVE.size, sources: S.sources.length,
        bytes: S.sources.reduce(function (n, s) { return n + (s.bytes ? s.bytes.length : 0); }, 0),
        lowMemory: MEM.tight()
      };
    },
    /* 'nested': pdf.js's own worker inside the render worker; 'same-thread':
       its worker code in the render worker's thread (where the nested one
       cannot start) */
    renderWorkerMode: function () { return RW.mode || null; },
    /* zoomed past the bitmap cap, the part on screen is drawn sharp (Stage D2) */
    hasDetail: true,
    pdfjsLib: pdfjsLib, PDFLib: PDFLib,
    hexRgb: hexRgb, rotPt: rotPt, boxOf: boxOf, shapeMid: shapeMid,
    beginDrag: beginDrag, rectCorners: rectCorners, arrowHead: arrowHead,
    dashOf: dashOf, CAP_CSS: CAP_CSS, JOIN_CSS: JOIN_CSS,
    shCap: shCap, shJoin: shJoin,
    vpts: vpts, textWidth: textWidth, fontIdx: fontIdx,
    dirAngle: dirAngle, shOp: shOp,
    openPop: openPop, closePops: closePops, undo: undo, redo: redo,
    /* for the Fill and Stroke widget and the Swatches panel (js/colorpanel.js) */
    markEdit: markEdit, recentColors: recentColors, noteRecent: noteRecent, COLORS_STD: STD_COLORS,
    invalidateSearch: invalidateSearch,
    isMobile: isMobile,
    openFiles: takeFiles,
    okToReplace: okToReplace,
    isDirty: isDirty, docName: docName, homeShown: homeShown, showHome: showHome, hideHome: hideHome,
    /* the recent files, newest first, for the phone's home (js/phone.js) */
    recent: function () { return recentRecs.slice(); }, openRecent: openRecent,
    forgetRecent: async function (i) {
      const r = recentRecs[i];
      if (r) { try { await idbRun('readwrite', function (st) { st.delete(r.key); }); } catch (err) {} }
      renderRecent();
    },
    /* the file picker, then tool t (as the home screen's tool cards) on what was picked */
    pickFile: pickNew, runTool: runTool, shareCopy: shareCopy,
    /* the zoom, for the status bar (js/skin.js): read it, or glide to one */
    zoom: function () { return glideTarget(); }, zoomTo: function (v, x, y) { zoomGlide(v, x, y); },
    /* two pages side by side: on now, set it, how far Next goes */
    spread: function () { return spreadOn(); }, setSpread: setSpread, pageStep: pageStep,
    setCover: setCover, pairStart: pairStart, setThumbMarks: setThumbMarks,
    /* for the page menu (js/pagemenu.js) */
    fitPage: function () { S.fit = 'page'; relayout(); }, print: function () { return printDoc(); },
    /* the system's print dialog, and a PDF printed with it */
    printSystem: printSystem, printFrame: printFrame,
    /* a phone puts the tool down once a shape is drawn, the new one selected */
    endToolOn: endToolOn,
    deleteSelected: deleteSelected, duplicateSelected: duplicateSelected, frontSelected: frontSelected,
    copySelected: copySelected, pasteMarks: pasteMarks,
    /* the pasteboard, and Save (for the tests and modules) */
    setBoard: setBoard, board: function () { return S.board; },
    saveDoc: saveDoc, quickSave: quickSave, openSaveDialog: openSaveDialog,
    stackSelected: stackSelected, NOT_SELECTABLE: NOT_SELECTABLE, turnSelection: turnSelection, scaleGroup: scaleGroup,
    /* for Align and Pathfinder (js/arrange.js) */
    visBox: visBox, moveShape: moveShape, copyShape: copyShape, markBox: markBox,
    /* for the Rotate tool (js/rotate.js) */
    turnsByEnds: turnsByEnds, unionBox: unionBox,
    /* the smart guides' lines, for lining a point up while drawing (js/draw.js) */
    showSmartGuide: showSmartGuide, hideSmartGuide: hideSmartGuide,
    /* for gradients (js/gradient.js) and every closed shape's renderer */
    paintFill: paintFill, gradCss: gradCss, closedShape: closedShape, selShape: selShape,
    ZOOM_MIN: ZOOM_MIN,
    /* the document put away (its tab closed): back to the home screen */
    closeDocument: function () { hardReset(); updateMeta(); showHome(); },
    hasDoc: function () { return !!S.items.length; },
    /* the whole document as it stands — pages, turns, crops, marks, pins —
       with its files' bytes, for a tab moved to a window of its own
       (js/tabs.js); importSession opens it there, editable as it was */
    exportSession: function () {
      /* as an editable PDF carries it (layers, form values, the workspace),
         and what Save does next: the kind of file, where it goes */
      const d = projectData(), byId = {};
      d.file = { kind: S.fileKind, target: S.target ? Object.assign({}, S.target) : null };
      S.sources.forEach(function (src) { byId[src.id] = src; });
      d.sources.forEach(function (src) {
        const s = byId[src.id];
        /* a file read as needed goes as where it is: the new window opens it again */
        if (s.lazy && s.path) src.range = { path: s.path, size: s.lazy.size };
        else src.bytes = s.bytes;
      });
      return d;
    },
    importSession: function (d) { return openProject(d, true); },
    /* its work lives elsewhere now: nothing here to offer back after a crash */
    forgetSession: function () { return clearRecovery(); }
  });
  /* read afresh each time: it depends on the document open */
  Object.defineProperty(EXT, 'ZOOM_MAX', { get: zoomMax, configurable: true });
  EXT.emit('ready');
})();
