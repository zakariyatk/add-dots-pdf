/* Add Dots PDF — pages saved as pictures, from the Save dialog
   ------------------------------------------------------------
   Save (core.js, #savePop) has a third format beside the two PDFs: Image,
   in the popular kinds — JPG, PNG, WebP, TIFF and BMP — each page drawn as
   it reads on screen (rotated, cropped, every mark and photo edit on it;
   core's pageCanvas, the same drawing Pages to JPG uses), at the detail
   picked (96 to 600 dpi), for all pages, this one or the ones typed.

   One page is one file. Several are one .zip of a file each, except TIFF,
   which holds them all in one multi-page .tif, as scanners and fax software
   expect. JPG and WebP take the quality picked; PNG, TIFF (Deflate) and BMP
   are lossless. Word, Excel, PowerPoint, text and CAD are the Convert tab's
   (js/convert.js): a link in the dialog goes there.

   The encoders the browser lacks (TIFF, BMP) are here, plain: a baseline
   RGB TIFF, a strip a page, Deflate-compressed when CompressionStream is
   there (Adobe Deflate, compression 8), else stored; a 24-bit BMP. */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[imgexport] core bridge missing'); return; }

  const TYPES = {
    jpg: { ext: 'jpg', mime: 'image/jpeg', name: 'JPG', q: true },
    png: { ext: 'png', mime: 'image/png', name: 'PNG' },
    webp: { ext: 'webp', mime: 'image/webp', name: 'WebP', q: true },
    tiff: { ext: 'tif', mime: 'image/tiff', name: 'TIFF', multi: true },
    bmp: { ext: 'bmp', mime: 'image/bmp', name: 'BMP' }
  };
  const EXT_RE = /\.(pdf|jpe?g|png|webp|tiff?|bmp|zip)$/i;

  /* ---------------- encoders ---------------- */

  function toBlob(cv, mime, q) {
    return new Promise(function (res, rej) {
      cv.toBlob(function (b) { b ? res(b) : rej(new Error('encode failed')); }, mime, q);
    });
  }
  function rgbOf(cv) {
    const w = cv.width, h = cv.height;
    const d = cv.getContext('2d').getImageData(0, 0, w, h).data;
    const out = new Uint8Array(w * h * 3);
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) { out[j] = d[i]; out[j + 1] = d[i + 1]; out[j + 2] = d[i + 2]; }
    return out;
  }
  /** a 24-bit BMP: rows bottom up, each padded to four bytes */
  function bmp(cv) {
    const w = cv.width, h = cv.height;
    const d = cv.getContext('2d').getImageData(0, 0, w, h).data;
    const row = (w * 3 + 3) & ~3, size = 54 + row * h;
    const b = new Uint8Array(size), v = new DataView(b.buffer);
    b[0] = 0x42; b[1] = 0x4D;
    v.setUint32(2, size, true); v.setUint32(10, 54, true);
    v.setUint32(14, 40, true); v.setInt32(18, w, true); v.setInt32(22, h, true);
    v.setUint16(26, 1, true); v.setUint16(28, 24, true);
    v.setUint32(34, row * h, true);
    const ppm = Math.round((cv.dpi || 150) / 0.0254);
    v.setInt32(38, ppm, true); v.setInt32(42, ppm, true);
    for (let y = 0; y < h; y++) {
      const o = 54 + (h - 1 - y) * row;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, k = o + x * 3;
        b[k] = d[i + 2]; b[k + 1] = d[i + 1]; b[k + 2] = d[i];
      }
    }
    return new Blob([b], { type: 'image/bmp' });
  }
  /* zlib (RFC 1950) of the bytes, where the browser can; null where not */
  async function deflate(bytes) {
    if (typeof CompressionStream !== 'function') return null;
    try {
      const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
      return new Uint8Array(await new Response(s).arrayBuffer());
    } catch (e) { return null; }
  }
  /** a baseline RGB TIFF of one or more pages ({ w, h, rgb, dpi }), one IFD and
      one strip a page, little-endian */
  async function tiff(pages) {
    const strips = [];
    let packed = true;
    for (let i = 0; i < pages.length; i++) {
      const z = await deflate(pages[i].rgb);
      if (!z) { packed = false; break; }
      strips.push(z);
    }
    if (!packed) { strips.length = 0; pages.forEach(function (p) { strips.push(p.rgb); }); }
    const N = 15;                                         /* tags an IFD */
    const ifdSize = 2 + N * 12 + 4, extra = 6 + 16;       /* BitsPerSample, two rationals */
    let size = 8;
    const at = [];
    pages.forEach(function (p, i) {
      at.push({ ifd: size, extra: size + ifdSize, strip: size + ifdSize + extra });
      size += ifdSize + extra + strips[i].length + (strips[i].length & 1);
    });
    const b = new Uint8Array(size), v = new DataView(b.buffer);
    b[0] = 0x49; b[1] = 0x49; v.setUint16(2, 42, true); v.setUint32(4, 8, true);
    pages.forEach(function (p, i) {
      const a = at[i];
      let o = a.ifd;
      v.setUint16(o, N, true); o += 2;
      const tag = function (id, type, count, value) {
        v.setUint16(o, id, true); v.setUint16(o + 2, type, true); v.setUint32(o + 4, count, true);
        if (type === 3 && count === 1) v.setUint16(o + 8, value, true); else v.setUint32(o + 8, value, true);
        o += 12;
      };
      tag(254, 4, 1, pages.length > 1 ? 2 : 0);          /* NewSubfileType: a page of many */
      tag(256, 4, 1, p.w);                                /* ImageWidth */
      tag(257, 4, 1, p.h);                                /* ImageLength */
      tag(258, 3, 3, a.extra);                            /* BitsPerSample 8,8,8 */
      tag(259, 3, 1, packed ? 8 : 1);                     /* Compression: Deflate, or none */
      tag(262, 3, 1, 2);                                  /* Photometric: RGB */
      tag(273, 4, 1, a.strip);                            /* StripOffsets */
      tag(277, 3, 1, 3);                                  /* SamplesPerPixel */
      tag(278, 4, 1, p.h);                                /* RowsPerStrip: the whole page */
      tag(279, 4, 1, strips[i].length);                   /* StripByteCounts */
      tag(282, 5, 1, a.extra + 6);                        /* XResolution */
      tag(283, 5, 1, a.extra + 14);                       /* YResolution */
      tag(284, 3, 1, 1);                                  /* PlanarConfiguration: chunky */
      tag(296, 3, 1, 2);                                  /* ResolutionUnit: inch */
      tag(297, 3, 2, (i & 0xFFFF) | ((pages.length & 0xFFFF) << 16)); /* PageNumber */
      v.setUint32(o, i + 1 < pages.length ? at[i + 1].ifd : 0, true);
      const e = a.extra;
      v.setUint16(e, 8, true); v.setUint16(e + 2, 8, true); v.setUint16(e + 4, 8, true);
      v.setUint32(e + 6, p.dpi, true); v.setUint32(e + 10, 1, true);
      v.setUint32(e + 14, p.dpi, true); v.setUint32(e + 18, 1, true);
      b.set(strips[i], a.strip);
    });
    return new Blob([b], { type: 'image/tiff' });
  }
  async function encode(cv, type, q) {
    if (type === 'bmp') return bmp(cv);
    if (type === 'tiff') return tiff([{ w: cv.width, h: cv.height, rgb: rgbOf(cv), dpi: cv.dpi || 150 }]);
    const t = TYPES[type];
    const blob = await toBlob(cv, t.mime, t.q ? q : undefined);
    /* a browser without WebP hands back a PNG: say so rather than misname it */
    if (blob.type && blob.type !== t.mime) throw new Error(t.name + ' is not made by this browser');
    return blob;
  }

  X.on('ready', function () {
    const S = X.S, $ = X.$;
    const box = $('saveImgOpts');
    if (!box) return;

    /* ---------------- the options ---------------- */

    const type = function () { const r = box.querySelector('input[name="saveImgType"]:checked'); return r ? r.value : 'jpg'; };
    function pages() {
      const how = $('saveImgPages').value, n = S.items.length;
      if (how === 'cur') return [Math.max(1, Math.min(n, S.current))];
      if (how === 'range') return X.parseRanges($('saveImgRange').value, n);
      return S.items.map(function (_, i) { return i + 1; });
    }
    function base() {
      /* without the kind and page this dialog put on it before */
      const n = $('saveName').value.trim().replace(EXT_RE, '').replace(/(-p\d+|-(jpg|png|webp|tif|bmp))+$/i, '');
      return n || S.baseName || 'document';
    }
    /* the name follows the kind and how many files it makes */
    function nameFor(list, t) {
      const T = TYPES[t];
      if (list.length > 1 && !T.multi) return base() + '-' + T.ext + '.zip';
      if (list.length === 1 && S.items.length > 1) return base() + '-p' + list[0] + '.' + T.ext;
      return base() + '.' + T.ext;
    }
    function note() {
      const list = pages(), t = type(), T = TYPES[t];
      $('saveImgQ').hidden = $('saveImgQLbl').hidden = !T.q;
      $('saveImgRange').hidden = $('saveImgPages').value !== 'range';
      $('saveName').value = list.length ? nameFor(list, t) : $('saveName').value;
      const n = list.length;
      $('saveImgNote').textContent = !n ? 'Type the pages: 1-3, 7, 12-15' :
        n === 1 ? 'One ' + T.name + ' of page ' + list[0] + '.' :
        T.multi ? 'One multi-page ' + T.name + ' of ' + n + ' pages.' :
        n + ' pages: one ' + T.name + ' each, together in a .zip.';
      $('saveGo').disabled = !n || busy;
    }
    let busy = false;
    function sync(on) {
      box.hidden = !on;
      if (!on) { $('saveGo').disabled = busy; return; }
      if (X.pickedPages().length > 1 && $('saveImgPages').value === 'all') {
        $('saveImgPages').value = 'range';
        $('saveImgRange').value = X.formatRanges(X.pickedPages());
      }
      note();
    }
    box.addEventListener('change', note);
    $('saveImgRange').addEventListener('input', note);
    $('saveImgRange').addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); $('saveGo').click(); } });
    $('saveOther').addEventListener('click', function () {
      X.closePops();
      const t = $('ribConvert');
      if (t) t.click();
    });

    /* ---------------- saving ---------------- */

    async function go() {
      if (busy) return;
      const list = pages(), t = type(), T = TYPES[t];
      if (!list.length) { note(); return; }
      const dpi = parseInt($('saveImgDpi').value, 10) || 150, q = parseFloat($('saveImgQ').value) || 0.92;
      const name = nameFor(list, t);
      busy = true; $('saveGo').disabled = true;
      const say = function (m) { $('saveImgNote').textContent = m; };
      const breathe = function () { return new Promise(function (r) { setTimeout(r, 0); }); };
      try {
        let blob, type2 = T.mime;
        if (list.length === 1 || T.multi) {
          if (t === 'tiff') {
            const all = [];
            for (let i = 0; i < list.length; i++) {
              say('Drawing page ' + list[i] + (list.length > 1 ? ' — ' + (i + 1) + ' of ' + list.length : '') + '…');
              await breathe();
              const cv = await X.pageCanvas(S.items[list[i] - 1], dpi);
              all.push({ w: cv.width, h: cv.height, rgb: rgbOf(cv), dpi: dpi });
              cv.width = cv.height = 1;
            }
            say('Writing the TIFF…');
            await breathe();
            blob = await tiff(all);
          } else {
            say('Drawing page ' + list[0] + '…');
            await breathe();
            const cv = await X.pageCanvas(S.items[list[0] - 1], dpi);
            cv.dpi = dpi;
            blob = await encode(cv, t, q);
            cv.width = cv.height = 1;
          }
        } else {
          const files = [];
          const pad = String(S.items.length).length;
          for (let i = 0; i < list.length; i++) {
            say('Drawing page ' + list[i] + ' — ' + (i + 1) + ' of ' + list.length + '…');
            await breathe();
            const cv = await X.pageCanvas(S.items[list[i] - 1], dpi);
            cv.dpi = dpi;
            const b = await encode(cv, t, q);
            cv.width = cv.height = 1;
            files.push({ name: base() + '-p' + String(list[i]).padStart(pad, '0') + '.' + T.ext, data: new Uint8Array(await b.arrayBuffer()) });
          }
          say('Packing ' + files.length + ' pictures into a .zip…');
          await breathe();
          blob = X.zipStore(files);
          type2 = 'application/zip';
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const done = await X.download(bytes, name, type2);
        if (done !== false) {
          X.closePops();
          X.toast('Saved <b>' + X.esc(name) + '</b>');
        }
      } catch (e) {
        console.error('[imgexport]', e);
        say((e && /not made by/.test(e.message)) ? e.message + ': pick another kind' :
          'The pages could not be made into pictures: try a lower detail, or fewer pages at a time.');
      } finally {
        busy = false;
        $('saveGo').disabled = false;
      }
    }

    X.imageSave = { sync: sync, go: go };
    /* for the tests: the encoders */
    X.imageEncode = { bmp: bmp, tiff: tiff, encode: encode, TYPES: TYPES };
  });
})();
