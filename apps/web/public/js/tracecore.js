/* Add Dots PDF — Image Trace, the tracing itself
   ---------------------------------------------
   A picture's pixels in, cubic Bézier paths out, as Illustrator's Image
   Trace makes them. No page, no UI: js/trace.js gives it a picture and puts
   what comes back on the page. It runs in a worker of its own (this file
   again, as js/photo.js does), so a big picture never freezes the page, and
   on the page itself where a worker cannot start. Tested on its own in
   apps/web/test/tracecore.test.ts.

   The steps:
     1. colours: k-means over a sample of the pixels (Color), the same along
        one axis of lightness (Grayscale), or a threshold (Black and White);
        every pixel takes its nearest colour. Transparent pixels are left out
     2. noise: a patch smaller than Noise pixels takes the colour of what is
        round it, so specks go and edges stay clean
     3. outlines: each patch's edge is followed along the pixel grid, its
        outside clockwise and every hole the other way round, so a filled
        path with holes needs no even-odd rule
     4. paths: corners are found where the outline turns sharply (Corners),
        the rest is smoothed, and each run between corners is fitted with as
        few cubic Béziers as keep within the error Paths allows (Schneider's
        algorithm, Graphics Gems 1990)
     5. strokes (Create: Strokes): a patch no wider than Stroke is thinned to
        its centre line, which is fitted the same way and drawn as a line of
        the patch's width; a wider one stays a filled area

   Abutting: the patches cut out of one another, holes and all, as a jigsaw.
   Overlapping: each patch whole, without its holes, a hair larger, stacked
   largest first, so nothing shows between them.

   A path comes back in the Pen path's form (js/penpath.js): anchor,
   out-handle, in-handle, anchor… flat as x, y, x, y…, in the traced
   picture's pixels; a closed one ends on its first anchor. A straight
   segment has its handles on its own anchors. */
(function (root) {
  'use strict';

  const IN_WORKER = typeof window === 'undefined' && typeof importScripts === 'function';

  /* ---------------- presets, as Illustrator names them ---------------- */

  /* res: the longest side, in pixels, the picture is traced at (a bigger
     one is scaled down first: the paths come back to the picture's own
     size, and more pixels would only add specks and time) */
  const BASE = {
    mode: 'bw', palette: 'auto', colors: 6, threshold: 128,
    paths: 50, corners: 75, noise: 25, method: 'abutting',
    fills: true, strokes: false, stroke: 10, ignoreWhite: false,
    res: 1000, blur: 0
  };
  const PRESETS = [
    ['default', 'Default', {}],
    ['autoColor', 'Auto Color', { mode: 'color', palette: 'auto', colors: 6, paths: 75, corners: 75, noise: 9 }],
    ['hiFiPhoto', 'High Fidelity Photo', { mode: 'color', palette: 'full', colors: 30, paths: 90, corners: 25, noise: 4, res: 1200 }],
    ['loFiPhoto', 'Low Fidelity Photo', { mode: 'color', palette: 'full', colors: 30, paths: 60, corners: 25, noise: 20, res: 800, blur: 1 }],
    ['colors3', '3 Colors', { mode: 'color', palette: 'limited', colors: 3, paths: 75, corners: 75, noise: 25 }],
    ['colors6', '6 Colors', { mode: 'color', palette: 'limited', colors: 6, paths: 75, corners: 75, noise: 25 }],
    ['colors16', '16 Colors', { mode: 'color', palette: 'limited', colors: 16, paths: 80, corners: 50, noise: 10 }],
    ['grays', 'Shades of Gray', { mode: 'gray', colors: 12, paths: 75, corners: 50, noise: 10 }],
    ['bwLogo', 'Black and White Logo', { mode: 'bw', threshold: 128, paths: 95, corners: 90, noise: 4, res: 1600 }],
    ['sketch', 'Sketched Art', { mode: 'bw', threshold: 150, paths: 50, corners: 75, noise: 25, ignoreWhite: true }],
    ['silhouette', 'Silhouettes', { mode: 'bw', threshold: 225, paths: 60, corners: 50, noise: 25, ignoreWhite: true }],
    ['lineArt', 'Line Art', { mode: 'bw', threshold: 128, paths: 60, corners: 60, noise: 10, fills: false, strokes: true, stroke: 10, ignoreWhite: true, res: 1200 }]
  ];
  /* the colours a Full Tone palette gives, whatever the Colors slider says */
  const FULL_TONE = 48;

  function settings(p) {
    const o = {};
    Object.keys(BASE).forEach(function (k) { o[k] = p && p[k] != null ? p[k] : BASE[k]; });
    o.preset = p && p.preset ? p.preset : 'default';
    /* whatever was stored or typed, in range: a saved document or a hand
       edit never makes the tracing misbehave */
    if (o.mode !== 'color' && o.mode !== 'gray' && o.mode !== 'bw') o.mode = BASE.mode;
    if (o.palette !== 'auto' && o.palette !== 'limited' && o.palette !== 'full') o.palette = BASE.palette;
    if (o.method !== 'abutting' && o.method !== 'overlapping') o.method = BASE.method;
    LIMITS.forEach(function (l) {
      const v = +o[l[0]];
      o[l[0]] = isFinite(v) ? Math.round(Math.min(l[2], Math.max(l[1], v))) : BASE[l[0]];
    });
    o.fills = !!o.fills; o.strokes = !!o.strokes; o.ignoreWhite = !!o.ignoreWhite;
    if (!o.fills && !o.strokes) o.fills = true;
    return o;
  }
  /* each number's range: [name, lowest, highest] */
  const LIMITS = [['colors', 2, 256], ['threshold', 0, 255], ['paths', 0, 100], ['corners', 0, 100],
    ['noise', 1, 100], ['stroke', 1, 100], ['res', 64, 4000], ['blur', 0, 4]];
  function preset(id) {
    for (let i = 0; i < PRESETS.length; i++) {
      if (PRESETS[i][0] === id) { const o = settings(PRESETS[i][2]); o.preset = id; return o; }
    }
    return null;
  }

  /* ---------------- small helpers ---------------- */

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function hex(r, g, b) {
    return '#' + ((1 << 24) | (clamp(Math.round(r), 0, 255) << 16) | (clamp(Math.round(g), 0, 255) << 8) |
      clamp(Math.round(b), 0, 255)).toString(16).slice(1).toUpperCase();
  }
  /* the same picture traces the same every time: no Math.random */
  function rng(seed) {
    let s = seed >>> 0 || 1;
    return function () { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  }
  function lum(r, g, b) { return 0.299 * r + 0.587 * g + 0.114 * b; }
  /* colour distance, the eye weighting green most and blue least */
  function cdist(r1, g1, b1, r2, g2, b2) {
    const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
    return 2 * dr * dr + 4 * dg * dg + 3 * db * db;
  }

  /* a light 3×3 box blur, for photographs: fewer specks to trace */
  function blur(px, w, h) {
    const out = new Uint8ClampedArray(px.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const o = (yy * w + xx) * 4;
            r += px[o]; g += px[o + 1]; b += px[o + 2]; n++;
          }
        }
        const o = (y * w + x) * 4;
        out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = px[o + 3];
      }
    }
    return out;
  }

  /* ---------------- 1. colours ---------------- */

  const NONE = 255;            /* a transparent pixel: not traced */

  /* k-means over a sample of the opaque pixels, seeded k-means++ style */
  function kmeans(px, n, k, merge) {
    const step = Math.max(1, Math.floor(n / 60000));
    const smp = [];
    for (let i = 0; i < n; i += step) {
      const o = i * 4;
      if (px[o + 3] >= 128) smp.push(px[o], px[o + 1], px[o + 2]);
    }
    const m = smp.length / 3;
    if (!m) return [];
    k = Math.max(1, Math.min(k, m));
    const rnd = rng(0x9E3779B9 ^ m ^ k);
    const C = [];
    let f = Math.floor(rnd() * m);
    C.push([smp[f * 3], smp[f * 3 + 1], smp[f * 3 + 2]]);
    const d2 = new Float64Array(m).fill(Infinity);
    while (C.length < k) {
      const c = C[C.length - 1];
      let tot = 0;
      for (let i = 0; i < m; i++) {
        const d = cdist(smp[i * 3], smp[i * 3 + 1], smp[i * 3 + 2], c[0], c[1], c[2]);
        if (d < d2[i]) d2[i] = d;
        tot += d2[i];
      }
      if (!tot) break;                       /* fewer colours in it than asked for */
      let r = rnd() * tot;
      f = m - 1;
      for (let i = 0; i < m; i++) { r -= d2[i]; if (r <= 0) { f = i; break; } }
      C.push([smp[f * 3], smp[f * 3 + 1], smp[f * 3 + 2]]);
    }
    const as = new Int32Array(m).fill(-1);
    for (let it = 0; it < 14; it++) {
      let moved = 0;
      const sum = C.map(function () { return [0, 0, 0, 0]; });
      for (let i = 0; i < m; i++) {
        const r = smp[i * 3], g = smp[i * 3 + 1], b = smp[i * 3 + 2];
        let best = 0, bd = Infinity;
        for (let c = 0; c < C.length; c++) {
          const d = cdist(r, g, b, C[c][0], C[c][1], C[c][2]);
          if (d < bd) { bd = d; best = c; }
        }
        if (as[i] !== best) { as[i] = best; moved++; }
        const s = sum[best]; s[0] += r; s[1] += g; s[2] += b; s[3]++;
      }
      for (let c = 0; c < C.length; c++) {
        const s = sum[c];
        if (s[3]) C[c] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
      }
      if (!moved) break;
    }
    /* clusters left empty go */
    const used = new Uint8Array(C.length);
    for (let i = 0; i < m; i++) used[as[i]] = 1;
    let out = C.filter(function (c, i) { return used[i]; });
    /* Automatic: colours the eye cannot tell apart are one */
    if (merge) {
      let again = true;
      while (again && out.length > 1) {
        again = false;
        for (let i = 0; i < out.length && !again; i++) {
          for (let j = i + 1; j < out.length; j++) {
            if (cdist(out[i][0], out[i][1], out[i][2], out[j][0], out[j][1], out[j][2]) < 9 * 300) {
              out[i] = [(out[i][0] + out[j][0]) / 2, (out[i][1] + out[j][1]) / 2, (out[i][2] + out[j][2]) / 2];
              out.splice(j, 1); again = true; break;
            }
          }
        }
      }
    }
    return out;
  }

  /* each pixel's colour, as an index into the palette (NONE: transparent) */
  function quantize(px, w, h, p) {
    const n = w * h, lab = new Uint8Array(n);
    let pal;
    if (p.mode === 'bw') {
      const t = clamp(p.threshold, 0, 255);
      pal = [[0, 0, 0], [255, 255, 255]];
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        lab[i] = px[o + 3] < 128 ? NONE : lum(px[o], px[o + 1], px[o + 2]) < t ? 0 : 1;
      }
    } else if (p.mode === 'gray') {
      const k = clamp(Math.round(p.colors), 2, 64);
      const hist = new Float64Array(256);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        if (px[o + 3] >= 128) hist[Math.round(lum(px[o], px[o + 1], px[o + 2]))]++;
      }
      /* one-dimensional k-means over the histogram, from evenly spread levels */
      let L = [];
      for (let c = 0; c < k; c++) L.push(((c + 0.5) / k) * 255);
      for (let it = 0; it < 30; it++) {
        const s = new Float64Array(k), cnt = new Float64Array(k);
        for (let v = 0; v < 256; v++) {
          if (!hist[v]) continue;
          let best = 0;
          for (let c = 1; c < k; c++) if (Math.abs(v - L[c]) < Math.abs(v - L[best])) best = c;
          s[best] += v * hist[v]; cnt[best] += hist[v];
        }
        let moved = false;
        for (let c = 0; c < k; c++) {
          if (!cnt[c]) continue;
          const nv = s[c] / cnt[c];
          if (Math.abs(nv - L[c]) > 0.01) moved = true;
          L[c] = nv;
        }
        if (!moved) break;
      }
      L = L.slice().sort(function (a, b) { return a - b; });
      const lut = new Uint8Array(256);
      for (let v = 0; v < 256; v++) {
        let best = 0;
        for (let c = 1; c < k; c++) if (Math.abs(v - L[c]) < Math.abs(v - L[best])) best = c;
        lut[v] = best;
      }
      pal = L.map(function (v) { return [v, v, v]; });
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        lab[i] = px[o + 3] < 128 ? NONE : lut[Math.round(lum(px[o], px[o + 1], px[o + 2]))];
      }
    } else {
      const k = p.palette === 'full' ? FULL_TONE : clamp(Math.round(p.colors), 2, 30);
      pal = kmeans(px, n, k, p.palette === 'auto');
      if (!pal.length) pal = [[0, 0, 0]];
      /* nearest colour, remembered for every colour 2 bits coarser */
      const memo = new Int16Array(1 << 18).fill(-1);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        if (px[o + 3] < 128) { lab[i] = NONE; continue; }
        const r = px[o], g = px[o + 1], b = px[o + 2];
        const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
        let best = memo[key];
        if (best < 0) {
          let bd = Infinity;
          for (let c = 0; c < pal.length; c++) {
            const d = cdist(r, g, b, pal[c][0], pal[c][1], pal[c][2]);
            if (d < bd) { bd = d; best = c; }
          }
          memo[key] = best;
        }
        lab[i] = best;
      }
    }
    return { lab: lab, pal: pal };
  }

  /* ---------------- 2. patches and noise ---------------- */

  /* the patches: pixels of one colour touching side by side (not corner to
     corner, as Illustrator's do) */
  function components(lab, w, h) {
    const n = w * h, comp = new Int32Array(n).fill(-1), q = new Int32Array(n);
    const area = [], clab = [];
    let nc = 0;
    for (let s = 0; s < n; s++) {
      if (comp[s] >= 0) continue;
      const L = lab[s];
      let head = 0, tail = 0;
      q[tail++] = s; comp[s] = nc;
      while (head < tail) {
        const p = q[head++], x = p % w;
        if (x > 0 && comp[p - 1] < 0 && lab[p - 1] === L) { comp[p - 1] = nc; q[tail++] = p - 1; }
        if (x < w - 1 && comp[p + 1] < 0 && lab[p + 1] === L) { comp[p + 1] = nc; q[tail++] = p + 1; }
        if (p >= w && comp[p - w] < 0 && lab[p - w] === L) { comp[p - w] = nc; q[tail++] = p - w; }
        if (p + w < n && comp[p + w] < 0 && lab[p + w] === L) { comp[p + w] = nc; q[tail++] = p + w; }
      }
      area.push(tail); clab.push(L); nc++;
    }
    return { comp: comp, n: nc, area: area, lab: clab };
  }

  /* specks smaller than `noise` pixels take the colour they border most */
  function denoise(lab, w, h, noise) {
    if (noise <= 1) return components(lab, w, h);
    for (let pass = 0; pass < 4; pass++) {
      const C = components(lab, w, h), comp = C.comp, n = w * h;
      const small = new Uint8Array(C.n);
      let any = false;
      for (let c = 0; c < C.n; c++) if (C.area[c] < noise && C.lab[c] !== NONE) { small[c] = 1; any = true; }
      if (!any) return C;
      const votes = new Map();
      const vote = function (c, q) {
        const c2 = comp[q];
        if (c2 === c) return;
        const L = lab[q];
        if (L === NONE) return;
        let v = votes.get(c);
        if (!v) { v = new Map(); votes.set(c, v); }
        /* a big neighbour counts for more than another speck */
        v.set(L, (v.get(L) || 0) + (small[c2] ? 1 : 3));
      };
      for (let p = 0; p < n; p++) {
        const c = comp[p];
        if (!small[c]) continue;
        const x = p % w;
        if (x > 0) vote(c, p - 1);
        if (x < w - 1) vote(c, p + 1);
        if (p >= w) vote(c, p - w);
        if (p + w < n) vote(c, p + w);
      }
      const to = new Int16Array(C.n).fill(-1);
      votes.forEach(function (v, c) {
        let best = -1, bn = -1;
        v.forEach(function (cnt, L) { if (cnt > bn) { bn = cnt; best = L; } });
        to[c] = best;
      });
      let changed = false;
      for (let p = 0; p < n; p++) {
        const t = to[comp[p]];
        if (t >= 0 && lab[p] !== t) { lab[p] = t; changed = true; }
      }
      if (!changed) return C;
    }
    return components(lab, w, h);
  }

  /* ---------------- 3. outlines ---------------- */

  /* Each patch's edge, followed along the pixel grid with the patch on the
     right (clockwise on screen, y down): its outside comes back with a
     positive area, a hole with a negative one. Where a patch touches itself
     corner to corner the walk keeps to the pixel it came along, so the two
     stay apart. `want[c]`: patch c is traced. */
  function outlines(comp, w, h, want) {
    const vis = new Uint8Array(w * h), loops = [];
    const at = function (x, y) { return x < 0 || y < 0 || x >= w || y >= h ? -1 : comp[y * w + x]; };
    /* sides 0 top, 1 right, 2 bottom, 3 left */
    const DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
    const VX = [0, 1, 1, 0], VY = [0, 0, 1, 1];   /* where a side's edge starts */
    const edge = function (x, y, s, c) { return at(x + DX[s], y + DY[s]) !== c; };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x, c = comp[p];
        if (!want[c]) continue;
        for (let s = 0; s < 4; s++) {
          if (vis[p] & (1 << s) || !edge(x, y, s, c)) continue;
          const pts = [];
          const nb = at(x + DX[s], y + DY[s]);
          let cx = x, cy = y, cs = s, area = 0;
          do {
            vis[cy * w + cx] |= 1 << cs;
            pts.push(cx + VX[cs], cy + VY[cs]);
            const s1 = (cs + 1) & 3;
            if (edge(cx, cy, s1, c)) cs = s1;
            else {
              const qx = cx + DX[s1], qy = cy + DY[s1];
              if (edge(qx, qy, cs, c)) { cx = qx; cy = qy; }
              else { cx = qx + DX[cs]; cy = qy + DY[cs]; cs = (cs + 3) & 3; }
            }
          } while (cx !== x || cy !== y || cs !== s);
          for (let i = 0, m = pts.length; i < m; i += 2) {
            const j = (i + 2) % m;
            area += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
          }
          loops.push({ c: c, pts: pts, area: area / 2, nb: nb });
        }
      }
    }
    return loops;
  }

  /* ---------------- 4. paths ---------------- */

  /* corners: where the line through k points either side turns more than
     `deg`, and more than anywhere near it */
  function findCorners(P, closed, deg) {
    const n = P.length, out = new Uint8Array(n);
    if (n < 3) return out;
    const k = n < 12 ? 1 : n < 40 ? 2 : 3;
    const lim = Math.cos(deg * Math.PI / 180);
    const turn = new Float64Array(n).fill(1);
    for (let i = 0; i < n; i++) {
      if (!closed && (i < k || i >= n - k)) continue;
      const a = P[(i - k + n) % n], b = P[i], c = P[(i + k) % n];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (!lu || !lv) continue;
      turn[i] = (ux * vx + uy * vy) / (lu * lv);        /* cosine: smaller turns more */
    }
    for (let i = 0; i < n; i++) {
      if (turn[i] > lim) continue;
      let best = true;
      for (let d = 1; d <= k && best; d++) {
        const l = closed ? (i - d + n) % n : i - d, r = closed ? (i + d) % n : i + d;
        if (l >= 0 && turn[l] < turn[i]) best = false;
        if (r < n && (turn[r] < turn[i] || (turn[r] === turn[i] && d === 1 && out[r]))) best = false;
      }
      if (best) out[i] = 1;
    }
    return out;
  }

  /* smoothing, a corner and the ends of an open line staying put */
  function smooth(P, fixed, closed, passes) {
    const n = P.length;
    for (let s = 0; s < passes; s++) {
      const Q = P.map(function (q) { return [q[0], q[1]]; });
      for (let i = 0; i < n; i++) {
        if (fixed[i] || (!closed && (i === 0 || i === n - 1))) continue;
        const a = P[(i - 1 + n) % n], c = P[(i + 1) % n];
        Q[i] = [0.25 * a[0] + 0.5 * P[i][0] + 0.25 * c[0], 0.25 * a[1] + 0.5 * P[i][1] + 0.25 * c[1]];
      }
      P = Q;
    }
    return P;
  }

  function sub(a, b) { return [a[0] - b[0], a[1] - b[1]]; }
  function add(a, b) { return [a[0] + b[0], a[1] + b[1]]; }
  function mul(a, k) { return [a[0] * k, a[1] * k]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1]; }
  function unit(a) { const l = Math.hypot(a[0], a[1]); return l ? [a[0] / l, a[1] / l] : [0, 0]; }

  function bez(b, t) {
    const s = 1 - t;
    const k0 = s * s * s, k1 = 3 * s * s * t, k2 = 3 * s * t * t, k3 = t * t * t;
    return [k0 * b[0][0] + k1 * b[1][0] + k2 * b[2][0] + k3 * b[3][0], k0 * b[0][1] + k1 * b[1][1] + k2 * b[2][1] + k3 * b[3][1]];
  }
  function bez1(b, t) {
    const s = 1 - t;
    return [
      3 * s * s * (b[1][0] - b[0][0]) + 6 * s * t * (b[2][0] - b[1][0]) + 3 * t * t * (b[3][0] - b[2][0]),
      3 * s * s * (b[1][1] - b[0][1]) + 6 * s * t * (b[2][1] - b[1][1]) + 3 * t * t * (b[3][1] - b[2][1])
    ];
  }
  function bez2(b, t) {
    const s = 1 - t;
    return [
      6 * s * (b[2][0] - 2 * b[1][0] + b[0][0]) + 6 * t * (b[3][0] - 2 * b[2][0] + b[1][0]),
      6 * s * (b[2][1] - 2 * b[1][1] + b[0][1]) + 6 * t * (b[3][1] - 2 * b[2][1] + b[1][1])
    ];
  }

  /* Schneider's least-squares fit: the one cubic through the points' ends,
     leaving along tl and arriving along -tr, that passes closest to them */
  function generate(P, u, tl, tr) {
    const a = P[0], z = P[P.length - 1];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = 0; i < P.length; i++) {
      const t = u[i], s = 1 - t;
      const b0 = s * s * s, b1 = 3 * s * s * t, b2 = 3 * s * t * t, b3 = t * t * t;
      const A0 = mul(tl, b1), A1 = mul(tr, b2);
      c00 += dot(A0, A0); c01 += dot(A0, A1); c11 += dot(A1, A1);
      const tmp = sub(P[i], add(mul(a, b0 + b1), mul(z, b2 + b3)));
      x0 += dot(A0, tmp); x1 += dot(A1, tmp);
    }
    const det = c00 * c11 - c01 * c01;
    let al = det ? (x0 * c11 - x1 * c01) / det : 0;
    let ar = det ? (c00 * x1 - c01 * x0) / det : 0;
    const seg = Math.hypot(z[0] - a[0], z[1] - a[1]), eps = 1e-6 * seg;
    if (al < eps || ar < eps || al > seg * 3 || ar > seg * 3) al = ar = seg / 3;
    return [a, add(a, mul(tl, al)), add(z, mul(tr, ar)), z];
  }
  function worst(P, b, u) {
    let max = 0, at = Math.floor(P.length / 2);
    for (let i = 1; i < P.length - 1; i++) {
      const q = bez(b, u[i]), d = (q[0] - P[i][0]) * (q[0] - P[i][0]) + (q[1] - P[i][1]) * (q[1] - P[i][1]);
      if (d >= max) { max = d; at = i; }
    }
    return { err: max, at: at };
  }
  function chordU(P) {
    const u = [0];
    for (let i = 1; i < P.length; i++) u.push(u[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
    const L = u[u.length - 1] || 1;
    return u.map(function (v) { return v / L; });
  }
  function reparam(P, b, u) {
    return u.map(function (t, i) {
      const d = sub(bez(b, t), P[i]), q1 = bez1(b, t), q2 = bez2(b, t);
      const num = dot(d, q1), den = dot(q1, q1) + dot(d, q2);
      if (!den) return t;
      return clamp(t - num / den, 0, 1);
    });
  }
  function fitCubic(P, tl, tr, err2, out, depth) {
    const a = P[0], z = P[P.length - 1];
    if (P.length === 2 || depth > 24) {
      const d = Math.hypot(z[0] - a[0], z[1] - a[1]) / 3;
      out.push([a, add(a, mul(tl, d)), add(z, mul(tr, d)), z]);
      return;
    }
    let u = chordU(P);
    let b = generate(P, u, tl, tr), w = worst(P, b, u);
    if (w.err <= err2) { out.push(b); return; }
    if (w.err <= err2 * 16) {
      for (let i = 0; i < 12; i++) {
        u = reparam(P, b, u);
        b = generate(P, u, tl, tr); w = worst(P, b, u);
        if (w.err <= err2) { out.push(b); return; }
      }
    }
    const at = clamp(w.at, 1, P.length - 2);
    let tc = unit(sub(P[at - 1], P[at + 1]));
    if (!tc[0] && !tc[1]) tc = unit([-(P[at][1] - P[at - 1][1]), P[at][0] - P[at - 1][0]]);
    fitCubic(P.slice(0, at + 1), tl, tc, err2, out, depth + 1);
    fitCubic(P.slice(at), mul(tc, -1), tr, err2, out, depth + 1);
  }

  /* the run's points all within the error of the line from end to end */
  function straight(P, err) {
    const a = P[0], z = P[P.length - 1];
    const dx = z[0] - a[0], dy = z[1] - a[1], L = Math.hypot(dx, dy);
    if (!L) return false;
    for (let i = 1; i < P.length - 1; i++) {
      if (Math.abs((P[i][0] - a[0]) * dy - (P[i][1] - a[1]) * dx) / L > err) return false;
    }
    return true;
  }
  /* the direction the run leaves its first point in, over a few points */
  function tangent(P, from, dir, n) {
    const k = Math.min(3, n - 1);
    let t = [0, 0];
    for (let j = 1; j <= k; j++) t = add(t, unit(sub(P[from + dir * j], P[from])));
    return unit(t);
  }

  /** Points to Béziers, in the Pen path's flat form. `fixed`: the corners,
      found already, or null to find them. */
  function fitPath(P, closed, fixed, o) {
    const n = P.length;
    if (n < 2) return null;
    if (!fixed) fixed = findCorners(P, closed, o.cornerDeg);
    P = smooth(P, fixed, closed, o.smooth);
    const err = o.err, err2 = err * err;
    const segs = [];
    const run = function (Q) {
      if (Q.length === 2 || straight(Q, err)) {
        segs.push([Q[0], Q[0], Q[Q.length - 1], Q[Q.length - 1]]);
        return;
      }
      fitCubic(Q, tangent(Q, 0, 1, Q.length), tangent(Q, Q.length - 1, -1, Q.length), err2, segs, 0);
    };
    const cs = [];
    for (let i = 0; i < n; i++) if (fixed[i]) cs.push(i);
    if (closed) {
      if (!cs.length) {
        /* smooth all round: one seam, the same direction both sides of it */
        const Q = P.concat([P[0]]);
        const t = unit(add(tangent(Q, 0, 1, Q.length), mul(tangent(Q, Q.length - 1, -1, Q.length), -1)));
        if (straight(Q, err) || n < 3) run(Q);
        else fitCubic(Q, t, mul(t, -1), err2, segs, 0);
      } else {
        for (let j = 0; j < cs.length; j++) {
          const a = cs[j], b = cs[(j + 1) % cs.length];
          const Q = [];
          for (let i = a; ; i = (i + 1) % n) { Q.push(P[i]); if (i === b && Q.length > 1) break; if (Q.length > n + 1) break; }
          if (Q.length >= 2) run(Q);
        }
      }
    } else {
      if (!fixed[0]) cs.unshift(0);
      if (!fixed[n - 1]) cs.push(n - 1);
      for (let j = 0; j + 1 < cs.length; j++) {
        const Q = P.slice(cs[j], cs[j + 1] + 1);
        if (Q.length >= 2) run(Q);
      }
    }
    if (!segs.length) return null;
    /* a closed path is at least two segments, as the Pen path has it */
    if (closed && segs.length === 1) {
      const b = segs[0];
      const m = function (p, q) { return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; };
      const ab = m(b[0], b[1]), bc = m(b[1], b[2]), cd = m(b[2], b[3]), abc = m(ab, bc), bcd = m(bc, cd), mid = m(abc, bcd);
      segs.splice(0, 1, [b[0], ab, abc, mid], [mid, bcd, cd, b[3]]);
    }
    const r = function (v) { return Math.round(v * 100) / 100; };
    const out = [r(segs[0][0][0]), r(segs[0][0][1])];
    segs.forEach(function (b) { out.push(r(b[1][0]), r(b[1][1]), r(b[2][0]), r(b[2][1]), r(b[3][0]), r(b[3][1])); });
    if (closed) { out[out.length - 2] = out[0]; out[out.length - 1] = out[1]; }
    return out;
  }

  /* an outline on the pixel grid to a path: the corners at the grid's own
     corners, the edges between them through their midpoints (which lie on
     a slope, where the grid's steps do not) */
  function fitOutline(V, o, grow, w, h) {
    const n = V.length / 2;
    const raw = [];
    for (let i = 0; i < n; i++) raw.push([V[i * 2], V[i * 2 + 1]]);
    const isC = findCorners(raw, true, o.cornerDeg);
    let P = [], F = [];
    for (let i = 0; i < n; i++) {
      const a = raw[i], b = raw[(i + 1) % n];
      if (isC[i]) { P.push(a); F.push(1); }
      P.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); F.push(0);
    }
    if (grow) {
      /* Overlapping: out by a hair (to the left of the way round), so the
         stacked paths cover the seams between them */
      const m = P.length;
      P = P.map(function (q, i) {
        const t = unit(sub(P[(i + 1) % m], P[(i - 1 + m) % m]));
        return [clamp(q[0] + t[1] * grow, 0, w), clamp(q[1] - t[0] * grow, 0, h)];
      });
    }
    return fitPath(P, true, Uint8Array.from(F), o);
  }

  /* ---------------- 5. strokes ---------------- */

  /* distance to the patch's edge (chamfer 3-4: 3 a step, 4 a diagonal) */
  function chamfer(mask, w, h) {
    const n = w * h, d = new Uint16Array(n), BIG = 65000;
    for (let p = 0; p < n; p++) d[p] = mask[p] ? BIG : 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (!d[p]) continue;
        let v = d[p];
        v = Math.min(v, x > 0 ? d[p - 1] + 3 : 3, y > 0 ? d[p - w] + 3 : 3);
        v = Math.min(v, x > 0 && y > 0 ? d[p - w - 1] + 4 : 4, x < w - 1 && y > 0 ? d[p - w + 1] + 4 : 4);
        d[p] = v;
      }
    }
    for (let y = h - 1; y >= 0; y--) {
      for (let x = w - 1; x >= 0; x--) {
        const p = y * w + x;
        if (!d[p]) continue;
        let v = d[p];
        v = Math.min(v, x < w - 1 ? d[p + 1] + 3 : 3, y < h - 1 ? d[p + w] + 3 : 3);
        v = Math.min(v, x < w - 1 && y < h - 1 ? d[p + w + 1] + 4 : 4, x > 0 && y < h - 1 ? d[p + w - 1] + 4 : 4);
        d[p] = v;
      }
    }
    return d;
  }

  /* Zhang–Suen thinning, down to a line one pixel wide */
  function thin(mask, w, h) {
    const n = w * h;
    let list = [];
    for (let p = 0; p < n; p++) if (mask[p]) list.push(p);
    const g = function (x, y) { return x < 0 || y < 0 || x >= w || y >= h ? 0 : mask[y * w + x]; };
    for (let iter = 0; iter < 200; iter++) {
      let changed = false;
      for (let sub2 = 0; sub2 < 2; sub2++) {
        const del = [];
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          if (!mask[p]) continue;
          const x = p % w, y = (p - x) / w;
          const p2 = g(x, y - 1), p3 = g(x + 1, y - 1), p4 = g(x + 1, y), p5 = g(x + 1, y + 1);
          const p6 = g(x, y + 1), p7 = g(x - 1, y + 1), p8 = g(x - 1, y), p9 = g(x - 1, y - 1);
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A = (!p2 && p3 ? 1 : 0) + (!p3 && p4 ? 1 : 0) + (!p4 && p5 ? 1 : 0) + (!p5 && p6 ? 1 : 0) +
            (!p6 && p7 ? 1 : 0) + (!p7 && p8 ? 1 : 0) + (!p8 && p9 ? 1 : 0) + (!p9 && p2 ? 1 : 0);
          if (A !== 1) continue;
          if (sub2 === 0 ? (p2 && p4 && p6) || (p4 && p6 && p8) : (p2 && p4 && p8) || (p2 && p6 && p8)) continue;
          del.push(p);
        }
        for (let i = 0; i < del.length; i++) mask[del[i]] = 0;
        if (del.length) changed = true;
      }
      list = list.filter(function (p) { return mask[p]; });
      if (!changed) break;
    }
    return mask;
  }

  /* The thinned lines, as runs of pixel centres from end or fork to end or
     fork, and loops. Neighbours are m-adjacent: a corner neighbour counts
     only where no side neighbour already joins the two, so a turn in a line
     is not read as a fork. */
  function skeletonRuns(sk, w, h) {
    const n = w * h;
    const on = function (x, y) { return x >= 0 && y >= 0 && x < w && y < h && sk[y * w + x] === 1; };
    const nbs = function (p) {
      const x = p % w, y = (p - x) / w, out = [];
      const N = on(x, y - 1), E = on(x + 1, y), S = on(x, y + 1), W = on(x - 1, y);
      if (N) out.push(p - w); if (E) out.push(p + 1); if (S) out.push(p + w); if (W) out.push(p - 1);
      if (on(x + 1, y - 1) && !N && !E) out.push(p - w + 1);
      if (on(x + 1, y + 1) && !S && !E) out.push(p + w + 1);
      if (on(x - 1, y + 1) && !S && !W) out.push(p + w - 1);
      if (on(x - 1, y - 1) && !N && !W) out.push(p - w - 1);
      return out;
    };
    const deg = new Uint8Array(n), seen = new Uint8Array(n);
    const px = [];
    for (let p = 0; p < n; p++) if (sk[p] === 1) { px.push(p); deg[p] = nbs(p).length; }
    const done = new Set();
    const key = function (a, b) { return a < b ? a * n + b : b * n + a; };
    const runs = [];
    px.forEach(function (a) {
      if (deg[a] === 2) return;
      if (deg[a] === 0) { seen[a] = 1; runs.push({ pts: [a], closed: false }); return; }
      nbs(a).forEach(function (b) {
        if (done.has(key(a, b))) return;
        done.add(key(a, b));
        const run = [a, b];
        seen[a] = seen[b] = 1;
        let prev = a, cur = b;
        while (deg[cur] === 2) {
          const nx = nbs(cur).filter(function (q) { return q !== prev; })[0];
          if (nx == null || done.has(key(cur, nx))) break;
          done.add(key(cur, nx));
          run.push(nx); seen[nx] = 1;
          prev = cur; cur = nx;
        }
        runs.push({ pts: run, closed: false });
      });
    });
    /* what is left is loops: every pixel on them has two neighbours */
    px.forEach(function (s) {
      if (seen[s] || deg[s] !== 2) return;
      const run = [s];
      seen[s] = 1;
      let prev = -1, cur = s;
      for (;;) {
        const nx = nbs(cur).filter(function (q) { return q !== prev; })[0];
        if (nx == null || nx === s || seen[nx]) break;
        run.push(nx); seen[nx] = 1;
        prev = cur; cur = nx;
      }
      runs.push({ pts: run, closed: run.length > 2 });
    });
    return runs;
  }

  /* ---------------- the whole trace ---------------- */

  /** img: { width, height, data (RGBA) }; p: the settings (Image Trace's
      panel, or a preset's). Comes back with { w, h, items, stats }: items
      bottom first, each { f: fill or null, s: stroke or null, sw: its width
      in pixels, l: its paths }, more than one path being a compound path
      (an outside and its holes). */
  function trace(img, p, onStep) {
    p = settings(p);
    const w = img.width, h = img.height, n = w * h;
    const step = onStep || function () {};
    let px = img.data;
    if (p.blur) px = blur(px, w, h);
    step('Colours', 0.1);
    const Q = quantize(px, w, h, p);
    const lab = Q.lab, pal = Q.pal;
    step('Noise', 0.3);
    const C = denoise(lab, w, h, Math.max(1, Math.round(p.noise)));
    /* the colours left out: transparent, and white where Ignore White is on */
    const skip = new Uint8Array(256);
    skip[NONE] = 1;
    if (p.ignoreWhite) {
      pal.forEach(function (c, i) { if (c[0] >= 235 && c[1] >= 235 && c[2] >= 235) skip[i] = 1; });
    }
    const o = {
      /* never tighter than half a pixel: closer than that, a path would
         follow the pixels' own steps, not the shape they make */
      err: 0.5 + 2 * Math.pow(1 - clamp(p.paths, 0, 100) / 100, 1.3),
      cornerDeg: 30 + (1 - clamp(p.corners, 0, 100) / 100) * 120,
      smooth: p.paths >= 85 ? 1 : 2
    };
    const want = new Uint8Array(C.n);
    for (let c = 0; c < C.n; c++) want[c] = skip[C.lab[c]] ? 0 : 1;

    const items = [];
    /* Strokes: the patches narrow enough to be a line */
    const strokes = [];
    if (p.strokes) {
      step('Strokes', 0.45);
      const maxW = Math.max(1, p.stroke) * 3;          /* in chamfer units, full width */
      const byLab = {};
      for (let c = 0; c < C.n; c++) if (want[c]) (byLab[C.lab[c]] = byLab[C.lab[c]] || []).push(c);
      Object.keys(byLab).forEach(function (L) {
        L = +L;
        const mask = new Uint8Array(n);
        for (let q = 0; q < n; q++) if (lab[q] === L) mask[q] = 1;
        const dt = chamfer(mask, w, h);
        const maxD = new Uint16Array(C.n);
        for (let q = 0; q < n; q++) { const c = C.comp[q]; if (mask[q] && dt[q] > maxD[c]) maxD[c] = dt[q]; }
        const thinM = new Uint8Array(n);
        let any = false;
        byLab[L].forEach(function (c) { if (maxD[c] * 2 - 3 <= maxW) { want[c] = 0; any = true; } });
        if (!any) return;
        for (let q = 0; q < n; q++) if (mask[q] && !want[C.comp[q]]) thinM[q] = 1;
        thin(thinM, w, h);
        const col = pal[L];
        skeletonRuns(thinM, w, h).forEach(function (run) {
          const pts = run.pts;
          let dsum = 0;
          pts.forEach(function (q) { dsum += dt[q]; });
          const sw = Math.max(1, Math.round(((dsum / pts.length) * 2 - 3) / 3 * 10) / 10);
          let P = pts.map(function (q) { const x = q % w; return [x + 0.5, (q - x) / w + 0.5]; });
          if (P.length === 1) P = [P[0], [P[0][0] + 0.01, P[0][1]]];
          const d = fitPath(P, run.closed, null, o);
          if (d) strokes.push({ f: null, s: hex(col[0], col[1], col[2]), sw: sw, l: [d] });
        });
      });
    }

    step('Outlines', 0.6);
    const loops = outlines(C.comp, w, h, want);
    /* each patch: its outside and its holes */
    const shapes = new Map();
    loops.forEach(function (lp) {
      let sh = shapes.get(lp.c);
      if (!sh) { sh = { out: null, holes: [] }; shapes.set(lp.c, sh); }
      if (lp.area > 0 && (!sh.out || lp.area > sh.out.area)) { if (sh.out) sh.holes.push(sh.out); sh.out = lp; }
      else sh.holes.push(lp);
    });
    step('Paths', 0.75);
    const stack = p.method === 'overlapping';
    const fills = [];
    shapes.forEach(function (sh, c) {
      if (!sh.out) return;
      const col = pal[C.lab[c]];
      const d = fitOutline(sh.out.pts, o, stack ? 0.5 : 0, w, h);
      if (!d) return;
      const l = [d];
      sh.holes.forEach(function (hl) {
        /* stacked, a hole is filled by what is painted over it, unless what
           shows through it is left out (transparent, or white ignored) */
        if (stack && hl.nb >= 0 && want[hl.nb]) return;
        const hd = fitOutline(hl.pts, o, 0, w, h);
        if (hd) l.push(hd);
      });
      fills.push({ f: hex(col[0], col[1], col[2]), s: null, sw: 0, l: l, a: sh.out.area });
    });
    /* biggest first, at the bottom: what lies in a hole comes over it */
    fills.sort(function (a, b) { return b.a - a.a; });
    fills.forEach(function (f) { delete f.a; items.push(f); });
    strokes.forEach(function (s) { items.push(s); });

    let anchors = 0;
    const cols = {};
    items.forEach(function (it) {
      it.l.forEach(function (d) { anchors += (d.length - 2) / 6 + 1; });
      cols[it.f || it.s] = 1;
    });
    step('Done', 1);
    return { w: w, h: h, items: items, stats: { paths: items.length, anchors: Math.round(anchors), colors: Object.keys(cols).length } };
  }

  const API = { trace: trace, presets: PRESETS, settings: settings, preset: preset, BASE: BASE,
    /* for the tests */
    _: { quantize: quantize, components: components, outlines: outlines, fitPath: fitPath, findCorners: findCorners, thin: thin } };

  if (IN_WORKER) {
    /* the worker: one picture in, its paths out */
    self.onmessage = function (e) {
      const m = e.data || {};
      if (m.op !== 'trace') return;
      try {
        const img = { width: m.w, height: m.h, data: new Uint8ClampedArray(m.buf) };
        const res = trace(img, m.p, function (stage, f) { self.postMessage({ id: m.id, stage: stage, f: f }); });
        self.postMessage({ id: m.id, res: res });
      } catch (err) {
        self.postMessage({ id: m.id, err: String(err && err.message || err) });
      }
    };
  } else {
    root.ADDPDF_TRACE = API;
  }
})(typeof window !== 'undefined' ? window : this);
