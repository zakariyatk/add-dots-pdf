/* Add Dots PDF — Pixel selection tools, as Photoshop's
   ---------------------------------------------------
   Three groups on the bar of tools beside the page (js/toolgroups.js),
   after Move, each a flyout as Photoshop's are, and on the Photo tab
   (js/toolbar.js):

     Marquee     Rectangular Marquee, Elliptical Marquee: drag a box or an
                 ellipse over a photo
     Lasso       Lasso (drag round what to take), Polygonal Lasso (click
                 corner after corner; click the first again, double-click
                 or Enter to close; Backspace takes the last off, Esc
                 drops it)
     Selection   Object Selection (drag a box round a thing: what in the box
                 is not its background is taken), Quick Selection (paint
                 over a part: it grows to the edges of what is painted),
                 Magic Wand (click a colour: every pixel near it, joined to
                 it or anywhere with Contiguous off)

   They select pixels of one photo (an image mark, js/insert.js), shown in
   marching ants. Shift adds to the selection, Alt takes away, both keep
   only where they cross; or pick New, Add, Subtract or Intersect on the
   tool's bar. With pixels selected (on the tool's bar, or by key):

     Delete         the pixels selected are taken away (made see-through)
     Crop           the photo cropped to the selection
     New photo      a photo of its own from the pixels selected, in place
                    on top (Ctrl+J); Cut to new photo takes them out of
                    this one too (Ctrl+Shift+J)
     Copy, Cut, Paste (Ctrl+C, X, V): the pixels as a new photo, pasted in
                    place
     Select All, Deselect, Inverse (Ctrl+A, Ctrl+D, Ctrl+Shift+I)

   Nothing is done to the picture itself: a deletion is a mask kept with
   Photo's settings (ph.erase, js/photo.js), so it is undone, saved in the
   editable PDF and opened again like every other photo edit, and the
   saved PDF shows the photo as it is. The selection is a mask over the
   picture as placed (its own pixels), so it stays where it was however the
   photo is cropped, turned, flipped, moved or sized. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[pxsel] core bridge missing'); return; }
  const E = window.ADDPDFEngine;

  const KEEP = 'adpdf.pxsel';
  const TOOLS = ['pxrect', 'pxell', 'pxlasso', 'pxpoly', 'pxobj', 'pxquick', 'pxwand'];
  const isPx = function (t) { return TOOLS.indexOf(t) >= 0; };
  /* the path tools, which on the Photo tab draw and edit work paths that
     become selections (js/pen.js, js/photopath.js): with one of them in
     hand the selection shows its ants and answers its keys too */
  const PATH_TOOLS = { pen: 1, pathsel: 1, vdirect: 1, vconv: 1, vadd: 1, vdel: 1 };
  const photoWsOn = function () { return document.body.classList.contains('photo-ws'); };
  const selTool = function (t) { return isPx(t) || (!!PATH_TOOLS[t] && photoWsOn()); };

  X.on('ready', function () {
    const S = X.S, $ = X.$, P = window.ADDPHOTO;
    if (!P || !X.photo || !E) return;

    /* ---------------- the options ---------------- */

    const opt = { mode: 'new', tol: 32, contig: true, brush: 24, feather: 0, fill: '#E2483D', fillA: 100, blur: 6 };
    const ribActs = [];      /* the actions' buttons on the Photo tab (below) */
    try { Object.assign(opt, JSON.parse(localStorage.getItem(KEEP) || '{}')); } catch (e) { /* the defaults */ }
    opt.mode = 'new';
    const keepOpt = function () {
      try {
        localStorage.setItem(KEEP, JSON.stringify({ tol: opt.tol, contig: opt.contig, brush: opt.brush, feather: opt.feather,
          fill: opt.fill, fillA: opt.fillA, blur: opt.blur }));
      } catch (e) { /* this session only */ }
    };

    /* ---------------- the photo under a point ---------------- */

    function boxOf(s) {
      const x1 = Math.min(s.a[0], s.b[0]), x2 = Math.max(s.a[0], s.b[0]);
      const y1 = Math.min(s.a[1], s.b[1]), y2 = Math.max(s.a[1], s.b[1]);
      return { x1: x1, x2: x2, y1: y1, y2: y2, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
    }
    const isPhoto = function (s) { return !!s && s.t === 'image' && !s.hide && !s.locked && !!s.url; };
    /* pt: a point on page `it` as the tools get it (its viewport) */
    function photoAt(it, pt) {
      const p = it.vp.convertToPdfPoint(pt[0], pt[1]);
      for (let i = it.shapes.length - 1; i >= 0; i--) {
        const s = it.shapes[i];
        if (!isPhoto(s)) continue;
        const b = boxOf(s), q = s.r ? E.rotPt(p, [b.cx, b.cy], -s.r) : p;
        if (q[0] >= b.x1 && q[0] <= b.x2 && q[1] >= b.y1 && q[1] <= b.y2) return s;
      }
      return null;
    }
    /* a point on the page to the picture's own pixels, through the photo's
       box, its turn on the page, and its crop, turn and flip (photo.js
       render draws it the other way round) */
    function toSrc(it, s, W, H, pt) {
      return toSrcPdf(s, W, H, it.vp.convertToPdfPoint(pt[0], pt[1]));
    }
    /* the same from a point on the page in PDF points. Every step (the
       box's turn, its fractions, the photo's quarter turns, flips and crop)
       is affine, so a Bézier curve's control points mapped through it make
       exactly the curve mapped: a path is taken into the picture's pixels
       whole, not as a polygon */
    function toSrcPdf(s, W, H, p0) {
      let p = [p0[0], p0[1]];
      const b = boxOf(s);
      if (s.r) p = E.rotPt(p, [b.cx, b.cy], -s.r);
      const fx = (p[0] - b.x1) / Math.max(1e-9, b.x2 - b.x1), fy = (b.y2 - p[1]) / Math.max(1e-9, b.y2 - b.y1);
      const ph = s.ph || {}, g = P.geomSize(ph, W, H), ow = g[0], oh = g[1];
      const rot = ph.rot || 0, turned = rot === 90 || rot === 270;
      const dw = turned ? oh : ow, dh = turned ? ow : oh;
      const qx = fx * ow - ow / 2, qy = fy * oh - oh / 2;
      const a = -rot * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a);
      let px = qx * c - qy * sn, py = qx * sn + qy * c;
      if (ph.fh) px = -px;
      if (ph.fv) py = -py;
      const cr = ph.crop || { x: 0, y: 0, w: 1, h: 1 };
      const cx0 = Math.round(cr.x * W), cy0 = Math.round(cr.y * H);
      const cw = Math.max(1, Math.round(cr.w * W)), ch = Math.max(1, Math.round(cr.h * H));
      return [cx0 + (px + dw / 2) * cw / dw, cy0 + (py + dh / 2) * ch / dh];
    }
    /* a client (screen) point on page it, as the tools' points are */
    function ptOf(it, x, y) {
      const r = it.wrap.getBoundingClientRect();
      return [x - r.left + it.off.left, y - r.top + it.off.top];
    }
    function itemOf(s) {
      for (let i = 0; i < S.items.length; i++) if (S.items[i].shapes.indexOf(s) >= 0) return S.items[i];
      return null;
    }

    /* ---------------- the selection ---------------- */

    /* { it, s, W, H, m: Uint8Array (0 … 255: how much each pixel is
       selected, soft at a feathered edge; 128 and over counts as in), ver } */
    let sel = null;
    const pics = new Map();            /* url -> { img, data } (the picture's own pixels) */
    function picture(s) {
      const got = pics.get(s.url);
      if (got) return Promise.resolve(got);
      return P.loadImage(s.url).then(function (img) {
        const W = img.naturalWidth, H = img.naturalHeight;
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const v = { img: img, W: W, H: H, data: g.getImageData(0, 0, W, H).data };
        pics.clear();                  /* one picture's pixels at a time: they are big */
        pics.set(s.url, v);
        return v;
      });
    }
    function selFor(it, s, pic) {
      if (sel && sel.s === s) { sel.it = it; return sel; }
      return { it: it, s: s, W: pic.W, H: pic.H, m: new Uint8Array(pic.W * pic.H), ver: 0, any: false };
    }
    const anyOf = function (m) { for (let i = 0; i < m.length; i++) if (m[i]) return true; return false; };
    /* a region feathered: its edge softened over about `f` pixels, as
       Photoshop's Feather (the region grows to hold the soft edge) */
    function feathered(reg, f, W, H) {
      if (!reg || !(f > 0)) return reg;
      const pad = Math.ceil(f * 2);
      const x0 = Math.max(0, reg.x0 - pad), y0 = Math.max(0, reg.y0 - pad);
      const x1 = Math.min(W, reg.x0 + reg.w + pad), y1 = Math.min(H, reg.y0 + reg.h + pad);
      const w = x1 - x0, h = y1 - y0, pl = new Float32Array(w * h);
      for (let ry = 0; ry < reg.h; ry++) for (let rx = 0; rx < reg.w; rx++) {
        const v = reg.d[ry * reg.w + rx];
        if (v) pl[(ry + reg.y0 - y0) * w + rx + reg.x0 - x0] = reg.soft ? v : 255;
      }
      P.blurPlane(pl, w, h, Math.max(1, Math.round(f / 2)));
      const d = new Uint8Array(w * h);
      for (let i = 0; i < d.length; i++) d[i] = pl[i] <= 0 ? 0 : pl[i] >= 255 ? 255 : Math.round(pl[i]);
      return { x0: x0, y0: y0, w: w, h: h, d: d, soft: true };
    }

    /* a region ({ x0, y0, w, h, d: Uint8Array w*h }) put into the selection
       by `how`: 'new', 'add', 'sub' or 'int' */
    function combine(tgt, reg, how) {
      const m = tgt.m, W = tgt.W;
      const val = function (j) { const v = reg.d[j]; return reg.soft ? v : v ? 255 : 0; };
      const inReg = function (x, y) {
        const rx = x - reg.x0, ry = y - reg.y0;
        return rx >= 0 && ry >= 0 && rx < reg.w && ry < reg.h ? val(ry * reg.w + rx) : 0;
      };
      if (how === 'new') m.fill(0);
      if (how === 'int') {
        for (let y = 0; y < tgt.H; y++) for (let x = 0; x < W; x++) {
          const i = y * W + x;
          if (m[i]) m[i] = Math.min(m[i], inReg(x, y));
        }
      } else {
        for (let ry = 0; ry < reg.h; ry++) {
          const y = reg.y0 + ry;
          if (y < 0 || y >= tgt.H) continue;
          for (let rx = 0; rx < reg.w; rx++) {
            const x = reg.x0 + rx, v = val(ry * reg.w + rx);
            if (x < 0 || x >= W || !v) continue;
            const i = y * W + x;
            m[i] = how === 'sub' ? Math.min(m[i], 255 - v) : Math.max(m[i], v);
          }
        }
      }
      tgt.any = anyOf(m);
      tgt.ver++;
    }
    function commitSel(tgt) {
      const was = sel;
      sel = tgt.any ? tgt : null;
      ants.key = '';
      if (was && was.it && was.it !== tgt.it) X.drawShapes(was.it);
      if (tgt.it) X.drawShapes(tgt.it);
      paintBar();
    }
    function dropSel() {
      if (!sel) return;
      const it = sel.it;
      sel = null; ants.key = '';
      if (it) X.drawShapes(it);
      paintBar();
    }
    /* how a new region goes in: the keys held, else the bar's choice */
    function howOf(e) {
      if (e && e.shiftKey && e.altKey) return 'int';
      if (e && e.shiftKey) return 'add';
      if (e && e.altKey) return 'sub';
      return opt.mode;
    }

    /* a polygon in the picture's pixels, filled: a region */
    function polyRegion(pts, W, H) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      pts.forEach(function (p) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); });
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
      const w = x1 - x0, h = y1 - y0;
      if (w < 1 || h < 1) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#fff';
      g.beginPath();
      pts.forEach(function (p, k) { if (k) g.lineTo(p[0] - x0, p[1] - y0); else g.moveTo(p[0] - x0, p[1] - y0); });
      g.closePath();
      g.fill();
      const a = g.getImageData(0, 0, w, h).data, d = new Uint8Array(w * h);
      for (let i = 0; i < d.length; i++) d[i] = a[i * 4 + 3] >= 128 ? 1 : 0;
      return { x0: x0, y0: y0, w: w, h: h, d: d };
    }

    /* the Magic Wand: every pixel within `tol` of the seed's colour (each
       channel), joined to it or anywhere */
    function wandRegion(pic, sx, sy, tol, contig) {
      const W = pic.W, H = pic.H, D = pic.data, d = new Uint8Array(W * H);
      const i0 = (sy * W + sx) * 4, r0 = D[i0], g0 = D[i0 + 1], b0 = D[i0 + 2];
      const near = function (j) {
        const k = j * 4;
        return Math.abs(D[k] - r0) <= tol && Math.abs(D[k + 1] - g0) <= tol && Math.abs(D[k + 2] - b0) <= tol;
      };
      if (!contig) {
        for (let j = 0; j < W * H; j++) if (near(j)) d[j] = 1;
      } else {
        const q = new Int32Array(W * H);
        let qh = 0, qt = 0;
        d[sy * W + sx] = 1; q[qt++] = sy * W + sx;
        while (qh < qt) {
          const j = q[qh++], x = j % W, y = (j - x) / W;
          if (x > 0 && !d[j - 1] && near(j - 1)) { d[j - 1] = 1; q[qt++] = j - 1; }
          if (x < W - 1 && !d[j + 1] && near(j + 1)) { d[j + 1] = 1; q[qt++] = j + 1; }
          if (y > 0 && !d[j - W] && near(j - W)) { d[j - W] = 1; q[qt++] = j - W; }
          if (y < H - 1 && !d[j + W] && near(j + W)) { d[j + W] = 1; q[qt++] = j + W; }
        }
      }
      return { x0: 0, y0: 0, w: W, h: H, d: d };
    }

    /* Quick Selection, one dab: the colour under the brush, and what joins
       it in that colour, out to a few brush widths */
    function dabRegion(pic, sx, sy, rad, tol) {
      const W = pic.W, H = pic.H, D = pic.data;
      /* how far it may grow from the brush: a quarter of the photo (the
         colours stop it at the edges sooner), within reason on a big one */
      const reach = Math.max(4, Math.round(rad * 4), Math.min(600, Math.round(Math.max(W, H) / 4)));
      const x0 = Math.max(0, sx - reach), y0 = Math.max(0, sy - reach);
      const x1 = Math.min(W, sx + reach + 1), y1 = Math.min(H, sy + reach + 1);
      const w = x1 - x0, h = y1 - y0, d = new Uint8Array(w * h);
      /* the brush's own colour: the mean under it */
      let n = 0, mr = 0, mg = 0, mb = 0;
      const r2 = rad * rad, step = Math.max(1, Math.round(rad / 6));
      for (let y = Math.max(0, sy - rad); y < Math.min(H, sy + rad + 1); y += step) {
        for (let x = Math.max(0, sx - rad); x < Math.min(W, sx + rad + 1); x += step) {
          if ((x - sx) * (x - sx) + (y - sy) * (y - sy) > r2) continue;
          const k = (y * W + x) * 4;
          mr += D[k]; mg += D[k + 1]; mb += D[k + 2]; n++;
        }
      }
      if (!n) return null;
      mr /= n; mg /= n; mb /= n;
      const t2 = tol * tol * 3;
      const ok = function (x, y) {
        const k = (y * W + x) * 4;
        const dr = D[k] - mr, dg = D[k + 1] - mg, db = D[k + 2] - mb;
        return dr * dr + dg * dg + db * db <= t2;
      };
      const q = new Int32Array(w * h);
      let qh = 0, qt = 0;
      /* everything under the brush itself is taken */
      for (let y = Math.max(y0, sy - rad); y < Math.min(y1, sy + rad + 1); y++) {
        for (let x = Math.max(x0, sx - rad); x < Math.min(x1, sx + rad + 1); x++) {
          if ((x - sx) * (x - sx) + (y - sy) * (y - sy) > r2) continue;
          const j = (y - y0) * w + (x - x0);
          if (!d[j]) { d[j] = 1; q[qt++] = j; }
        }
      }
      while (qh < qt) {
        const j = q[qh++], lx = j % w, ly = (j - lx) / w;
        const nb = [[lx - 1, ly], [lx + 1, ly], [lx, ly - 1], [lx, ly + 1]];
        for (let k = 0; k < 4; k++) {
          const nx = nb[k][0], ny = nb[k][1];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const jj = ny * w + nx;
          if (d[jj] || !ok(nx + x0, ny + y0)) continue;
          d[jj] = 1; q[qt++] = jj;
        }
      }
      return { x0: x0, y0: y0, w: w, h: h, d: d };
    }

    /* Object Selection: in the box, what is not its background, the
       background being the colours most of the box's edge has, reached
       from that edge */
    function objectRegion(pic, x0, y0, x1, y1, tol) {
      const W = pic.W, D = pic.data;
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(pic.W, Math.ceil(x1)); y1 = Math.min(pic.H, Math.ceil(y1));
      const w = x1 - x0, h = y1 - y0;
      if (w < 2 || h < 2) return null;
      const bins = new Map();
      const edge = [];
      for (let x = 0; x < w; x++) { edge.push([x, 0]); edge.push([x, h - 1]); }
      for (let y = 1; y < h - 1; y++) { edge.push([0, y]); edge.push([w - 1, y]); }
      edge.forEach(function (p) {
        const k = ((y0 + p[1]) * W + x0 + p[0]) * 4;
        const key = (D[k] >> 4) * 256 + (D[k + 1] >> 4) * 16 + (D[k + 2] >> 4);
        const e = bins.get(key);
        if (e) { e[0]++; e[1] += D[k]; e[2] += D[k + 1]; e[3] += D[k + 2]; } else bins.set(key, [1, D[k], D[k + 1], D[k + 2]]);
      });
      /* the colours that make up most of the edge */
      const list = Array.from(bins.values()).sort(function (a, b) { return b[0] - a[0]; });
      const bg = [];
      let got = 0;
      for (let k = 0; k < list.length && got < edge.length * 0.75 && bg.length < 6; k++) {
        bg.push([list[k][1] / list[k][0], list[k][2] / list[k][0], list[k][3] / list[k][0]]);
        got += list[k][0];
      }
      const t2 = tol * tol * 3;
      const isBg = function (x, y) {
        const k = ((y0 + y) * W + x0 + x) * 4;
        for (let c = 0; c < bg.length; c++) {
          const dr = D[k] - bg[c][0], dg = D[k + 1] - bg[c][1], db = D[k + 2] - bg[c][2];
          if (dr * dr + dg * dg + db * db <= t2) return true;
        }
        return false;
      };
      const out = new Uint8Array(w * h);             /* 1 = background */
      const q = new Int32Array(w * h);
      let qh = 0, qt = 0;
      edge.forEach(function (p) {
        const j = p[1] * w + p[0];
        if (!out[j] && isBg(p[0], p[1])) { out[j] = 1; q[qt++] = j; }
      });
      while (qh < qt) {
        const j = q[qh++], lx = j % w, ly = (j - lx) / w;
        if (lx > 0 && !out[j - 1] && isBg(lx - 1, ly)) { out[j - 1] = 1; q[qt++] = j - 1; }
        if (lx < w - 1 && !out[j + 1] && isBg(lx + 1, ly)) { out[j + 1] = 1; q[qt++] = j + 1; }
        if (ly > 0 && !out[j - w] && isBg(lx, ly - 1)) { out[j - w] = 1; q[qt++] = j - w; }
        if (ly < h - 1 && !out[j + w] && isBg(lx, ly + 1)) { out[j + w] = 1; q[qt++] = j + w; }
      }
      const d = new Uint8Array(w * h);
      for (let j = 0; j < d.length; j++) d[j] = out[j] ? 0 : 1;
      return { x0: x0, y0: y0, w: w, h: h, d: d };
    }

    /* ---------------- marching ants ---------------- */

    /* the selection's edge over the photo, at the size the photo shows on
       screen, in two dash phases swapped in turn */
    const ants = { key: '', urls: null, phase: 0 };
    function maskCanvas(t) {
      if (t.mc && t.mcVer === t.ver) return t.mc;
      const c = document.createElement('canvas');
      c.width = t.W; c.height = t.H;
      const g = c.getContext('2d');
      const id = g.createImageData(t.W, t.H), a = id.data;
      for (let i = 0; i < t.m.length; i++) if (t.m[i]) { a[i * 4] = a[i * 4 + 1] = a[i * 4 + 2] = 255; a[i * 4 + 3] = t.m[i]; }
      g.putImageData(id, 0, 0);
      t.mc = c; t.mcVer = t.ver;
      return c;
    }
    X.pxAnts = function (s, box) {
      if (!sel || sel.s !== s || !selTool(S.tool)) return null;
      const dpr = window.devicePixelRatio || 1;
      const bw = Math.max(2, Math.min(4096, Math.round(box.w * dpr))), bh = Math.max(2, Math.min(4096, Math.round(box.h * dpr)));
      const key = sel.ver + ':' + bw + 'x' + bh + ':' + P.keyOf(s.ph || null);
      if (ants.key !== key) {
        const out = P.geomCanvas(maskCanvas(sel), s.ph, 0, [bw, bh]);
        const a = out.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, bw, bh).data;
        const on = function (x, y) { return x >= 0 && y >= 0 && x < bw && y < bh && a[(y * bw + x) * 4 + 3] >= 128; };
        const urls = [0, 1].map(function (ph) {
          const c = document.createElement('canvas');
          c.width = bw; c.height = bh;
          const g = c.getContext('2d'), id = g.createImageData(bw, bh), d = id.data;
          for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
            if (!on(x, y)) continue;
            if (on(x - 1, y) && on(x + 1, y) && on(x, y - 1) && on(x, y + 1)) continue;
            const k = (y * bw + x) * 4, black = ((x + y + ph * 4) >> 2) & 1;
            d[k] = d[k + 1] = d[k + 2] = black ? 0 : 255; d[k + 3] = 255;
          }
          g.putImageData(id, 0, 0);
          return c.toDataURL('image/png');
        });
        ants.key = key; ants.urls = urls;
      }
      return ants.urls[ants.phase];
    };
    setInterval(function () {
      if (!sel || !ants.urls || !selTool(S.tool)) return;
      ants.phase = 1 - ants.phase;
      document.querySelectorAll('image.pxants').forEach(function (im) {
        im.setAttribute('href', ants.urls[ants.phase]);
        im.setAttributeNS('http://www.w3.org/1999/xlink', 'href', ants.urls[ants.phase]);
      });
    }, 450);

    /* ---------------- drawing the gesture ---------------- */

    const ov = document.createElementNS(X.SVGNS, 'svg');
    ov.setAttribute('class', 'pxov');
    ov.setAttribute('aria-hidden', 'true');
    document.body.appendChild(ov);
    const ovPath = document.createElementNS(X.SVGNS, 'path');
    ovPath.setAttribute('class', 'pxovp');
    ov.appendChild(ovPath);
    const ovPath2 = ovPath.cloneNode();
    ovPath2.setAttribute('class', 'pxovp2');
    ov.appendChild(ovPath2);
    const brushRing = document.createElementNS(X.SVGNS, 'circle');
    brushRing.setAttribute('class', 'pxbrush');
    ov.appendChild(brushRing);
    function drawGesture(d) {
      ovPath.setAttribute('d', d || '');
      ovPath2.setAttribute('d', d || '');
    }
    const ellipsePts = function (x0, y0, x1, y1, n) {
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = Math.abs(x1 - x0) / 2, ry = Math.abs(y1 - y0) / 2, out = [];
      for (let k = 0; k < n; k++) { const a = k / n * Math.PI * 2; out.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); }
      return out;
    };
    const pathOf = function (pts, close) {
      return pts.map(function (p, k) { return (k ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join('') + (close ? 'Z' : '');
    };

    /* ---------------- the tools ---------------- */

    let g = null;     /* the gesture: { it, s, how, pts (client), x, y } */

    /* which photo a gesture works on: the one under its start, else the
       one selected in, else under its other end */
    function photoFor(it, ptA, ptB) {
      return photoAt(it, ptA) || (sel && sel.it === it && sel.s) || (ptB && photoAt(it, ptB)) || null;
    }
    function noPhoto() { X.toast('Start on a photo: these tools select its pixels'); }

    /* a shape drawn on screen (client points) into the selection */
    function shapeDone(it, s, clientPts, how) {
      return picture(s).then(function (pic) {
        const pts = clientPts.map(function (c) { return toSrc(it, s, pic.W, pic.H, ptOf(it, c[0], c[1])); });
        const reg = feathered(polyRegion(pts, pic.W, pic.H), opt.feather, pic.W, pic.H);
        const tgt = how === 'new' || !sel || sel.s !== s ? selFor(it, s, pic) : sel;
        if (!reg) { if (how === 'new') dropSel(); return; }
        combine(tgt, reg, tgt === sel || how !== 'new' ? (tgt === sel ? how : 'new') : 'new');
        commitSel(tgt);
      });
    }

    function marquee(kind) {
      return {
        down: function (it, pt, e) {
          g = { it: it, pt0: pt, x: e.clientX, y: e.clientY, how: howOf(e), kind: kind };
        },
        move: function (it, pt, e) {
          if (!g || g.it !== it) return;
          let x1 = e.clientX, y1 = e.clientY;
          /* Shift once drawing: a square or a circle */
          if (e.shiftKey && g.how !== 'add') {
            const m = Math.max(Math.abs(x1 - g.x), Math.abs(y1 - g.y));
            x1 = g.x + Math.sign(x1 - g.x || 1) * m; y1 = g.y + Math.sign(y1 - g.y || 1) * m;
          }
          g.x1 = x1; g.y1 = y1;
          drawGesture(kind === 'ell' ? pathOf(ellipsePts(g.x, g.y, x1, y1, 72), true)
            : pathOf([[g.x, g.y], [x1, g.y], [x1, y1], [g.x, y1]], true));
        },
        up: function (it, pt, e) {
          const d = g; g = null; drawGesture('');
          if (!d || d.it !== it) return;
          const x1 = d.x1 == null ? e.clientX : d.x1, y1 = d.y1 == null ? e.clientY : d.y1;
          if (Math.abs(x1 - d.x) < 3 && Math.abs(y1 - d.y) < 3) {
            /* a click: off the selection lets go of it, as Photoshop's does */
            if (d.how === 'new') dropSel();
            return;
          }
          const s = photoFor(it, d.pt0, ptOf(it, (d.x + x1) / 2, (d.y + y1) / 2));
          if (!s) { noPhoto(); return; }
          const pts = d.kind === 'ell' ? ellipsePts(d.x, d.y, x1, y1, 96) : [[d.x, d.y], [x1, d.y], [x1, y1], [d.x, y1]];
          shapeDone(it, s, pts, d.how);
        },
        cancel: function () { g = null; drawGesture(''); }
      };
    }
    X.tools.pxrect = marquee('rect');
    X.tools.pxell = marquee('ell');

    X.tools.pxlasso = {
      down: function (it, pt, e) { g = { it: it, pt0: pt, pts: [[e.clientX, e.clientY]], how: howOf(e) }; },
      move: function (it, pt, e) {
        if (!g || g.it !== it) return;
        const l = g.pts[g.pts.length - 1];
        if (Math.hypot(e.clientX - l[0], e.clientY - l[1]) < 2) return;
        g.pts.push([e.clientX, e.clientY]);
        drawGesture(pathOf(g.pts, false));
      },
      up: function (it) {
        const d = g; g = null; drawGesture('');
        if (!d || d.it !== it) return;
        if (d.pts.length < 3) { if (d.how === 'new') dropSel(); return; }
        const s = photoFor(it, d.pt0, ptOf(it, d.pts[d.pts.length - 1][0], d.pts[d.pts.length - 1][1]));
        if (!s) { noPhoto(); return; }
        shapeDone(it, s, d.pts, d.how);
      },
      cancel: function () { g = null; drawGesture(''); }
    };

    /* Polygonal Lasso: a corner a click, closed on the first, by a double-click or Enter */
    let poly = null;      /* { it, pt0, pts, how, last } */
    function polyClose() {
      const d = poly; poly = null; drawGesture('');
      if (!d || d.pts.length < 3) return;
      const s = photoFor(d.it, d.pt0, ptOf(d.it, d.pts[1][0], d.pts[1][1]));
      if (!s) { noPhoto(); return; }
      shapeDone(d.it, s, d.pts, d.how);
    }
    X.tools.pxpoly = {
      down: function (it, pt, e) {
        const now = Date.now(), at = [e.clientX, e.clientY];
        if (!poly || poly.it !== it) { poly = { it: it, pt0: pt, pts: [at], how: howOf(e), last: now }; drawGesture(pathOf(poly.pts, false)); return; }
        const first = poly.pts[0], prev = poly.pts[poly.pts.length - 1];
        const dbl = now - poly.last < 350 && Math.hypot(at[0] - prev[0], at[1] - prev[1]) < 6;
        poly.last = now;
        if (dbl || (poly.pts.length > 2 && Math.hypot(at[0] - first[0], at[1] - first[1]) < 8)) { polyClose(); return; }
        poly.pts.push(at);
        drawGesture(pathOf(poly.pts, false));
      },
      move: function (it, pt, e) {
        if (!poly || poly.it !== it) return;
        drawGesture(pathOf(poly.pts.concat([[e.clientX, e.clientY]]), false));
      },
      up: function () {},
      cancel: function () { poly = null; drawGesture(''); }
    };

    X.tools.pxobj = {
      down: function (it, pt, e) { g = { it: it, pt0: pt, x: e.clientX, y: e.clientY, how: howOf(e) }; },
      move: function (it, pt, e) {
        if (!g || g.it !== it) return;
        g.x1 = e.clientX; g.y1 = e.clientY;
        drawGesture(pathOf([[g.x, g.y], [g.x1, g.y], [g.x1, g.y1], [g.x, g.y1]], true));
      },
      up: function (it, pt, e) {
        const d = g; g = null; drawGesture('');
        if (!d || d.it !== it) return;
        const x1 = d.x1 == null ? e.clientX : d.x1, y1 = d.y1 == null ? e.clientY : d.y1;
        const click = Math.abs(x1 - d.x) < 3 && Math.abs(y1 - d.y) < 3;
        const s = photoFor(it, d.pt0, ptOf(it, (d.x + x1) / 2, (d.y + y1) / 2));
        if (!s) { if (click && d.how === 'new') dropSel(); else noPhoto(); return; }
        picture(s).then(function (pic) {
          let reg;
          if (click) {
            /* a click on a photo: the thing in the whole photo */
            reg = objectRegion(pic, 0, 0, pic.W, pic.H, Math.max(20, opt.tol));
          } else {
            const pts = [[d.x, d.y], [x1, d.y], [x1, y1], [d.x, y1]].map(function (c) { return toSrc(it, s, pic.W, pic.H, ptOf(it, c[0], c[1])); });
            const xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
            reg = objectRegion(pic, Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys), Math.max(20, opt.tol));
          }
          if (!reg) return;
          reg = feathered(reg, opt.feather, pic.W, pic.H);
          const tgt = d.how === 'new' || !sel || sel.s !== s ? selFor(it, s, pic) : sel;
          combine(tgt, reg, tgt === sel && d.how !== 'new' ? d.how : 'new');
          commitSel(tgt);
          if (!tgt.any) X.toast('Nothing stood out from its background there');
        });
      },
      cancel: function () { g = null; drawGesture(''); }
    };

    X.tools.pxwand = {
      down: function (it, pt, e) {
        const s = photoAt(it, pt), how = howOf(e);
        if (!s) { if (how === 'new') dropSel(); return; }
        picture(s).then(function (pic) {
          const p = toSrc(it, s, pic.W, pic.H, pt);
          const sx = Math.max(0, Math.min(pic.W - 1, Math.floor(p[0]))), sy = Math.max(0, Math.min(pic.H - 1, Math.floor(p[1])));
          const tgt = how === 'new' || !sel || sel.s !== s ? selFor(it, s, pic) : sel;
          combine(tgt, feathered(wandRegion(pic, sx, sy, opt.tol, opt.contig), opt.feather, pic.W, pic.H), tgt === sel && how !== 'new' ? how : 'new');
          commitSel(tgt);
        });
      },
      move: function () {}, up: function () {}
    };

    /* Quick Selection: paint; it adds (Alt: takes away) as it goes */
    function dab(it, pt, e) {
      const q = g;
      if (!q || q.it !== it || !q.pic) return;
      const s = q.s, pic = q.pic;
      const p = toSrc(it, s, pic.W, pic.H, pt);
      const p2 = toSrc(it, s, pic.W, pic.H, [pt[0] + opt.brush / 2, pt[1]]);
      const rad = Math.max(1, Math.round(Math.hypot(p2[0] - p[0], p2[1] - p[1])));
      const sx = Math.round(p[0]), sy = Math.round(p[1]);
      if (sx < -rad || sy < -rad || sx >= pic.W + rad || sy >= pic.H + rad) return;
      const reg = dabRegion(pic, Math.max(0, Math.min(pic.W - 1, sx)), Math.max(0, Math.min(pic.H - 1, sy)), rad, Math.max(8, opt.tol));
      if (!reg) return;
      combine(q.tgt, reg, q.how === 'sub' ? 'sub' : 'add');
      const now = Date.now();
      if (now - (q.drawn || 0) > 80) { q.drawn = now; commitSel(q.tgt); }
    }
    X.tools.pxquick = {
      down: function (it, pt, e) {
        const s = photoAt(it, pt) || (sel && sel.it === it && sel.s);
        if (!s) { noPhoto(); return; }
        /* a new stroke on a photo with nothing selected starts afresh; on
           one with a selection, it adds (Alt takes away), as Photoshop's */
        const how = e.altKey ? 'sub' : 'add';
        g = { it: it, s: s, how: how, pic: null, queue: [pt] };
        picture(s).then(function (pic) {
          if (!g || g.s !== s) return;
          g.pic = pic;
          g.tgt = sel && sel.s === s ? sel : selFor(it, s, pic);
          g.queue.forEach(function (p) { dab(it, p, e); });
          g.queue = null;
        });
      },
      move: function (it, pt, e) {
        ring(e);
        if (!g || g.it !== it) return;
        if (!g.pic) { g.queue.push(pt); return; }
        if (g.lastPt && Math.hypot(pt[0] - g.lastPt[0], pt[1] - g.lastPt[1]) < opt.brush / 4) return;
        g.lastPt = pt;
        dab(it, pt, e);
      },
      up: function () {
        const q = g; g = null;
        if (q && q.tgt) commitSel(q.tgt);
      },
      cancel: function () { g = null; }
    };
    /* the brush's ring follows the pointer */
    function ring(e) {
      if (S.tool !== 'pxquick' || !e) { brushRing.setAttribute('r', 0); return; }
      brushRing.setAttribute('cx', e.clientX); brushRing.setAttribute('cy', e.clientY);
      brushRing.setAttribute('r', opt.brush / 2);
    }
    document.addEventListener('pointermove', function (e) { if (S.tool === 'pxquick') ring(e); }, { passive: true });

    /* ---------------- what is done with a selection ---------------- */

    function need() {
      if (!sel || itemOf(sel.s) == null) { sel = null; X.toast('Select some pixels of a photo first'); paintBar(); return false; }
      return true;
    }
    /* the selection as a mask picture, as big as the picture placed */
    function maskPng(t, invert) {
      const c = document.createElement('canvas');
      c.width = t.W; c.height = t.H;
      const gg = c.getContext('2d'), id = gg.createImageData(t.W, t.H), a = id.data;
      for (let i = 0; i < t.m.length; i++) a[i * 4 + 3] = invert ? 255 - t.m[i] : t.m[i];
      gg.putImageData(id, 0, 0);
      return c.toDataURL('image/png');
    }
    const copyPh = function (ph) { return JSON.parse(JSON.stringify(ph || {})); };

    /* an edit on the pixels selected, kept with the photo's settings (ph.ops) */
    function pixelEdit(op, msg) {
      if (!need()) return false;
      const s = sel.s, ph = copyPh(s.ph);
      ph.ops = (ph.ops || []).concat([Object.assign({ m: maskPng(sel) }, op)]);
      X.photo.apply(s, ph);
      if (msg) X.toast(msg);
      return true;
    }
    function erase() { return Promise.resolve(pixelEdit({ k: 'erase' }, 'Selected pixels deleted')); }
    function fill() {
      const a = Math.max(1, Math.min(100, opt.fillA)) / 100;
      pixelEdit(a < 1 ? { k: 'fill', c: opt.fill, a: a } : { k: 'fill', c: opt.fill }, 'Selection filled');
    }
    function blurSel() { pixelEdit({ k: 'blur', r: Math.max(0.5, Math.min(250, opt.blur)) }, 'Selection blurred'); }
    /* Feather the selection there is: its edge softened by `f` pixels */
    function featherSel(f) {
      if (!need() || !(f > 0)) return;
      const t = sel, pl = new Float32Array(t.m.length);
      for (let i = 0; i < pl.length; i++) pl[i] = t.m[i];
      P.blurPlane(pl, t.W, t.H, Math.max(1, Math.round(f / 2)));
      for (let i = 0; i < pl.length; i++) t.m[i] = pl[i] <= 0 ? 0 : pl[i] >= 255 ? 255 : Math.round(pl[i]);
      t.any = anyOf(t.m); t.ver++;
      commitSel(t);
      X.toast('Selection feathered by ' + f + ' px');
    }
    function cropTo() {
      if (!need()) return;
      const t = sel;
      let x0 = t.W, y0 = t.H, x1 = -1, y1 = -1;
      for (let y = 0; y < t.H; y++) for (let x = 0; x < t.W; x++) {
        if (t.m[y * t.W + x] < 128) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      if (x1 < 0) return;
      const s = t.s;
      X.photo.knowSize(s).then(function () {
        const ph = copyPh(s.ph);
        ph.crop = { x: x0 / t.W, y: y0 / t.H, w: (x1 - x0 + 1) / t.W, h: (y1 - y0 + 1) / t.H };
        X.photo.apply(s, ph);
        ants.key = '';
        X.toast('Cropped to the selection');
      });
    }
    /* the pixels selected, as edited, cut out: { url, frac (of the photo's box) } */
    function cutOut(t) {
      const s = t.s;
      return P.ensure(s).then(function () {
        return P.loadImage(s.ph && s.rend ? s.rend : s.url);
      }).then(function (img) {
        const rw = img.naturalWidth, rh = img.naturalHeight;
        const mo = P.geomCanvas(maskCanvas(t), s.ph, 0, [rw, rh]);
        const c = document.createElement('canvas');
        c.width = rw; c.height = rh;
        const gg = c.getContext('2d', { willReadFrequently: true });
        gg.drawImage(img, 0, 0);
        gg.globalCompositeOperation = 'destination-in';
        gg.drawImage(mo, 0, 0);
        const a = gg.getImageData(0, 0, rw, rh).data;
        let x0 = rw, y0 = rh, x1 = -1, y1 = -1;
        for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
          if (a[(y * rw + x) * 4 + 3] < 8) continue;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        if (x1 < 0) return null;
        const w = x1 - x0 + 1, h = y1 - y0 + 1;
        const o = document.createElement('canvas');
        o.width = w; o.height = h;
        o.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, w, h);
        return { url: o.toDataURL('image/png'), w: w, h: h, frac: { x: x0 / rw, y: y0 / rh, w: w / rw, h: h / rh } };
      });
    }
    /* a photo of its own, laid exactly over where the pixels were */
    function placePiece(it, s, piece, idx) {
      const b = boxOf(s), bw = b.x2 - b.x1, bh = b.y2 - b.y1;
      let c = [b.x1 + (piece.frac.x + piece.frac.w / 2) * bw, b.y2 - (piece.frac.y + piece.frac.h / 2) * bh];
      if (s.r) c = E.rotPt(c, [b.cx, b.cy], s.r);
      const w = piece.frac.w * bw, h = piece.frac.h * bh;
      const m = { t: 'image', id: 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url: piece.url,
        iw: piece.w, ih: piece.h, a: [c[0] - w / 2, c[1] - h / 2], b: [c[0] + w / 2, c[1] + h / 2], c: s.c || '#1C1F24', w: 0 };
      if (s.r) m.r = s.r;
      if (s.o != null) m.o = s.o;
      if (s.layer != null) m.layer = s.layer;
      it.shapes.splice(idx, 0, m);
      return m;
    }
    function toNewPhoto(cut) {
      if (!need()) return;
      const t = sel, it = itemOf(t.s), s = t.s;
      cutOut(t).then(function (piece) {
        if (!piece) return;
        X.snapshot();
        const m = placePiece(it, s, piece, it.shapes.indexOf(s) + 1);
        /* a layer of its own (js/layers.js), as Photoshop's Layer via Copy */
        if (X.newLayer) {
          const L = X.newLayer(cut ? 'Layer via Cut' : 'Layer via Copy');
          if (L) m.layer = L.id;
        }
        if (cut) {
          const ph = copyPh(s.ph);
          ph.ops = (ph.ops || []).concat([{ k: 'erase', m: maskPng(t) }]);
          X.photo.apply(s, ph, { noSnap: true });
        }
        dropSel();
        X.drawShapes(it); X.drawThumb(it); X.updateMeta();
        X.toast(cut ? 'Layer via Cut: a new layer, the pixels taken out of the photo' : 'Layer via Copy: the pixels on a new layer, in place');
        return m;
      });
    }
    let clip = null;       /* { piece, s0 box, page } */
    function copy(cut) {
      if (!need()) return;
      const t = sel;
      cutOut(t).then(function (piece) {
        if (!piece) return;
        clip = { piece: piece, s: Object.assign({}, t.s, { ph: null }), it: itemOf(t.s) };
        if (cut) erase(); else X.toast('Pixels copied: Ctrl+V pastes them as a new photo');
      });
    }
    function paste() {
      if (!clip) return false;
      const it = S.items[S.current - 1] || clip.it;
      if (!it) return false;
      X.snapshot();
      placePiece(it, clip.s, clip.piece, it.shapes.length);
      X.drawShapes(it); X.drawThumb(it); X.updateMeta();
      X.toast('Pasted as a new photo');
      return true;
    }
    function selectAll() {
      const it = S.items[S.current - 1];
      const s = (sel && sel.s) || (it && it.shapes.slice().reverse().filter(isPhoto)[0]);
      if (!s) { X.toast('No photo on this page'); return; }
      const owner = itemOf(s);
      picture(s).then(function (pic) {
        const t = selFor(owner, s, pic);
        t.m.fill(255); t.any = true; t.ver++;
        commitSel(t);
      });
    }
    function inverse() {
      if (!sel) { selectAll(); return; }
      for (let i = 0; i < sel.m.length; i++) sel.m[i] = 255 - sel.m[i];
      sel.any = anyOf(sel.m); sel.ver++;
      commitSel(sel);
    }

    /* ---------------- the tool's bar ---------------- */

    const bar = document.createElement('div');
    bar.className = 'txctl anno-ctl pxbar'; bar.id = 'pxBar'; bar.hidden = true;
    const MODES = [['new', 'New selection'], ['add', 'Add to selection (Shift)'], ['sub', 'Subtract from selection (Alt)'], ['int', 'Intersect with selection (Shift+Alt)']];
    const MODE_ICON = {
      new: '<rect x="5" y="5" width="14" height="14"/>',
      add: '<rect x="3" y="3" width="11" height="11"/><rect x="10" y="10" width="11" height="11"/>',
      sub: '<rect x="3" y="3" width="11" height="11"/><rect x="10" y="10" width="11" height="11" stroke-dasharray="2 2"/>',
      int: '<rect x="3" y="3" width="11" height="11" stroke-dasharray="2 2"/><rect x="10" y="10" width="11" height="11" stroke-dasharray="2 2"/><rect x="10" y="10" width="4" height="4" fill="currentColor"/>'
    };
    const ACTS = [
      ['all', 'Select all (Ctrl+A)'], ['none', 'Deselect (Ctrl+D)'], ['inv', 'Inverse (Ctrl+Shift+I)'],
      ['feather', 'Feather the selection: soften its edge (Shift+F6)'],
      ['fill', 'Fill the selection with the colour (Alt+Backspace)'], ['blur', 'Blur the pixels selected'],
      ['del', 'Delete the pixels selected (Del)'], ['crop', 'Crop the photo to the selection'],
      ['copy', 'Layer via Copy: the pixels selected on a new layer, in place (Ctrl+J)'],
      ['cut', 'Layer via Cut: taken out onto a new layer (Ctrl+Shift+J)']
    ];
    const ACT_LABEL = { all: 'All', none: 'Deselect', inv: 'Inverse', feather: 'Feather…', fill: 'Fill', blur: 'Blur', del: 'Delete', crop: 'Crop',
      copy: 'Layer via Copy', cut: 'Layer via Cut' };
    bar.innerHTML =
      '<span class="pxmodes" role="group" aria-label="Selection mode">' +
        MODES.map(function (m) {
          return '<button type="button" class="pxm" data-mode="' + m[0] + '" title="' + m[1] + '" aria-label="' + m[1] + '" aria-pressed="false">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true">' + MODE_ICON[m[0]] + '</svg></button>';
        }).join('') + '</span>' +
      '<label class="pxopt" id="pxTolWrap"><span class="anno-lbl">Tolerance</span><input type="number" id="pxTol" min="0" max="255" step="1" aria-label="Tolerance, 0 to 255"></label>' +
      '<label class="pxopt" id="pxContWrap"><input type="checkbox" id="pxCont"> Contiguous</label>' +
      '<label class="pxopt" id="pxBrushWrap"><span class="anno-lbl">Brush</span><input type="number" id="pxBrush" min="2" max="400" step="1" aria-label="Brush size, in screen pixels"><span class="anno-lbl">px</span></label>' +
      '<label class="pxopt" id="pxFeatherWrap" title="New selections are feathered: their edge softened over this many of the photo\'s pixels"><span class="anno-lbl">Feather</span><input type="number" id="pxFeather" min="0" max="250" step="1" aria-label="Feather, in pixels"><span class="anno-lbl">px</span></label>' +
      '<span class="pxrow">' +
        '<label class="pxopt" title="The colour Fill lays on the selection"><span class="anno-lbl">Fill</span><input type="color" id="pxFillC" aria-label="Fill colour"></label>' +
        '<label class="pxopt" title="How strongly Fill lays it on"><input type="number" id="pxFillA" min="1" max="100" step="1" aria-label="Fill opacity, per cent"><span class="anno-lbl">%</span></label>' +
        '<label class="pxopt" title="How far Blur spreads the pixels selected, in the photo\'s own pixels"><span class="anno-lbl">Blur</span><input type="number" id="pxBlurR" min="1" max="250" step="1" aria-label="Blur radius, in pixels"><span class="anno-lbl">px</span></label>' +
      '</span>' +
      '<span class="pxacts">' +
        ACTS.map(function (a) { return '<button type="button" class="btn ppb pxa" data-act="' + a[0] + '" title="' + a[1] + '">' + ACT_LABEL[a[0]] + '</button>'; }).join('') +
      '</span>';
    const modeBar = $('modeBar');
    if (modeBar) modeBar.insertBefore(bar, $('pinShowList') || null);
    bar.addEventListener('click', function (e) {
      const m = e.target.closest('[data-mode]');
      if (m) { opt.mode = m.dataset.mode; paintBar(); return; }
      const a = e.target.closest('[data-act]');
      if (a && !a.disabled) run(a.dataset.act);
    });
    $('pxTol').addEventListener('change', function () { opt.tol = Math.max(0, Math.min(255, Math.round(+this.value || 0))); this.value = opt.tol; keepOpt(); });
    $('pxBrush').addEventListener('change', function () { opt.brush = Math.max(2, Math.min(400, Math.round(+this.value || 24))); this.value = opt.brush; keepOpt(); });
    $('pxCont').addEventListener('change', function () { opt.contig = this.checked; keepOpt(); });
    $('pxFeather').addEventListener('change', function () { opt.feather = Math.max(0, Math.min(250, Math.round(+this.value || 0))); this.value = opt.feather; keepOpt(); });
    $('pxFillC').addEventListener('input', function () { opt.fill = String(this.value).toUpperCase(); keepOpt(); });
    $('pxFillA').addEventListener('change', function () { opt.fillA = Math.max(1, Math.min(100, Math.round(+this.value || 100))); this.value = opt.fillA; keepOpt(); });
    $('pxBlurR').addEventListener('change', function () { opt.blur = Math.max(1, Math.min(250, Math.round(+this.value || 6))); this.value = opt.blur; keepOpt(); });
    ['pxTol', 'pxBrush', 'pxFeather', 'pxFillA', 'pxBlurR'].forEach(function (id) { $(id).addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') this.blur(); }); });

    function run(a) {
      if (a === 'all') selectAll();
      else if (a === 'none') dropSel();
      else if (a === 'inv') inverse();
      else if (a === 'feather') {
        if (!need()) return;
        X.ask('Feather the selection by how many pixels?', String(opt.feather || 5), { title: 'Feather Selection', ok: 'Feather' }).then(function (v) {
          const f = Math.round(+v);
          if (f > 0) featherSel(Math.min(250, f));
        });
      }
      else if (a === 'fill') fill();
      else if (a === 'blur') blurSel();
      else if (a === 'del') erase();
      else if (a === 'crop') cropTo();
      else if (a === 'copy') toNewPhoto(false);
      else if (a === 'cut') toNewPhoto(true);
    }
    function paintBar() {
      const t = S.tool;
      ribActs.forEach(function (b) { b.disabled = b.dataset.act !== 'all' && !sel; });
      bar.hidden = !isPx(t);
      if (bar.hidden) return;
      bar.querySelectorAll('[data-mode]').forEach(function (b) {
        b.classList.toggle('on', b.dataset.mode === opt.mode);
        b.setAttribute('aria-pressed', b.dataset.mode === opt.mode ? 'true' : 'false');
      });
      $('pxTolWrap').hidden = !(t === 'pxwand' || t === 'pxquick' || t === 'pxobj');
      $('pxContWrap').hidden = t !== 'pxwand';
      $('pxBrushWrap').hidden = t !== 'pxquick';
      if (document.activeElement !== $('pxTol')) $('pxTol').value = opt.tol;
      if (document.activeElement !== $('pxBrush')) $('pxBrush').value = opt.brush;
      if (document.activeElement !== $('pxFeather')) $('pxFeather').value = opt.feather;
      if (document.activeElement !== $('pxFillA')) $('pxFillA').value = opt.fillA;
      if (document.activeElement !== $('pxBlurR')) $('pxBlurR').value = opt.blur;
      $('pxFillC').value = /^#[0-9a-f]{6}$/i.test(opt.fill) ? opt.fill.toLowerCase() : '#e2483d';
      $('pxFeatherWrap').hidden = t === 'pxquick';
      $('pxCont').checked = !!opt.contig;
      bar.querySelectorAll('[data-act]').forEach(function (b) { b.disabled = b.dataset.act !== 'all' && !sel; });
    }

    /* ---------------- hints, the bar of tools, keys ---------------- */

    const HINT = {
      pxrect: 'Drag over a photo to select its pixels. Shift adds, Alt takes away.',
      pxell: 'Drag an ellipse over a photo. Shift adds, Alt takes away.',
      pxlasso: 'Drag round the part of the photo to select.',
      pxpoly: 'Click corner after corner; click the first, double-click or press Enter to close.',
      pxobj: 'Drag a box round a thing in the photo (or click the photo): the thing is selected.',
      pxquick: 'Paint over a part of the photo: the selection grows to its edges. Alt takes away.',
      pxwand: 'Click a colour in the photo: the pixels near it are selected.'
    };
    TOOLS.forEach(function (t) { X.hints[t] = HINT[t]; });

    const svg = function (d) { return '<svg viewBox="0 0 24 24">' + d + '</svg>'; };
    const ICON = {
      pxrect: svg('<rect x="4" y="5" width="16" height="14" stroke-dasharray="2.6 2"/>'),
      pxell: svg('<ellipse cx="12" cy="12" rx="8.5" ry="6.5" stroke-dasharray="2.6 2"/>'),
      pxlasso: svg('<path d="M6 15c-3-2.5-2-8 5-9s9 3.5 6.5 6.5S9 15 7 15.5"/><path d="M7 15.5c-1 1.5-.5 3.5 1.5 4"/><circle cx="7.5" cy="15" r="1.2"/>'),
      pxpoly: svg('<path d="M5 18L4 8l8-4 8 6-4 9z" stroke-dasharray="2.6 2"/><circle cx="5" cy="18" r="1.3" fill="currentColor"/>'),
      pxobj: svg('<rect x="3.5" y="3.5" width="14" height="14" stroke-dasharray="2.6 2"/><path d="M8 13c0-3 2-5 4.5-5S15 10 14 12.5"/><path d="M14 14l6 2.5-2.6 1-1 2.6z" fill="currentColor"/>'),
      pxquick: svg('<circle cx="9" cy="10" r="5.5" stroke-dasharray="2.6 2"/><path d="M13 14l6.5 6.5"/><path d="M18 19l2.5-2.5"/>'),
      pxwand: svg('<path d="M4 20L15 9"/><path d="M15 9l2 2"/><path d="M17 3v3M20.5 4.5l-2 2M21 9h-3M12 4l1.5 1.5"/>')
    };
    const use = function (t) { return function () { if (S.tool !== t) X.setTool(t); }; };
    const T = function (tool, name) { return { tool: tool, name: name, icon: ICON[tool], run: use(tool) }; };
    if (X.toolGroups) {
      /* after Move, as Photoshop's sit under its Move tool */
      X.toolGroups.add({ id: 'pxmarquee', name: 'Marquee tools', tools: [T('pxrect', 'Rectangular Marquee Tool'), T('pxell', 'Elliptical Marquee Tool')] }, 'pen');
      X.toolGroups.add({ id: 'pxlasso', name: 'Lasso tools', tools: [T('pxlasso', 'Lasso Tool'), T('pxpoly', 'Polygonal Lasso Tool')] }, 'pen');
      X.toolGroups.add({ id: 'pxselect', name: 'Selection tools', tools: [T('pxobj', 'Object Selection Tool'), T('pxquick', 'Quick Selection Tool'), T('pxwand', 'Magic Wand Tool')] }, 'pen');
    }

    /* ---- on the Photo tab (js/toolbar.js): the tools and the actions, named ---- */
    const NAME = { pxrect: 'Rectangular Marquee', pxell: 'Elliptical Marquee', pxlasso: 'Lasso', pxpoly: 'Polygonal Lasso',
      pxobj: 'Object Selection', pxquick: 'Quick Selection', pxwand: 'Magic Wand' };
    if ($('grpPixSel')) {
      TOOLS.forEach(function (t) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn'; b.id = 'tPx_' + t;
        b.dataset.toolBtn = t;            /* core lights it with the tool */
        b.dataset.label = NAME[t];
        b.title = NAME[t] + ' Tool: ' + HINT[t];
        b.setAttribute('aria-label', NAME[t] + ' Tool');
        b.innerHTML = ICON[t];
        b.addEventListener('click', function () { X.setTool(S.tool === t ? 'select' : t); });
        $('grpPixSel').appendChild(b);
      });
      const AICON = {
        all: '<rect x="3.5" y="3.5" width="17" height="17" rx="1" stroke-dasharray="2.6 2"/><path d="M8 12l3 3 5-6"/>',
        none: '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="2.6 2"/><path d="M9 9l6 6M15 9l-6 6"/>',
        inv: '<rect x="3.5" y="3.5" width="17" height="17"/><rect x="8" y="8" width="8" height="8" stroke-dasharray="2.2 1.8"/>',
        del: '<rect x="4" y="4" width="16" height="16" stroke-dasharray="2.6 2"/><path d="M8 8l8 8M16 8l-8 8" opacity=".5"/>',
        crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
        feather: '<rect x="4" y="4" width="16" height="16" rx="5" stroke-dasharray="2.6 2"/><path d="M9 15c2-4 4-6 7-7" opacity=".6"/>',
        fill: '<path d="M5 12l7-7 7 7-7 7z"/><path d="M19 14c1.2 1.6 1.8 2.7 1.8 3.5a1.8 1.8 0 0 1-3.6 0c0-.8.6-1.9 1.8-3.5z" fill="currentColor"/>',
        blur: '<circle cx="12" cy="12" r="7" stroke-dasharray="1.4 2.2"/><circle cx="12" cy="12" r="3.5" opacity=".6"/>',
        copy: '<rect x="3" y="3" width="11" height="11" stroke-dasharray="2.4 2"/><rect x="10" y="10" width="11" height="11" rx="1"/>',
        cut: '<rect x="3" y="3" width="11" height="11" stroke-dasharray="2.4 2"/><rect x="10" y="10" width="11" height="11" rx="1"/><path d="M5 19l4-4M5 15l4 4"/>'
      };
      const LONG = { all: 'Select all pixels', none: 'Deselect', inv: 'Inverse', feather: 'Feather…', fill: 'Fill with colour',
        blur: 'Blur selection', del: 'Delete pixels', crop: 'Crop to selection', copy: 'Layer via Copy', cut: 'Layer via Cut' };
      ACTS.forEach(function (a) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn'; b.id = 'tPxA_' + a[0];
        b.dataset.label = LONG[a[0]]; b.title = a[1]; b.setAttribute('aria-label', a[1]);
        b.dataset.act = a[0];
        b.innerHTML = '<svg viewBox="0 0 24 24">' + AICON[a[0]] + '</svg>';
        b.addEventListener('click', function () { run(a[0]); });
        $('grpPixActs').appendChild(b);
        ribActs.push(b);
      });
    }

    X.on('tool', function (t) {
      poly = null; g = null; drawGesture(''); ring(null);
      document.body.classList.toggle('pxsel-mode', isPx(t));
      ants.key = '';
      paintBar();
    });

    window.addEventListener('keydown', function (e) {
      if (!selTool(S.tool) || S.editing || !S.items.length) return;
      if (e.target.matches && e.target.matches('input,textarea,select,[contenteditable],[contenteditable] *')) return;
      const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      let act = null;
      if (poly && e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); polyClose(); return; }
      if (poly && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); poly = null; drawGesture(''); return; }
      if (poly && e.key === 'Backspace') {
        e.preventDefault(); e.stopImmediatePropagation();
        poly.pts.pop();
        if (!poly.pts.length) poly = null;
        drawGesture(poly ? pathOf(poly.pts, false) : '');
        return;
      }
      if (mod && !e.altKey) {
        if (k === 'a' && !e.shiftKey) act = 'all';
        else if (k === 'd' && !e.shiftKey) act = 'none';
        else if (k === 'i' && e.shiftKey) act = 'inv';
        else if (k === 'j') act = e.shiftKey ? 'cut' : 'copy';
        else if (k === 'c' && !e.shiftKey && sel) { e.preventDefault(); e.stopImmediatePropagation(); copy(false); return; }
        else if (k === 'x' && !e.shiftKey && sel) { e.preventDefault(); e.stopImmediatePropagation(); copy(true); return; }
        else if (k === 'v' && !e.shiftKey && clip) { e.preventDefault(); e.stopImmediatePropagation(); paste(); return; }
      } else if (!mod && e.altKey && e.key === 'Backspace' && sel) act = 'fill';
      else if (!mod && e.shiftKey && e.key === 'F6' && sel) act = 'feather';
      else if (!mod && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace') && sel) act = 'del';
      else if (e.key === 'Escape' && sel) act = 'none';
      if (!act) return;
      e.preventDefault(); e.stopImmediatePropagation();
      run(act);
    }, true);

    /* a photo gone (deleted, undone): its selection with it */
    X.on('meta', function () {
      if (!sel || itemOf(sel.s)) return;
      /* undone or redone: the photo is a copy now; the selection goes with it
         while it is the same picture */
      const it = sel.it, twin = it && it.shapes.filter(function (m) { return isPhoto(m) && m.id === sel.s.id && m.url === sel.s.url; })[0];
      if (twin) { sel.s = twin; ants.key = ''; X.drawShapes(it); paintBar(); } else dropSel();
    });

    /* ---------------- two bars of tools: Photo and drawing ----------------
       The bar beside the page (#quickRail) is one of two sets, as
       Photoshop's toolbar is to Illustrator's: while the Photo tab is open,
       the photo tools only (Select, Move, the three groups above, Add
       photo, Crop photo, Rotate, the Hand and Zoom, the rulers); anywhere
       else the drawing tools, without the photo ones. The button at its top
       goes from one to the other (the Photo tab, or back to Draw). */
    const rail = $('quickRail'), panPhoto = $('panPhoto');
    if (rail && panPhoto) {
      const svgB = function (d) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + d + '</svg>'; };
      const railBtn = function (id, title, icon, fn) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn'; b.id = id;
        b.title = title; b.setAttribute('aria-label', title);
        b.innerHTML = svgB(icon);
        b.addEventListener('click', fn);
        return b;
      };
      const PHOTO_ICON = '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.8"/><path d="M4 18l5.5-5.5 4 4 2.5-2.5L21 19"/>';
      const VECTOR_ICON = '<path d="M4 20L14 4"/><circle cx="4" cy="20" r="1.8"/><circle cx="14" cy="4" r="1.8"/><path d="M14 4c4 2 6 6 6 10"/><rect x="18.5" y="13" width="3" height="3"/>';
      const modeBtn = railBtn('qtMode', '', PHOTO_ICON, function () {
        const to = photoWs() ? $('ribDraw') : $('ribPhoto');
        if (to) to.click();
      });
      modeBtn.classList.add('qtmode');
      const addBtn = railBtn('qtPhotoAdd', 'Add photo: pick one from this computer, then click where it goes',
        '<rect x="3" y="5" width="15" height="12" rx="1.5"/><circle cx="7.5" cy="9.5" r="1.4"/><path d="M4 16l4-4 3 3 2-2 5 5"/><path d="M20 3v6M17 6h6"/>',
        function () { const fi = $('insImgIn'); if (fi) fi.click(); });
      const cropBtn = railBtn('qtPhotoCrop', 'Crop photo: the photo selected, kept whole (Remove crop gives it back)',
        '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
        function () {
          const s = S.sel && S.sel.it && X.selList().length === 1 ? S.sel.it.shapes[S.sel.i] : null;
          if (!s || s.t !== 'image' || !X.openImageCrop) { X.toast('Select a photo with Select first'); return; }
          X.openImageCrop(S.sel.it, s);
        });
      /* at the top, just under the grip; Add and Crop after the pixel tools */
      const top = rail.querySelector('.qtop');
      rail.insertBefore(modeBtn, top ? top.nextSibling : rail.firstChild);
      const afterPx = $('qg-pxselect');
      if (afterPx) { afterPx.insertAdjacentElement('afterend', cropBtn); afterPx.insertAdjacentElement('afterend', addBtn); }
      if (X.toolGroups && X.toolGroups.registry) {
        const reg = X.toolGroups.registry;
        const k = reg.findIndex(function (e) { return e.id === 'pxselect'; });
        if (k >= 0) reg.splice(k + 1, 0, { rail: 'qtPhotoAdd' }, { rail: 'qtPhotoCrop' });
      }
      /* what each bar holds */
      /* the Pen's flyout on both: on the Photo tab it draws work paths (js/pen.js, js/photopath.js) */
      const BOTH = ['qtMode', 'qtSelect', 'qtEditMove', 'qtRotate', 'qtTrace', 'qg-pen', 'qg-view', 'qbtnRulers'];
      const PHOTO_ONLY = ['qg-pxmarquee', 'qg-pxlasso', 'qg-pxselect', 'qtPhotoAdd', 'qtPhotoCrop', 'qg-pxpath'];
      function mark() {
        Array.prototype.forEach.call(rail.children, function (el) {
          const id = el.id || '';
          el.classList.toggle('ph-on', el.classList.contains('qtop') || BOTH.indexOf(id) >= 0 || PHOTO_ONLY.indexOf(id) >= 0);
          el.classList.toggle('ph-only', PHOTO_ONLY.indexOf(id) >= 0);
        });
      }
      function photoWs() { return !panPhoto.hidden && S.items.length > 0; }
      let was = null;
      function setWs() {
        const on = photoWs();
        mark();
        document.body.classList.toggle('photo-ws', on);
        modeBtn.innerHTML = svgB(on ? VECTOR_ICON : PHOTO_ICON);
        const label = on ? 'Drawing tools: back to the drawing toolbar (Draw tab)' : 'Photo tools: the photo toolbar (Photo tab)';
        modeBtn.title = label; modeBtn.setAttribute('aria-label', label);
        modeBtn.classList.toggle('on', on);
        if (on === was) return;
        was = on;
        /* a tool of the other bar is put down for Select */
        const t = S.tool;
        const photoTool = isPx(t) || t === 'select' || t === 'pan' || t === 'zoombox';
        /* a path tool is put down too: what it draws (a work path or a
           drawing) depends on the bar it was picked up from (js/pen.js) */
        if (on && !photoTool) X.setTool('select');
        if (!on && (isPx(t) || PATH_TOOLS[t])) X.setTool('select');
        if (X.toolGroups) X.toolGroups.close();
      }
      new MutationObserver(setWs).observe(panPhoto, { attributes: true, attributeFilter: ['hidden'] });
      new MutationObserver(mark).observe(rail, { childList: true });
      X.on('pages', setWs);
      X.photoWs = { on: photoWs, sync: setWs };
      setWs();
    }

    /* ---------------- a path made a selection (Ctrl+Enter) ----------------
       Work paths (js/pen.js) into the selection, as Photoshop's Make
       Selection: the photo under them, its pixels inside the paths. Each
       path's control points are mapped into the picture's own pixels (an
       affine map, so the curves are the paths' exactly) and filled there by
       the canvas, anti-aliased unless asked not to be: a soft edge one pixel
       wide, kept as how much each edge pixel is selected. An open path is
       closed by a straight line from its end to its start, as Photoshop
       closes it; several paths are added together. Feather softens the
       edge over that many of the photo's pixels. The selection, not the
       paths: they stay as they were. */
    function photoForPaths(it, paths) {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      paths.forEach(function (P) {
        P.pts.forEach(function (q) { x1 = Math.min(x1, q[0]); y1 = Math.min(y1, q[1]); x2 = Math.max(x2, q[0]); y2 = Math.max(y2, q[1]); });
      });
      const c = [(x1 + x2) / 2, (y1 + y2) / 2];
      const photos = it.shapes.filter(isPhoto).reverse();         /* top of the stack first */
      const inside = function (s0, p) {
        const b = boxOf(s0), q = s0.r ? E.rotPt(p, [b.cx, b.cy], -s0.r) : p;
        return q[0] >= b.x1 && q[0] <= b.x2 && q[1] >= b.y1 && q[1] <= b.y2;
      };
      /* the photo selected in already, while the paths are over it */
      if (sel && sel.it === it && photos.indexOf(sel.s) >= 0) {
        const b = boxOf(sel.s);
        if (x2 >= b.x1 - 1 && x1 <= b.x2 + 1 && y2 >= b.y1 - 1 && y1 <= b.y2 + 1 && !sel.s.r) return sel.s;
        if (sel.s.r && inside(sel.s, c)) return sel.s;
      }
      const atC = photos.filter(function (s0) { return inside(s0, c); })[0];
      if (atC) return atC;
      /* else the one the paths cover most of */
      let best = null, bestA = 0;
      photos.forEach(function (s0) {
        const b = boxOf(s0);
        const w = Math.min(x2, b.x2) - Math.max(x1, b.x1), h = Math.min(y2, b.y2) - Math.max(y1, b.y1);
        if (w > 0 && h > 0 && w * h > bestA) { bestA = w * h; best = s0; }
      });
      return best;
    }
    /* paths (anchor, out, in, anchor … in the picture's pixels) filled */
    function pathRegion(srcPaths, W, H, aa) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      srcPaths.forEach(function (P) {
        P.forEach(function (q) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); });
      });
      /* a curve lies within its control points: their box holds it */
      x0 = Math.max(0, Math.floor(x0) - 1); y0 = Math.max(0, Math.floor(y0) - 1);
      x1 = Math.min(W, Math.ceil(x1) + 1); y1 = Math.min(H, Math.ceil(y1) + 1);
      const w = x1 - x0, h = y1 - y0;
      if (w < 1 || h < 1) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g2 = c.getContext('2d', { willReadFrequently: true });
      g2.fillStyle = '#fff';
      srcPaths.forEach(function (P) {
        if (P.length < 4) return;
        /* each path filled on its own: overlapping paths add, whichever
           way round they were drawn (Photoshop's Combine) */
        g2.beginPath();
        g2.moveTo(P[0][0] - x0, P[0][1] - y0);
        for (let i = 1; i + 2 < P.length; i += 3) {
          g2.bezierCurveTo(P[i][0] - x0, P[i][1] - y0, P[i + 1][0] - x0, P[i + 1][1] - y0, P[i + 2][0] - x0, P[i + 2][1] - y0);
        }
        g2.closePath();
        g2.fill('nonzero');
      });
      const a = g2.getImageData(0, 0, w, h).data, d = new Uint8Array(w * h);
      let any = false;
      for (let i = 0; i < d.length; i++) {
        const v = a[i * 4 + 3];
        d[i] = aa ? v : (v >= 128 ? 255 : 0);
        if (d[i]) any = true;
      }
      return any ? { x0: x0, y0: y0, w: w, h: h, d: d, soft: true } : null;
    }
    /** paths: [{ it, pts (PDF points, s.pts' form), open }], all on one page.
        opts: { how: new | add | sub | int, feather (px), aa (default on), s }.
        Resolves to how many pixels are selected, or null when no photo is
        under the paths. */
    function fromPaths(paths, opts) {
      opts = opts || {};
      if (!paths || !paths.length) return Promise.resolve(null);
      const it = paths[0].it;
      const s = opts.s || photoForPaths(it, paths);
      if (!s) return Promise.resolve(null);
      const how = opts.how || 'new', aa = opts.aa !== false;
      return picture(s).then(function (pic) {
        const src = paths.map(function (P) { return P.pts.map(function (q) { return toSrcPdf(s, pic.W, pic.H, q); }); });
        const reg = feathered(pathRegion(src, pic.W, pic.H, aa), Math.max(0, +opts.feather || 0), pic.W, pic.H);
        const onIt = sel && sel.s === s;
        if (how === 'sub' || how === 'int') {
          /* taking away from, or crossing, a selection there is not */
          if (!onIt) return 0;
          if (!reg) { if (how === 'int') dropSel(); return sel ? countOf(sel) : 0; }
          combine(sel, reg, how);
          commitSel(sel);
          return sel ? countOf(sel) : 0;
        }
        const tgt = how === 'add' && onIt ? sel : selFor(it, s, pic);
        if (!reg) { if (how === 'new') dropSel(); return sel ? countOf(sel) : 0; }
        combine(tgt, reg, tgt === sel && how === 'add' ? 'add' : 'new');
        commitSel(tgt);
        return countOf(tgt);
      });
    }
    function countOf(t) { let n = 0; for (let i = 0; i < t.m.length; i++) if (t.m[i] >= 128) n++; return n; }

    /* ---------------- moving the pixels selected ----------------
       Ctrl and a drag inside the selection, with a selection or path tool
       (Photoshop's Ctrl borrows its Move tool): the pixels selected are
       lifted out onto a photo of their own, laid exactly where they were,
       and follow the pointer; the photo they came from keeps a see-through
       hole (its own mask, ph.ops, undone like any other edit). Ctrl+Alt
       leaves them where they were too (a copy moves). The selection then
       is the moved pixels, floating: a second drag moves them again. One
       undo takes a move back. */
    let mv = null, floatS = null, floatVer = -1;
    function selectedAt(it, pt) {
      if (!sel || sel.it !== it) return false;
      const p = toSrc(it, sel.s, sel.W, sel.H, pt);
      const x = Math.floor(p[0]), y = Math.floor(p[1]);
      return x >= 0 && y >= 0 && x < sel.W && y < sel.H && sel.m[y * sel.W + x] >= 128;
    }
    function moveDown(it, pt, e) {
      if (!(e.ctrlKey || e.metaKey) || (e.button > 0) || !selectedAt(it, pt)) return false;
      const s = sel.s, from = it.vp.convertToPdfPoint(pt[0], pt[1]);
      mv = { it: it, s: s, from: [from[0], from[1]], to: [from[0], from[1]], x: e.clientX, y: e.clientY,
             dup: !!e.altKey, moved: false, mark: null, done: false };
      mv.float = s === floatS && sel.ver === floatVer;
      if (!mv.float) mv.piece = cutOut(sel);
      try { it.capture.setPointerCapture(e.pointerId); } catch (err) { /* a mouse drags without it */ }
      return true;
    }
    function movePlace(d) {
      const m = d && d.mark;
      if (!m) return;
      const dx = d.to[0] - d.from[0], dy = d.to[1] - d.from[1];
      m.a = [d.a0[0] + dx, d.a0[1] + dy]; m.b = [d.b0[0] + dx, d.b0[1] + dy];
      X.drawShapes(d.it);
    }
    function moveStart() {
      const d = mv, it = d.it, s = d.s, t = sel;
      if (d.float) {
        X.snapshot();
        let m = s;
        if (d.dup) {
          m = JSON.parse(JSON.stringify(s));
          m.id = 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          it.shapes.splice(it.shapes.indexOf(s) + 1, 0, m);
        }
        d.mark = m; d.a0 = m.a.slice(); d.b0 = m.b.slice();
        movePlace(d);
        return;
      }
      d.piece.then(function (piece) {
        if (mv !== d) return;
        if (!piece) { mv = null; return; }
        X.snapshot();
        const m = placePiece(it, s, piece, it.shapes.indexOf(s) + 1);
        if (!d.dup) {
          const ph = copyPh(s.ph);
          ph.ops = (ph.ops || []).concat([{ k: 'erase', m: maskPng(t) }]);
          X.photo.apply(s, ph, { noSnap: true });
        }
        d.mark = m; d.a0 = m.a.slice(); d.b0 = m.b.slice();
        movePlace(d);
        if (d.done) moveFinish(d);
      });
    }
    function moveFinish(d) {
      if (mv === d) mv = null;
      const it = d.it, m = d.mark;
      movePlace(d);
      X.drawThumb(it); X.updateMeta();
      if (m === d.s) { ants.key = ''; X.drawShapes(it); floatS = m; floatVer = sel ? sel.ver : -1; return; }
      /* the selection: the pixels moved, the whole of the new photo */
      picture(m).then(function (pic) {
        const tgt = selFor(it, m, pic);
        for (let i = 0; i < tgt.m.length; i++) tgt.m[i] = pic.data[i * 4 + 3];
        tgt.any = anyOf(tgt.m); tgt.ver++;
        commitSel(tgt);
        floatS = m; floatVer = tgt.ver;
      });
    }
    function moveMove(it, pt, e) {
      if (!mv || mv.it !== it) return false;
      if (!mv.moved) {
        if (Math.hypot(e.clientX - mv.x, e.clientY - mv.y) < 3) return true;
        mv.moved = true;
        moveStart();
      }
      if (!mv) return true;
      const p = it.vp.convertToPdfPoint(pt[0], pt[1]);
      mv.to = [p[0], p[1]];
      /* Shift keeps the move level, plumb or at 45° */
      if (e.shiftKey && X.snapLine) mv.to = X.snapLine(mv.from, mv.to);
      movePlace(mv);
      return true;
    }
    function moveUp(it) {
      if (!mv || mv.it !== it) return false;
      const d = mv;
      if (!d.moved) { mv = null; return true; }
      d.done = true;
      if (d.mark) moveFinish(d);
      return true;
    }
    /* every selection tool, and the path tools on the Photo tab, take a
       Ctrl-drag inside the selection as this move */
    TOOLS.concat(Object.keys(PATH_TOOLS)).forEach(function (name) {
      const T0 = X.tools[name];
      if (!T0) return;
      const down = T0.down, move = T0.move, up = T0.up;
      T0.down = function (it, pt, e) {
        if (selTool(S.tool) && e && moveDown(it, pt, e)) return;
        return down.apply(this, arguments);
      };
      T0.move = function (it, pt, e) {
        if (moveMove(it, pt, e)) return;
        return move && move.apply(this, arguments);
      };
      T0.up = function (it) {
        if (moveUp(it)) return;
        return up && up.apply(this, arguments);
      };
    });

    X.pxSel = {
      fromPaths: fromPaths, photoForPaths: photoForPaths,
      has: function () { return !!sel; },
      get: function () { return sel ? { W: sel.W, H: sel.H, count: sel.m.reduce(function (n, v) { return n + (v >= 128 ? 1 : 0); }, 0),
        soft: sel.m.some(function (v) { return v > 0 && v < 255; }) } : null; },
      run: run, copy: copy, paste: paste, opt: opt, toSrc: toSrc
    };
    paintBar();
  });
})();
