/* Add Dots PDF — Photo
   --------------------
   Photo editing for a picture on the page, as Photoshop's Properties panel
   and Camera Raw lay it out, in a section of its own ("Photo") in the
   right-hand Properties panel, shown while one picture is selected.

   Nothing is ever done to the picture itself. An image mark (js/insert.js:
   { t: 'image', url, a, b, … }) keeps the picture it was placed with in
   `url`, untouched, and the edits as settings beside it:

     ph: {
       adj:    { ex, br, ct, hi, sh, wh, bl, sat, hue, temp, tint, sharp, blur }
               (−100…100; hue −180…180; sharp and blur 0…100; 0 = as it was)
       filter: 'gray' | 'sepia' | 'bw'     bwT: the black & white threshold
       crop:   { x, y, w, h }              fractions of the picture
       rot:    0 | 90 | 180 | 270          fh, fv: flipped across, down
       rs:     the long side in pixels, resampled to (none: its own)
       rmbg:   background removal, its tolerance 1…100 (none: off)
       mask:   'round' | 'ellipse'         mr: the round corner, % of the short side
     }

   From those, render() makes the picture as edited (crop, turn and flip,
   then background removal, the light and colour adjustments, the filter,
   blur and sharpening, the mask), and that copy is kept on the mark as
   `rend` (with `rk`, the settings it was made from). The page draws `rend`
   (insert.js), the saved PDF embeds it (engine painters/insert.ts), and the
   editable PDF carries `url`, `ph` and `rend` alike, so every edit can be
   changed or taken back after reopening. "Original image" takes `ph` away,
   and the picture is again exactly the one placed.

   While a slider moves, a small copy (PREVIEW px on its long side) is drawn
   live; on letting go the full-size one is made, at the picture's own
   resolution. Each change is one undo step (core's snapshot), Undo and
   Redo bring back the settings and the copy made from them. */
/* global FileReaderSync */
(function () {
  'use strict';

  /* this same file is the worker that makes the full-size copies (below):
     there it has no page, only the picture work */
  const IN_WORKER = typeof window === 'undefined';
  const X = IN_WORKER ? null : window.ADDPDF;
  const SELF_URL = !IN_WORKER && document.currentScript ? document.currentScript.src : 'js/photo.js';

  const PREVIEW = 1000;       /* px, the live copy's long side */
  const MAX_SIDE = 8192;      /* px, the most a canvas is trusted with */
  const KEY_PRESETS = 'adpdf.photoPresets';

  /* ---------------- the settings ---------------- */

  const ADJ = [
    /* key, label, min, max, group */
    ['ex', 'Exposure', -100, 100, 'light'],
    ['br', 'Brightness', -100, 100, 'light'],
    ['ct', 'Contrast', -100, 100, 'light'],
    ['hi', 'Highlights', -100, 100, 'light'],
    ['sh', 'Shadows', -100, 100, 'light'],
    ['wh', 'Whites', -100, 100, 'light'],
    ['bl', 'Blacks', -100, 100, 'light'],
    ['temp', 'Temperature', -100, 100, 'colour'],
    ['tint', 'Tint', -100, 100, 'colour'],
    ['sat', 'Saturation', -100, 100, 'colour'],
    ['hue', 'Hue', -180, 180, 'colour'],
    ['sharp', 'Sharpness', 0, 100, 'detail'],
    ['blur', 'Blur', 0, 100, 'detail']
  ];
  const ADJ_KEYS = ADJ.map(function (a) { return a[0]; });
  const RANGE = {};
  ADJ.forEach(function (a) { RANGE[a[0]] = [a[2], a[3]]; });
  const FILTERS = ['gray', 'sepia', 'bw'];
  const PRESETS = [
    { name: 'Vivid', adj: { sat: 35, ct: 15, sh: 10 } },
    { name: 'Warm', adj: { temp: 30, sat: 8 } },
    { name: 'Cool', adj: { temp: -30, tint: -5 } },
    { name: 'Fade', adj: { ct: -25, bl: 30, sat: -20 } },
    { name: 'Dramatic', adj: { ct: 40, hi: -30, sh: 30, sat: -10, sharp: 25 } },
    { name: 'Vintage', adj: { ct: -10, bl: 20, temp: 10 }, filter: 'sepia' },
    { name: 'Noir', adj: { ct: 35, sharp: 20 }, filter: 'gray' }
  ];

  const num = function (v, lo, hi, d) {
    const n = Number(v);
    return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
  };
  /* A photo's settings, from anywhere (a project file, a preset): only
     what is known, in range; null when it all comes to nothing. */
  function clean(ph) {
    if (!ph || typeof ph !== 'object') return null;
    const o = {};
    const adj = {};
    if (ph.adj && typeof ph.adj === 'object') {
      ADJ_KEYS.forEach(function (k) {
        const v = num(ph.adj[k], RANGE[k][0], RANGE[k][1], 0);
        if (v) adj[k] = Math.round(v);
      });
    }
    if (Object.keys(adj).length) o.adj = adj;
    if (FILTERS.indexOf(ph.filter) >= 0) o.filter = ph.filter;
    if (o.filter === 'bw' && ph.bwT != null && +ph.bwT !== 50) o.bwT = Math.round(num(ph.bwT, 1, 99, 50));
    const c = ph.crop;
    if (c && typeof c === 'object') {
      const x = num(c.x, 0, 1, 0), y = num(c.y, 0, 1, 0);
      const w = num(c.w, 0.001, 1 - x, 1 - x), h = num(c.h, 0.001, 1 - y, 1 - y);
      if (x > 1e-6 || y > 1e-6 || w < 1 - 1e-6 || h < 1 - 1e-6) o.crop = { x: x, y: y, w: w, h: h };
    }
    const rot = ((Math.round(num(ph.rot, -3600, 3600, 0) / 90) * 90) % 360 + 360) % 360;
    if (rot) o.rot = rot;
    if (ph.fh) o.fh = true;
    if (ph.fv) o.fv = true;
    if (ph.rs != null && +ph.rs > 0) o.rs = Math.round(num(ph.rs, 16, MAX_SIDE, MAX_SIDE));
    if (ph.rmbg != null && +ph.rmbg > 0) o.rmbg = Math.round(num(ph.rmbg, 1, 100, 25));
    /* pixels deleted (js/pxsel.js): masks over the picture placed, each a
       PNG as big as it, opaque where its pixels are taken away */
    if (Array.isArray(ph.erase)) {
      const er = ph.erase.filter(function (u) { return typeof u === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(u); }).slice(0, 40);
      if (er.length) o.erase = er;
    }
    /* edits on the pixels of a selection (js/pxsel.js), in order: each with
       its mask (a PNG as big as the picture, opaque where it applies, soft
       at a feathered edge) — fill with a colour, erase, or blur */
    if (Array.isArray(ph.ops)) {
      const ops = ph.ops.map(function (q) {
        if (!q || typeof q.m !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(q.m)) return null;
        if (q.k === 'erase') return { k: 'erase', m: q.m };
        if (q.k === 'fill' && typeof q.c === 'string' && /^#[0-9a-f]{6}$/i.test(q.c)) {
          const a = num(q.a, 0.01, 1, 1);
          return a < 1 ? { k: 'fill', m: q.m, c: q.c.toUpperCase(), a: Math.round(a * 100) / 100 } : { k: 'fill', m: q.m, c: q.c.toUpperCase() };
        }
        if (q.k === 'blur') return { k: 'blur', m: q.m, r: Math.round(num(q.r, 0.5, 250, 4) * 10) / 10 };
        return null;
      }).filter(Boolean).slice(0, 60);
      if (ops.length) o.ops = ops;
    }
    if (ph.mask === 'round' || ph.mask === 'ellipse') {
      o.mask = ph.mask;
      if (ph.mask === 'round') o.mr = Math.round(num(ph.mr, 1, 50, 12));
    }
    return Object.keys(o).length ? o : null;
  }
  const keyOf = function (ph) { return ph ? JSON.stringify(ph) : ''; };

  /* ---------------- pictures ---------------- */

  const loaded = new Map();     /* url -> Promise<HTMLImageElement> */
  function loadImage(url) {
    let p = loaded.get(url);
    if (!p) {
      p = new Promise(function (res, rej) {
        const im = new Image();
        im.onload = function () { res(im); };
        im.onerror = function () { rej(new Error('picture could not be read')); };
        im.src = url;
      });
      p.catch(function () { loaded.delete(url); });
      loaded.set(url, p);
      /* a few at most: they are whole pictures */
      if (loaded.size > 12) loaded.delete(loaded.keys().next().value);
    }
    return p;
  }

  /* the picture and the masks of its deleted pixels, loaded */
  function loadAll(url, ph) {
    const er = (ph && ph.erase) || [], ops = (ph && ph.ops) || [];
    return Promise.all([loadImage(url)].concat(er.map(loadImage), ops.map(function (q) { return loadImage(q.m); })))
      .then(function (got) {
        return { img: got[0], ld: { erase: got.slice(1, 1 + er.length),
          ops: ops.map(function (q, i) { return Object.assign({}, q, { mi: got[1 + er.length + i] }); }) } };
      });
  }

  /* the picture's size after the crop and the turn, before any resampling */
  function geomSize(ph, W, H) {
    const c = (ph && ph.crop) || { x: 0, y: 0, w: 1, h: 1 };
    const cw = Math.max(1, Math.round(c.w * W)), ch = Math.max(1, Math.round(c.h * H));
    const turned = ph && (ph.rot === 90 || ph.rot === 270);
    return turned ? [ch, cw] : [cw, ch];
  }

  function canvas(w, h) {
    if (IN_WORKER) return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  /* three box blurs, near enough a Gaussian of that radius, on RGBA (the
     first `chans` channels): a running sum along each row, then each
     column, one channel at a time */
  function blurPlane(p, w, h, r) {
    const t = new Float32Array(p.length), win = r * 2 + 1;
    for (let k = 0; k < 3; k++) {
      for (let y = 0; y < h; y++) {
        const o = y * w;
        let acc = p[o] * (r + 1);
        for (let i = 1; i <= r; i++) acc += p[o + (i < w ? i : w - 1)];
        for (let x = 0; x < w; x++) {
          t[o + x] = acc / win;
          const add = x + r + 1, sub = x - r;
          acc += p[o + (add < w ? add : w - 1)] - p[o + (sub > 0 ? sub : 0)];
        }
      }
      for (let x = 0; x < w; x++) {
        let acc = t[x] * (r + 1);
        for (let i = 1; i <= r; i++) acc += t[(i < h ? i : h - 1) * w + x];
        for (let y = 0; y < h; y++) {
          p[y * w + x] = acc / win;
          const add = y + r + 1, sub = y - r;
          acc += t[(add < h ? add : h - 1) * w + x] - t[(sub > 0 ? sub : 0) * w + x];
        }
      }
    }
    return p;
  }
  function boxBlur(src, w, h, r, chans) {
    const n = w * h, out = new Float32Array(n * 4);
    for (let c = 0; c < chans; c++) {
      const p = new Float32Array(n);
      for (let i = 0; i < n; i++) p[i] = src[i * 4 + c];
      if (r >= 1) blurPlane(p, w, h, r);
      for (let i = 0; i < n; i++) out[i * 4 + c] = p[i];
    }
    return out;
  }

  /* the background: whatever reaches the picture's edge in a colour close
     to the edge's own, filled in from the edges, as a magic wand on each
     side would take it; 0 where it is, 1 for the subject */
  function backgroundMask(d, w, h, tol) {
    const n = w * h;
    /* the background's colour: the one most of the edge has (a sky above
       a field: the sky), the mean of the pixels near it */
    const bins = new Map();
    const take = function (i) {
      const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      const k = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
      const e = bins.get(k);
      if (e) { e[0]++; e[1] += r; e[2] += g; e[3] += b; } else bins.set(k, [1, r, g, b]);
    };
    for (let x = 0; x < w; x++) { take(x); take((h - 1) * w + x); }
    for (let y = 1; y < h - 1; y++) { take(y * w); take(y * w + w - 1); }
    let top = null;
    bins.forEach(function (e) { if (!top || e[0] > top[0]) top = e; });
    const mr = top[1] / top[0], mg = top[2] / top[0], mb = top[3] / top[0];
    const thr = Math.pow(tol / 100 * 200, 2);
    /* which pixels are near the background's colour, once */
    const near = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const dr = d[j] - mr, dg = d[j + 1] - mg, db = d[j + 2] - mb;
      near[i] = dr * dr + dg * dg + db * db <= thr ? 1 : 0;
    }
    const bg = new Uint8Array(n);
    const q = new Int32Array(n);
    let qh = 0, qt = 0;
    const push = function (i) { if (!bg[i] && near[i]) { bg[i] = 1; q[qt++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (qh < qt) {
      const i = q[qh++], x = i % w, y = (i - x) / w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (y > 0) push(i - w);
      if (y < h - 1) push(i + w);
    }
    /* a soft edge, a pixel or two wide, so it does not look cut out with scissors */
    const m = new Float32Array(n);
    for (let i = 0; i < n; i++) m[i] = bg[i] ? 0 : 1;
    blurPlane(m, w, h, Math.max(1, Math.round(Math.max(w, h) / 1200)));
    for (let i = 0; i < n; i++) {
      const v = m[i] * 1.4 - 0.2;
      m[i] = v <= 0 ? 0 : v >= 1 ? 1 : v;
    }
    return m;
  }

  /* the light and colour of every pixel, in place (RGBA, 0…255) */
  function adjust(d, ph) {
    const a = (ph && ph.adj) || {};
    const v = function (k) { return a[k] || 0; };
    /* per channel, through one table: exposure (±2 stops), brightness (a
       gamma on the mid tones), contrast round the middle, and the white
       and black points (Whites and Blacks) */
    const ex = Math.pow(2, v('ex') / 50);
    const gam = Math.pow(2, -v('br') / 100);
    const ct = v('ct') >= 0 ? 1 + v('ct') / 100 * 1.5 : 1 + v('ct') / 100;
    const wp = 1 - v('wh') / 100 * 0.3, bp = -v('bl') / 100 * 0.3;
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      let x = i / 255 * ex;
      x = x <= 0 ? 0 : Math.pow(Math.min(x, 4), gam);
      x = (x - 0.5) * ct + 0.5;
      x = (x - bp) / (wp - bp);
      lut[i] = x;
    }
    const hiA = v('hi') / 100, shA = v('sh') / 100;
    const sat = 1 + v('sat') / 100;
    const temp = v('temp') / 100 * 0.18, tint = v('tint') / 100 * 0.12;
    const h = v('hue') * Math.PI / 180, cs = Math.cos(h), sn = Math.sin(h);
    const hueM = h ? [
      0.213 + cs * 0.787 - sn * 0.213, 0.715 - cs * 0.715 - sn * 0.715, 0.072 - cs * 0.072 + sn * 0.928,
      0.213 - cs * 0.213 + sn * 0.143, 0.715 + cs * 0.285 + sn * 0.140, 0.072 - cs * 0.072 - sn * 0.283,
      0.213 - cs * 0.213 - sn * 0.787, 0.715 - cs * 0.715 + sn * 0.715, 0.072 + cs * 0.928 + sn * 0.072
    ] : null;
    const f = ph && ph.filter;
    const bwT = ((ph && ph.bwT) || 50) / 100;
    const clamp8 = function (x) { return x <= 0 ? 0 : x >= 1 ? 255 : Math.round(x * 255); };
    const idx = function (x) { return x <= 0 ? 0 : x >= 1 ? 255 : (x * 255 + 0.5) | 0; };
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
      /* white balance first, as a raw converter does */
      if (temp || tint) {
        r += temp + tint * 0.5; b -= temp - tint * 0.5; g -= tint;
      }
      r = lut[idx(r)]; g = lut[idx(g)]; b = lut[idx(b)];
      if (hiA || shA) {
        const L = Math.max(0, Math.min(1, 0.2126 * r + 0.7152 * g + 0.0722 * b));
        const dl = shA * 0.5 * Math.pow(1 - L, 2) * (1 - L * 0.5) + hiA * 0.5 * Math.pow(L, 2) * (0.5 + L * 0.5);
        r += dl; g += dl; b += dl;
      }
      if (sat !== 1) {
        const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = L + (r - L) * sat; g = L + (g - L) * sat; b = L + (b - L) * sat;
      }
      if (hueM) {
        const r2 = hueM[0] * r + hueM[1] * g + hueM[2] * b;
        const g2 = hueM[3] * r + hueM[4] * g + hueM[5] * b;
        const b2 = hueM[6] * r + hueM[7] * g + hueM[8] * b;
        r = r2; g = g2; b = b2;
      }
      if (f === 'gray' || f === 'bw') {
        let L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (f === 'bw') L = L >= bwT ? 1 : 0;
        r = g = b = L;
      } else if (f === 'sepia') {
        const r2 = 0.393 * r + 0.769 * g + 0.189 * b;
        const g2 = 0.349 * r + 0.686 * g + 0.168 * b;
        const b2 = 0.272 * r + 0.534 * g + 0.131 * b;
        r = r2; g = g2; b = b2;
      }
      d[i] = clamp8(r); d[i + 1] = clamp8(g); d[i + 2] = clamp8(b);
    }
  }

  /* the outline a mask keeps: a rounded rectangle or an ellipse */
  function maskPath(ctx, ph, w, h) {
    ctx.beginPath();
    if (ph.mask === 'ellipse') {
      ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      return;
    }
    const r = Math.min(w, h) * (ph.mr || 12) / 100;
    ctx.moveTo(r, 0); ctx.lineTo(w - r, 0); ctx.arcTo(w, 0, w, r, r);
    ctx.lineTo(w, h - r); ctx.arcTo(w, h, w - r, h, r);
    ctx.lineTo(r, h); ctx.arcTo(0, h, 0, h - r, r);
    ctx.lineTo(0, r); ctx.arcTo(0, 0, r, 0, r);
    ctx.closePath();
  }

  /**
   * The picture as edited: a canvas. `max` caps its long side (the live
   * copy); without it the picture keeps its own resolution (or `rs`).
   */
  /**
   * The crop, turn and flip alone, of a picture (or of anything as big as
   * it: a selection's mask, js/pxsel.js), at the size render() makes it.
   * `size`, when given, is the [w, h] wanted instead.
   */
  function geomCanvas(img, ph, max, size) {
    ph = ph || {};
    const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
    const c = ph.crop || { x: 0, y: 0, w: 1, h: 1 };
    const sx = Math.round(c.x * W), sy = Math.round(c.y * H);
    const sw = Math.max(1, Math.round(c.w * W)), sh = Math.max(1, Math.round(c.h * H));
    const g = geomSize(ph, W, H);
    let k = 1;
    const long = Math.max(g[0], g[1]);
    if (ph.rs && ph.rs < long) k = ph.rs / long;
    if (max && long * k > max) k = max / long;
    if (long * k > MAX_SIDE) k = MAX_SIDE / long;
    const ow = size ? size[0] : Math.max(1, Math.round(g[0] * k)), oh = size ? size[1] : Math.max(1, Math.round(g[1] * k));
    const cv = canvas(ow, oh);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.save();
    ctx.translate(ow / 2, oh / 2);
    if (ph.rot) ctx.rotate(ph.rot * Math.PI / 180);
    ctx.scale(ph.fh ? -1 : 1, ph.fv ? -1 : 1);
    const turned = ph.rot === 90 || ph.rot === 270;
    const dw = turned ? oh : ow, dh = turned ? ow : oh;
    ctx.drawImage(img, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
    return cv;
  }

  /* one edit of ph.ops on the picture (a canvas W × H), through its mask
     (q.mi, loaded): a colour laid on, pixels taken away, or blurred */
  function pixelOp(src, q, W, H) {
    const sc = src.getContext('2d');
    if (!q.mi) return;
    if (q.k === 'erase') {
      sc.globalCompositeOperation = 'destination-out';
      sc.drawImage(q.mi, 0, 0, W, H);
      sc.globalCompositeOperation = 'source-over';
      return;
    }
    const tmp = canvas(W, H), tc = tmp.getContext('2d');
    if (q.k === 'fill') {
      tc.fillStyle = q.c;
      tc.fillRect(0, 0, W, H);
    } else if (q.k === 'blur') {
      tc.filter = 'blur(' + q.r + 'px)';
      tc.drawImage(src, 0, 0);
      tc.filter = 'none';
    } else return;
    tc.globalCompositeOperation = 'destination-in';
    tc.drawImage(q.mi, 0, 0, W, H);
    sc.globalAlpha = q.k === 'fill' && q.a != null ? q.a : 1;
    sc.drawImage(tmp, 0, 0);
    sc.globalAlpha = 1;
  }

  /**
   * The picture as edited: a canvas. `max` caps its long side (the live
   * copy); without it the picture keeps its own resolution (or `rs`).
   * `ld`: the masks of ph.erase and ph.ops, loaded ({ erase, ops }).
   */
  function render(img, ph, max, ld) {
    ph = ph || {};
    /* back then: render(img, ph, max, [erase masks]) */
    if (Array.isArray(ld)) ld = { erase: ld, ops: [] };
    const erase = (ld && ld.erase) || [], ops = (ld && ld.ops) || [];
    /* the edits on the pixels first, on the picture placed: the masks are as big as it */
    if (erase.length || ops.length) {
      const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
      const src = canvas(W, H), sc = src.getContext('2d');
      sc.drawImage(img, 0, 0);
      sc.globalCompositeOperation = 'destination-out';
      erase.forEach(function (m) { sc.drawImage(m, 0, 0, W, H); });
      sc.globalCompositeOperation = 'source-over';
      ops.forEach(function (q) { pixelOp(src, q, W, H); });
      img = src;
    }
    const cv = geomCanvas(img, ph, max);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const ow = cv.width, oh = cv.height;

    const adj = ph.adj || {};
    const tone = Object.keys(adj).some(function (x) { return x !== 'sharp' && x !== 'blur'; }) || ph.filter;
    if (tone || ph.rmbg || adj.sharp || adj.blur) {
      const id = ctx.getImageData(0, 0, ow, oh);
      const d = id.data;
      /* the background is found in the picture's own colours */
      const keep = ph.rmbg ? backgroundMask(d, ow, oh, ph.rmbg) : null;
      if (tone) adjust(d, ph);
      /* blur and sharpening, sized to the picture so the live copy and the
         full one look alike */
      if (adj.blur || adj.sharp) {
        const lng = Math.max(ow, oh);
        if (adj.blur) {
          const r = Math.max(1, Math.round(adj.blur / 100 * 0.02 * lng));
          const out = boxBlur(d, ow, oh, r, 3);
          for (let i = 0; i < d.length; i += 4) { d[i] = out[i]; d[i + 1] = out[i + 1]; d[i + 2] = out[i + 2]; }
        }
        if (adj.sharp) {
          const r = Math.max(1, Math.round(lng / 1500));
          const soft = boxBlur(d, ow, oh, r, 3);
          const amt = adj.sharp / 100 * 1.6;
          for (let i = 0; i < d.length; i += 4) {
            for (let ch = 0; ch < 3; ch++) {
              const x = d[i + ch] + (d[i + ch] - soft[i + ch]) * amt;
              d[i + ch] = x < 0 ? 0 : x > 255 ? 255 : x;
            }
          }
        }
      }
      if (keep) for (let i = 0; i < keep.length; i++) d[i * 4 + 3] = Math.round(d[i * 4 + 3] * keep[i]);
      ctx.putImageData(id, 0, 0);
    }
    if (!ph.mask) return cv;
    const out = canvas(ow, oh);
    const o = out.getContext('2d');
    maskPath(o, ph, ow, oh);
    o.clip();
    o.drawImage(cv, 0, 0);
    return out;
  }

  /* PNG where the edit leaves see-through parts (a mask, the background
     taken away) or the picture was a PNG; else a JPEG at high quality */
  function encode(cv, ph, url) {
    return alphaOf(ph, url) ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.95);
  }

  /* ---------------- the worker ---------------- */

  const alphaOf = function (ph, url) {
    return !!(ph && (ph.mask || ph.rmbg || ph.erase || (ph.ops && ph.ops.some(function (q) { return q.k === 'erase'; })))) ||
      !/^data:image\/jpe?g/i.test(url);
  };
  if (IN_WORKER) {
    /* { id, url, ph } in, { id, url } (the copy, as picture data) out */
    self.onmessage = function (e) {
      const m = e.data || {};
      const bitmap = function (u) { return fetch(u).then(function (r) { return r.blob(); }).then(function (b) { return createImageBitmap(b); }); };
      const ph0 = m.ph || {}, er = ph0.erase || [], ops = ph0.ops || [];
      Promise.all([bitmap(m.url)].concat(er.map(bitmap), ops.map(function (q) { return bitmap(q.m); })))
        .then(function (bmps) {
          const ld = { erase: bmps.slice(1, 1 + er.length), ops: ops.map(function (q, i) { return Object.assign({}, q, { mi: bmps[1 + er.length + i] }); }) };
          const cv = render(bmps[0], m.ph, 0, ld);
          bmps.forEach(function (b) { b.close(); });
          const png = alphaOf(m.ph, m.url);
          return cv.convertToBlob(png ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.95 });
        })
        .then(function (blob) { self.postMessage({ id: m.id, url: new FileReaderSync().readAsDataURL(blob) }); })
        .catch(function (err) { self.postMessage({ id: m.id, error: String((err && err.message) || err) }); });
    };
    return;
  }
  if (!X) { console.error('[photo] core bridge missing'); return; }

  /* The full-size copy, made off the page so it does not stop while a big
     picture is worked on; on the page itself where no worker can be had */
  let worker = null, workerOk = typeof Worker === 'function' && typeof OffscreenCanvas === 'function' &&
    typeof createImageBitmap === 'function';
  let jobSeq = 0;
  const jobs = new Map();
  function fullCopy(url, ph) {
    if (workerOk && !worker) {
      try {
        worker = new Worker(SELF_URL);
        worker.onmessage = function (e) {
          const j = jobs.get(e.data.id);
          if (!j) return;
          jobs.delete(e.data.id);
          if (e.data.error) j.fallback(); else j.res(e.data.url);
        };
        worker.onerror = function () {
          /* no worker after all: every job left is made here */
          workerOk = false; worker = null;
          jobs.forEach(function (j) { j.fallback(); });
          jobs.clear();
        };
      } catch (e) { workerOk = false; worker = null; }
    }
    const here = function () {
      return loadAll(url, ph).then(function (got) { return encode(render(got.img, ph, 0, got.ld), ph, url); });
    };
    if (!worker) return here();
    return new Promise(function (res, rej) {
      const id = ++jobSeq;
      jobs.set(id, { res: res, fallback: function () { here().then(res, rej); } });
      worker.postMessage({ id: id, url: url, ph: ph });
    });
  }

  /* ---------------- the copies on the page ---------------- */

  const live = new WeakMap();      /* mark -> its live copy (data URL) while a slider moves */
  const sliding = new WeakSet();   /* marks whose slider is moving: no full copy until it stops */
  const pending = new Map();       /* mark -> Promise of its full copy */

  /* what the page draws for a picture (insert.js) */
  function href(s) {
    const pv = live.get(s);
    if (pv) return pv;
    if (sliding.has(s)) return s.rend || s.url;
    if (!s.ph) return s.url;
    if (s.rend && s.rk === keyOf(s.ph)) return s.rend;
    /* settings with no copy made from them yet (undone, opened, or still
       being made): it is made, and meanwhile the last one shows */
    ensure(s);
    return s.rend || s.url;
  }
  function itemOf(s) {
    const items = X.S.items;
    for (let i = 0; i < items.length; i++) if (items[i].shapes.indexOf(s) >= 0) return items[i];
    return null;
  }
  function redraw(s) {
    const it = itemOf(s);
    if (!it) return;
    X.drawShapes(it);
    X.drawThumb(it);
  }

  /* the full copy, made from the settings the mark has now */
  function ensure(s) {
    if (!s.ph) {
      if (s.rend) { delete s.rend; delete s.rk; }
      return Promise.resolve();
    }
    const k = keyOf(s.ph);
    if (s.rend && s.rk === k) return Promise.resolve();
    const was = pending.get(s);
    if (was && was.k === k) return was.p;
    const ph = s.ph;
    const p = fullCopy(s.url, ph).then(function (url) {
      if (s.ph !== ph) return;
      s.rend = url; s.rk = k;
      if (!sliding.has(s)) live.delete(s);
      redraw(s);
      X.updateMeta();
      if (sel() === s && X.syncPhoto) X.syncPhoto();
    }).catch(function (e) {
      console.error('[photo]', e);
      X.toast('The picture could not be edited');
    }).then(function () {
      if (pending.get(s) && pending.get(s).p === p) pending.delete(s);
    });
    pending.set(s, { k: k, p: p });
    return p;
  }

  /* the live copy, small, while a slider is moving: one a frame at most */
  let frame = 0;
  function preview(s) {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      const ph = s.ph;
      loadAll(s.url, ph).then(function (got) {
        if (s.ph !== ph) { preview(s); return; }
        const cv = render(got.img, ph, PREVIEW, got.ld);
        live.set(s, alphaOf(ph, s.url) ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.85));
        const it = itemOf(s);
        if (it) X.drawShapes(it);
      }).catch(function () {});
    });
  }

  /* every picture saved from what it is now: copies still being made are
     waited for, missing ones made (core's buildPdf runs these first) */
  X.beforeSave.push(function () {
    const all = [];
    X.S.items.forEach(function (it) {
      (it.shapes || []).forEach(function (s) { if (s && s.t === 'image') all.push(ensure(s)); });
    });
    return Promise.all(all);
  });

  /* ---------------- changing a picture ---------------- */

  function sel() {
    const S = X.S;
    if (!S.sel || !S.sel.it || X.selList().length !== 1) return null;
    const s = S.sel.it.shapes[S.sel.i];
    return s && s.t === 'image' && !s.locked && s.url ? s : null;
  }
  function boxOf(s) {
    const x1 = Math.min(s.a[0], s.b[0]), x2 = Math.max(s.a[0], s.b[0]);
    const y1 = Math.min(s.a[1], s.b[1]), y2 = Math.max(s.a[1], s.b[1]);
    return { cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, w: x2 - x1, h: y2 - y1 };
  }
  function setBox(s, cx, cy, w, h) {
    s.a = [cx - w / 2, cy - h / 2];
    s.b = [cx + w / 2, cy + h / 2];
  }

  /* New settings for the picture, as one undo step unless `noSnap` (a
     slider's later moves). The box keeps the picture at the scale it
     shows: a crop makes it smaller, a turn swaps its sides. */
  function apply(s, next, opts) {
    opts = opts || {};
    next = clean(next);
    const before = s.ph || null;
    if (keyOf(next) === keyOf(before) && !opts.force) return false;
    if (!opts.noSnap) X.snapshot();
    const n = loadedSize(s);
    if (n) {
      const g0 = geomSize(before, n.w, n.h), g1 = geomSize(next, n.w, n.h);
      if (g0[0] !== g1[0] || g0[1] !== g1[1]) {
        const bx = boxOf(s);
        const turned = ((before && before.rot) || 0) % 180 !== ((next && next.rot) || 0) % 180;
        if (turned && !sameCrop(before, next)) {
          /* turned and cropped at once: not a case the panel makes */
          setBox(s, bx.cx, bx.cy, bx.w * g1[0] / g0[0], bx.h * g1[1] / g0[1]);
        } else if (turned) {
          setBox(s, bx.cx, bx.cy, bx.h, bx.w);
        } else {
          setBox(s, bx.cx, bx.cy, bx.w * g1[0] / g0[0], bx.h * g1[1] / g0[1]);
        }
      }
    }
    if (next) s.ph = next; else { delete s.ph; delete s.rend; delete s.rk; }
    if (opts.live) { sliding.add(s); preview(s); }
    else { sliding.delete(s); live.delete(s); ensure(s); }
    redraw(s);
    X.updateMeta();
    return true;
  }
  const sameCrop = function (p, q) { return JSON.stringify((p && p.crop) || null) === JSON.stringify((q && q.crop) || null); };
  const sizes = new Map();          /* url -> {w, h} */
  function loadedSize(s) { return sizes.get(s.url) || null; }
  function knowSize(s) {
    if (sizes.has(s.url)) return Promise.resolve(sizes.get(s.url));
    return loadImage(s.url).then(function (im) {
      const n = { w: im.naturalWidth, h: im.naturalHeight };
      sizes.set(s.url, n);
      return n;
    });
  }
  const copy = function (ph) { return JSON.parse(JSON.stringify(ph || {})); };

  /* ---------------- presets ---------------- */

  function userPresets() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY_PRESETS) || '[]');
      return Array.isArray(v) ? v.filter(function (p) { return p && typeof p.name === 'string'; }) : [];
    } catch (e) { return []; }
  }
  function saveUserPresets(list) {
    try { localStorage.setItem(KEY_PRESETS, JSON.stringify(list)); } catch (e) { X.toast('Presets cannot be kept in this browser'); }
  }
  /* a preset's look laid over the picture: its adjustments and filter in
     place of the ones it had; the crop, turn, mask and the rest stay */
  function withPreset(ph, p) {
    const o = copy(ph);
    o.adj = Object.assign({}, p.adj || {});
    delete o.filter; delete o.bwT;
    if (p.filter) o.filter = p.filter;
    if (p.bwT) o.bwT = p.bwT;
    return o;
  }

  /* for the tests, and anything else that wants the same pictures */
  window.ADDPHOTO = { blurPlane: blurPlane, render: render, geomCanvas: geomCanvas, loadImage: loadImage, loadAll: loadAll, clean: clean, keyOf: keyOf, geomSize: geomSize, PRESETS: PRESETS, href: href, ensure: ensure };

  /* ================= the Photo section ================= */

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    const pop = $('markPop');
    if (!pop) return;
    X.photo = { href: href, ensure: ensure, clean: clean, apply: apply, sel: sel, knowSize: knowSize };
    /* the crop is Photo's now: the Image section's own button goes */
    const imgSec = X.markPop && X.markPop.image && X.markPop.image.el;
    const oldCrop = (imgSec && imgSec.querySelector('#mpCropImg')) || $('mpCropImg');
    if (oldCrop) oldCrop.style.display = 'none';
    /* the page draws the picture as edited (insert.js) */
    X.photoHref = href;

    const svg = function (d) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + d + '</svg>'; };
    const ICON = {
      rotL: '<path d="M4 4v5h5"/><path d="M4.6 9A8 8 0 1 1 6 16.5"/>',
      rotR: '<path d="M20 4v5h-5"/><path d="M19.4 9A8 8 0 1 0 18 16.5"/>',
      flipH: '<path d="M12 3v18"/><path d="M9 6L3 18h6z"/><path d="M15 6l6 12h-6z" fill="currentColor" fill-opacity=".25"/>',
      flipV: '<path d="M3 12h18"/><path d="M6 9L18 3v6z"/><path d="M6 15l12 6v-6z" fill="currentColor" fill-opacity=".25"/>',
      crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>'
    };
    const slider = function (a) {
      return '<div class="phs" data-k="' + a[0] + '">' +
        '<label for="ph_' + a[0] + '" title="Double-click to set it back to 0">' + a[1] + '</label>' +
        '<input type="number" class="phn" id="phn_' + a[0] + '" min="' + a[2] + '" max="' + a[3] + '" step="1" value="0" aria-label="' + a[1] + ' value">' +
        '<input type="range" id="ph_' + a[0] + '" min="' + a[2] + '" max="' + a[3] + '" step="1" value="0">' +
        '</div>';
    };
    const group = function (id, title, inner, open) {
      return '<details class="phg" id="' + id + '"' + (open ? ' open' : '') + '><summary>' + title + '</summary><div class="phgb">' + inner + '</div></details>';
    };
    const sec = document.createElement('div');
    sec.className = 'mpphoto'; sec.id = 'mpPhoto'; sec.hidden = true;
    sec.innerHTML =
      '<div class="phtop">' +
        '<button type="button" class="btn ppb" id="phBefore" title="Hold to see the picture as it was placed">Before</button>' +
        '<button type="button" class="btn ppb" id="phReset" title="Every light, colour and detail setting back to 0, and no filter: the crop, turn and mask stay">Reset</button>' +
        '<button type="button" class="btn ppb" id="phOriginal" title="Original image: the picture exactly as it was placed, every edit taken away">Original</button>' +
      '</div>' +
      '<div class="phpre">' +
        '<select id="phPreset" aria-label="Preset"></select>' +
        '<button type="button" class="btn ppb" id="phPresetSave" title="Keep these adjustments and filter as a preset of your own">Save…</button>' +
        '<button type="button" class="btn ppb" id="phPresetDel" title="Delete this preset of your own" hidden>Delete</button>' +
      '</div>' +
      '<div class="phfil" role="group" aria-label="Filter">' +
        [['', 'None'], ['gray', 'Grayscale'], ['sepia', 'Sepia'], ['bw', 'Black & White'], ['@blur', 'Blur'], ['@sharp', 'Sharpen']].map(function (f) {
          return '<button type="button" class="phf" data-f="' + f[0] + '" aria-pressed="false">' + f[1] + '</button>';
        }).join('') +
      '</div>' +
      '<div class="phs" id="phBwRow" hidden><label for="ph_bwT">Threshold</label>' +
        '<input type="number" class="phn" id="phn_bwT" min="1" max="99" step="1" value="50" aria-label="Threshold value">' +
        '<input type="range" id="ph_bwT" min="1" max="99" step="1" value="50"></div>' +
      group('phgLight', 'Light', ADJ.filter(function (a) { return a[4] === 'light'; }).map(slider).join(''), true) +
      group('phgColour', 'Colour', ADJ.filter(function (a) { return a[4] === 'colour'; }).map(slider).join(''), true) +
      group('phgDetail', 'Detail', ADJ.filter(function (a) { return a[4] === 'detail'; }).map(slider).join(''), false) +
      group('phgImage', 'Image',
        '<div class="phrow">' +
          '<button type="button" class="btn ppb phi" id="phCrop" title="Crop: the picture is kept whole, and the crop can be changed or taken away">' + svg(ICON.crop) + '<span>Crop…</span></button>' +
          '<button type="button" class="btn ppb phi" id="phUncrop" hidden>Remove crop</button>' +
        '</div>' +
        '<div class="phrow">' +
          '<button type="button" class="btn ppb phic" id="phRotL" title="Rotate 90° to the left" aria-label="Rotate 90° to the left">' + svg(ICON.rotL) + '</button>' +
          '<button type="button" class="btn ppb phic" id="phRotR" title="Rotate 90° to the right" aria-label="Rotate 90° to the right">' + svg(ICON.rotR) + '</button>' +
          '<button type="button" class="btn ppb phic" id="phFlipH" title="Flip horizontal" aria-label="Flip horizontal" aria-pressed="false">' + svg(ICON.flipH) + '</button>' +
          '<button type="button" class="btn ppb phic" id="phFlipV" title="Flip vertical" aria-label="Flip vertical" aria-pressed="false">' + svg(ICON.flipV) + '</button>' +
        '</div>' +
        '<div class="pprow phres" title="Resample: the picture\'s pixels, fewer for a smaller file; its size on the page stays"><span>Pixels</span>' +
          '<span class="phwh"><input id="phResW" inputmode="numeric" autocomplete="off" aria-label="Width in pixels"> × <b id="phResH">—</b></span>' +
          '<button type="button" class="btn ppb" id="phResFull" title="Back to the picture\'s own pixels">Full</button></div>' +
        '<div class="phs" id="phOpRow"><label for="ph_op">Opacity</label>' +
          '<input type="number" class="phn" id="phn_op" min="0" max="100" step="1" value="100" aria-label="Opacity value">' +
          '<input type="range" id="ph_op" min="0" max="100" step="1" value="100"></div>',
        true) +
      group('phgMask', 'Background & Mask',
        '<label class="phchk" title="Takes away a plain background: whatever reaches the picture\'s edges in the edges\' colour"><input type="checkbox" id="phRmbg"> Remove background</label>' +
        '<div class="phs" id="phTolRow" hidden><label for="ph_tol">Tolerance</label>' +
          '<input type="number" class="phn" id="phn_tol" min="1" max="100" step="1" value="25" aria-label="Tolerance value">' +
          '<input type="range" id="ph_tol" min="1" max="100" step="1" value="25"></div>' +
        '<div class="pprow"><span>Mask</span><select id="phMask" aria-label="Mask: the shape the picture is clipped to">' +
          '<option value="">None</option><option value="round">Rounded corners</option><option value="ellipse">Ellipse</option></select></div>' +
        '<div class="phs" id="phMrRow" hidden><label for="ph_mr">Corner</label>' +
          '<input type="number" class="phn" id="phn_mr" min="1" max="50" step="1" value="12" aria-label="Corner radius value">' +
          '<input type="range" id="ph_mr" min="1" max="50" step="1" value="12"></div>',
        false);
    pop.appendChild(sec);

    /* ---- a slider: live while it moves, one undo step for the whole move ---- */
    let moving = null;        /* { s, key } while a slider is being dragged */
    function slide(key, value, done) {
      const s = sel();
      if (!s) return;
      const first = !moving || moving.s !== s || moving.key !== key;
      if (first) moving = { s: s, key: key };
      const ph = copy(s.ph);
      if (key === 'op') {
        /* the opacity is the mark's own (Appearance), not a photo setting */
        if (first) X.snapshot();
        const o = Math.max(0, Math.min(100, value)) / 100;
        if (o >= 1) delete s.o; else s.o = o;
        redraw(s);
        if (done) { moving = null; X.syncMarkPop(); }
        return;
      }
      if (key === 'bwT') ph.bwT = value;
      else if (key === 'tol') ph.rmbg = value;
      else if (key === 'mr') ph.mr = value;
      else { ph.adj = ph.adj || {}; ph.adj[key] = value; }
      apply(s, ph, { noSnap: !first, live: !done, force: done });
      if (done) moving = null;
    }
    function wire(key) {
      const r = $('ph_' + key), n = $('phn_' + key);
      if (!r || !n) return;
      r.addEventListener('input', function () { n.value = r.value; slide(key, +r.value, false); });
      r.addEventListener('change', function () { slide(key, +r.value, true); });
      n.addEventListener('change', function () {
        const lo = +n.min, hi = +n.max;
        const v = Math.max(lo, Math.min(hi, Math.round(+n.value || 0)));
        n.value = v; r.value = v;
        moving = null;
        slide(key, v, true);
      });
      [r, n].forEach(function (el) { el.addEventListener('keydown', function (e) { e.stopPropagation(); }); });
      /* a double-click on its name: back to nothing */
      const lab = r.closest('.phs').querySelector('label');
      if (lab && ADJ_KEYS.indexOf(key) >= 0) {
        lab.addEventListener('dblclick', function () {
          r.value = 0; n.value = 0; moving = null; slide(key, 0, true);
        });
      }
    }
    ADJ_KEYS.concat(['bwT', 'tol', 'mr', 'op']).forEach(wire);

    /* ---- filters ---- */
    sec.querySelectorAll('.phf').forEach(function (b) {
      b.addEventListener('click', function () {
        const s = sel(); if (!s) return;
        const f = b.dataset.f, ph = copy(s.ph);
        if (f === '@blur' || f === '@sharp') {
          const k = f.slice(1);
          ph.adj = ph.adj || {};
          ph.adj[k] = ph.adj[k] ? 0 : (k === 'blur' ? 20 : 50);
        } else if (f) {
          if (ph.filter === f) delete ph.filter; else ph.filter = f;
        } else { delete ph.filter; delete ph.bwT; }
        apply(s, ph);
        sync();
      });
    });

    /* ---- presets ---- */
    function fillPresets() {
      const own = userPresets();
      $('phPreset').innerHTML = '<option value="">Presets…</option>' +
        '<optgroup label="Built in">' + PRESETS.map(function (p, i) { return '<option value="b' + i + '">' + X.esc(p.name) + '</option>'; }).join('') + '</optgroup>' +
        (own.length ? '<optgroup label="Your presets">' + own.map(function (p, i) { return '<option value="u' + i + '">' + X.esc(p.name) + '</option>'; }).join('') + '</optgroup>' : '');
    }
    fillPresets();
    $('phPreset').addEventListener('change', function () {
      const v = this.value, s = sel();
      $('phPresetDel').hidden = v[0] !== 'u';
      if (!s || !v) return;
      const p = v[0] === 'b' ? PRESETS[+v.slice(1)] : userPresets()[+v.slice(1)];
      if (p) { apply(s, withPreset(s.ph, p)); X.toast('Preset <b>' + X.esc(p.name) + '</b> applied'); }
      sync();
    });
    $('phPresetSave').addEventListener('click', async function () {
      const s = sel(); if (!s) return;
      const ph = s.ph || {};
      if (!ph.adj && !ph.filter) { X.toast('Set some adjustments or a filter first, then save them as a preset'); return; }
      const name = await X.ask('Name this preset', '', { title: 'Save preset', ok: 'Save' });
      if (!name || !String(name).trim()) return;
      const list = userPresets();
      list.push({ name: String(name).trim().slice(0, 40), adj: Object.assign({}, ph.adj || {}), filter: ph.filter || null, bwT: ph.bwT || null });
      saveUserPresets(list);
      fillPresets();
      $('phPreset').value = 'u' + (list.length - 1);
      $('phPresetDel').hidden = false;
      X.toast('Preset saved');
    });
    $('phPresetDel').addEventListener('click', function () {
      const v = $('phPreset').value;
      if (v[0] !== 'u') return;
      const list = userPresets();
      list.splice(+v.slice(1), 1);
      saveUserPresets(list);
      fillPresets();
      this.hidden = true;
      X.toast('Preset deleted');
    });

    /* ---- reset, original, before ---- */
    $('phReset').addEventListener('click', function () {
      const s = sel(); if (!s) return;
      const ph = copy(s.ph);
      delete ph.adj; delete ph.filter; delete ph.bwT;
      if (apply(s, ph)) X.toast('Adjustments reset');
      sync();
    });
    $('phOriginal').addEventListener('click', function () {
      const s = sel(); if (!s || !s.ph) return;
      apply(s, null);
      X.toast('Back to the original image');
      sync();
    });
    const before = $('phBefore');
    const showBefore = function (on) {
      const s = sel(); if (!s) return;
      if (on) live.set(s, s.url); else live.delete(s);
      before.classList.toggle('on', on);
      const it = itemOf(s); if (it) X.drawShapes(it);
    };
    before.addEventListener('pointerdown', function (e) { e.preventDefault(); showBefore(true); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) {
      before.addEventListener(ev, function () { if (before.classList.contains('on')) showBefore(false); });
    });

    /* ---- crop, rotate, flip ---- */
    $('phCrop').addEventListener('click', function (e) {
      e.stopPropagation();
      const s = sel(); if (!s || !X.openImageCrop) return;
      X.openImageCrop(S.sel.it, s);
    });
    /* insert.js's crop dialog, on the picture as placed: the crop it gives back */
    X.photoCrop = function (it, s, frac) {
      return knowSize(s).then(function () {
        const ph = copy(s.ph);
        ph.crop = frac;
        apply(s, ph);
        sync();
        X.toast('Crop applied: Remove crop gives the whole picture back');
      });
    };
    $('phUncrop').addEventListener('click', function () {
      const s = sel(); if (!s) return;
      knowSize(s).then(function () {
        const ph = copy(s.ph); delete ph.crop;
        apply(s, ph); sync();
      });
    });
    const turn = function (by) {
      const s = sel(); if (!s) return;
      knowSize(s).then(function () {
        const ph = copy(s.ph);
        ph.rot = (((ph.rot || 0) + by) % 360 + 360) % 360;
        apply(s, ph); sync();
      });
    };
    $('phRotL').addEventListener('click', function () { turn(-90); });
    $('phRotR').addEventListener('click', function () { turn(90); });
    const flip = function (k) {
      const s = sel(); if (!s) return;
      const ph = copy(s.ph);
      if (ph[k]) delete ph[k]; else ph[k] = true;
      apply(s, ph); sync();
    };
    $('phFlipH').addEventListener('click', function () { flip('fh'); });
    $('phFlipV').addEventListener('click', function () { flip('fv'); });

    /* ---- resample ---- */
    $('phResW').addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') this.blur(); });
    $('phResW').addEventListener('change', function () {
      const s = sel(); if (!s) return;
      const n = loadedSize(s); if (!n) return;
      const g = geomSize(s.ph, n.w, n.h);
      const w = Math.round(+this.value);
      const ph = copy(s.ph);
      if (!(w > 0) || w >= g[0]) delete ph.rs;
      else ph.rs = Math.max(16, Math.round(Math.max(g[0], g[1]) * w / g[0]));
      apply(s, ph); sync();
    });
    $('phResFull').addEventListener('click', function () {
      const s = sel(); if (!s || !s.ph || !s.ph.rs) return;
      const ph = copy(s.ph); delete ph.rs;
      apply(s, ph); sync();
    });

    /* ---- background and mask ---- */
    $('phRmbg').addEventListener('change', function () {
      const s = sel(); if (!s) return;
      const ph = copy(s.ph);
      if (this.checked) ph.rmbg = +$('ph_tol').value || 25; else delete ph.rmbg;
      apply(s, ph); sync();
    });
    $('phMask').addEventListener('change', function () {
      const s = sel(); if (!s) return;
      const ph = copy(s.ph);
      if (this.value) { ph.mask = this.value; if (this.value === 'round') ph.mr = +$('ph_mr').value || 12; }
      else { delete ph.mask; delete ph.mr; }
      apply(s, ph); sync();
    });
    ['phPreset', 'phMask'].forEach(function (id) { $(id).addEventListener('keydown', function (e) { e.stopPropagation(); }); });

    /* ---- what the picture has, shown ---- */
    function setVal(key, v) {
      const r = $('ph_' + key), n = $('phn_' + key);
      if (!r) return;
      if (document.activeElement !== n) n.value = v;
      if (!(moving && moving.key === key)) r.value = v;
      const row = r.closest('.phs');
      if (row) row.classList.toggle('set', ADJ_KEYS.indexOf(key) >= 0 && !!v);
    }
    function paintInfo(s) {
      const n = loadedSize(s);
      if (!n) { knowSize(s).then(function () { if (sel() === s) paintInfo(s); }); return; }
      const g = geomSize(s.ph, n.w, n.h);
      const long = Math.max(g[0], g[1]);
      const k = s.ph && s.ph.rs && s.ph.rs < long ? s.ph.rs / long : 1;
      if (document.activeElement !== $('phResW')) $('phResW').value = Math.round(g[0] * k);
      $('phResH').textContent = String(Math.round(g[1] * k));
      $('phResFull').disabled = k === 1;
    }
    function sync() {
      const s = sel();
      sec.hidden = !s;
      if (!s) return;
      const ph = s.ph || {}, adj = ph.adj || {};
      ADJ_KEYS.forEach(function (k) { setVal(k, adj[k] || 0); });
      setVal('bwT', ph.bwT || 50);
      setVal('op', Math.round((s.o == null ? 1 : s.o) * 100));
      $('phBwRow').hidden = ph.filter !== 'bw';
      sec.querySelectorAll('.phf').forEach(function (b) {
        const f = b.dataset.f;
        const on = f === '@blur' ? !!adj.blur : f === '@sharp' ? !!adj.sharp : f ? ph.filter === f : !ph.filter;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      $('phFlipH').classList.toggle('on', !!ph.fh); $('phFlipH').setAttribute('aria-pressed', ph.fh ? 'true' : 'false');
      $('phFlipV').classList.toggle('on', !!ph.fv); $('phFlipV').setAttribute('aria-pressed', ph.fv ? 'true' : 'false');
      $('phUncrop').hidden = !ph.crop;
      $('phRmbg').checked = !!ph.rmbg;
      $('phTolRow').hidden = !ph.rmbg;
      if (ph.rmbg) setVal('tol', ph.rmbg);
      $('phMask').value = ph.mask || '';
      $('phMrRow').hidden = ph.mask !== 'round';
      if (ph.mask === 'round') setVal('mr', ph.mr || 12);
      $('phReset').disabled = !ph.adj && !ph.filter;
      $('phOriginal').disabled = !s.ph;
      $('phBefore').disabled = !s.ph;
      paintInfo(s);
    }
    X.syncPhoto = sync;
    X.on('markpop', function () { sync(); });
    if (window.MutationObserver) {
      new MutationObserver(function () { sync(); }).observe(pop, { attributes: true, attributeFilter: ['hidden'] });
    }
    /* after an undo or redo the picture's settings are the ones restored */
    document.addEventListener('pointerup', function () { setTimeout(sync, 0); });
    document.addEventListener('keyup', function () { setTimeout(sync, 0); });
    sync();
  });
})();
