/* Add Dots PDF — reading a picture file, whatever its kind
   -------------------------------------------------------
   Every way a picture comes in (Insert Image, Menu > Insert > Image, a paste)
   reads it here, as a data: URL the page shows and the saved PDF can embed.

   A PDF embeds PNG and JPEG only (pdf-lib, packages/engine painters/insert.ts),
   so those two are kept exactly as they are, and every other kind the browser
   can draw (GIF, WebP, BMP, SVG, AVIF, ICO) is drawn once onto a canvas and
   kept as a PNG, transparency and all. TIFF, which browsers do not draw, is
   decoded here: baseline TIFF, its first page, uncompressed, PackBits, LZW
   or Deflate, in strips or tiles, bilevel, grey, palette, RGB or RGBA (and
   CMYK, turned to RGB), 8 bits a sample (1, 2 and 4 for grey and palette,
   16 cut to 8). Tested in apps/web/test/imgread.test.ts. */
(function (root) {
  'use strict';

  /* what the file pickers offer: every picture kind, named too, because a
     system that does not know a type would hide its files */
  const ACCEPT = 'image/*,.png,.jpg,.jpeg,.jpe,.jfif,.gif,.webp,.bmp,.dib,.svg,.avif,.ico,.tif,.tiff';

  function kindOf(name, type, b) {
    if (b && b.length >= 4) {
      if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
      if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
      if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42 && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 42)) return 'tiff';
      /* HEIC and HEIF: an ISO box 'ftyp' with a heic brand */
      if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
        const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
        if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'heic';
      }
    }
    if (/\.(tiff?)$/i.test(name || '') || /tiff/i.test(type || '')) return 'tiff';
    if (/\.(heic|heif)$/i.test(name || '') || /hei[cf]/i.test(type || '')) return 'heic';
    return 'other';
  }

  /* ---------------- TIFF ---------------- */

  /** a TIFF's bytes → Promise of { w, h, rgba }; what it cannot read, a rejection */
  function decodeTiff(buf) {
    return Promise.resolve().then(function () { return tiffPixels(buf); });
  }
  function tiffPixels(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const le = u8[0] === 0x49;
    const u16 = function (o) { return dv.getUint16(o, le); };
    const u32 = function (o) { return dv.getUint32(o, le); };
    const ifd = u32(4);
    const n = u16(ifd);
    const tags = {};
    const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 16: 8 };
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      const sz = (SIZE[type] || 1) * count;
      const at = sz <= 4 ? e + 8 : u32(e + 8);
      const vals = [];
      for (let k = 0; k < count && k < 1 << 20; k++) {
        if (type === 3 || type === 8) vals.push(u16(at + k * 2));
        else if (type === 4 || type === 9 || type === 16) vals.push(u32(at + k * (type === 16 ? 8 : 4)));
        else if (type === 5) vals.push(u32(at + k * 8) / (u32(at + k * 8 + 4) || 1));
        else vals.push(u8[at + k]);
      }
      tags[tag] = vals;
    }
    const one = function (t, d) { return tags[t] ? tags[t][0] : d; };
    const w = one(256, 0), h = one(257, 0);
    if (!w || !h) throw new Error('TIFF without a size');
    const comp = one(259, 1);
    const photo = one(262, 1);
    const spp = one(277, 1);
    const bps = tags[258] ? tags[258][0] : 1;
    const planar = one(284, 1);
    const pred = one(317, 1);
    const extra = tags[338] ? tags[338][0] : 0;
    const map = tags[320] || null;
    const tiled = !!tags[322];
    const tw = tiled ? one(322, w) : w;
    const th = tiled ? one(323, h) : one(278, h);
    const offs = tiled ? tags[324] : tags[273];
    const cnts = tiled ? tags[325] : tags[279];
    if (!offs) throw new Error('TIFF without image data');
    if (planar !== 1 && spp > 1) throw new Error('separate-plane TIFF is not supported');
    if ([1, 5, 7, 8, 32773, 32946].indexOf(comp) < 0) throw new Error('TIFF compression ' + comp + ' is not supported');
    if (comp === 7) throw new Error('JPEG-compressed TIFF is not supported');
    return Promise.all(offs.map(function (o, i) {
      const raw = u8.subarray(o, o + (cnts ? cnts[i] : u8.length - o));
      return unpack(raw, comp);
    })).then(function (blocks) {
      const rgba = new Uint8ClampedArray(w * h * 4);
      const rowBytes = Math.ceil((tw * spp * bps) / 8);
      const across = tiled ? Math.ceil(w / tw) : 1;
      blocks.forEach(function (blk, i) {
        const bx = tiled ? (i % across) * tw : 0;
        const by = tiled ? Math.floor(i / across) * th : i * th;
        if (pred === 2 && bps === 8) {
          for (let y = 0; y < th; y++) {
            const r = y * rowBytes;
            for (let x = spp; x < tw * spp && r + x < blk.length; x++) blk[r + x] = (blk[r + x] + blk[r + x - spp]) & 255;
          }
        }
        for (let y = 0; y < th; y++) {
          const py = by + y;
          if (py >= h) break;
          for (let x = 0; x < tw; x++) {
            const px = bx + x;
            if (px >= w) break;
            const o = (py * w + px) * 4;
            const s = sampleAt(blk, y * rowBytes, x, spp, bps, le);
            if (!s) continue;
            put(rgba, o, s, photo, spp, bps, map, extra);
          }
        }
      });
      return { w: w, h: h, rgba: rgba };
    });
  }

  /* one pixel's samples, each to 0…255 (16 bits: the high byte) */
  function sampleAt(blk, row, x, spp, bps, le) {
    const out = [];
    if (bps === 8) {
      const o = row + x * spp;
      if (o + spp > blk.length) return null;
      for (let k = 0; k < spp; k++) out.push(blk[o + k]);
    } else if (bps === 16) {
      const o = row + x * spp * 2;
      if (o + spp * 2 > blk.length) return null;
      for (let k = 0; k < spp; k++) out.push(blk[o + k * 2 + (le ? 1 : 0)]);
    } else if (bps < 8 && spp === 1) {
      const bit = x * bps, o = row + (bit >> 3);
      if (o >= blk.length) return null;
      const v = (blk[o] >> (8 - bps - (bit & 7))) & ((1 << bps) - 1);
      out.push(v);
      out.raw = true;
    } else return null;
    return out;
  }

  function put(rgba, o, s, photo, spp, bps, map, extra) {
    let r, g, b, a = 255;
    if (photo === 3 && map) {
      /* palette: the colour map's 16-bit values, red, then green, then blue */
      const n = map.length / 3, i = s[0];
      r = map[i] >> 8; g = map[n + i] >> 8; b = map[2 * n + i] >> 8;
    } else if (photo === 0 || photo === 1) {
      let v = s.raw ? Math.round((s[0] * 255) / ((1 << bps) - 1)) : s[0];
      if (photo === 0) v = 255 - v;          /* white is zero */
      r = g = b = v;
      if (spp > 1 && extra) a = s[1];
    } else if (photo === 5 && spp >= 4) {
      /* CMYK, plainly */
      const k = 255 - s[3];
      r = ((255 - s[0]) * k) / 255; g = ((255 - s[1]) * k) / 255; b = ((255 - s[2]) * k) / 255;
      if (spp > 4 && extra) a = s[4];
    } else {
      r = s[0]; g = s[1] != null ? s[1] : s[0]; b = s[2] != null ? s[2] : s[0];
      if (spp > 3 && extra) a = s[3];
    }
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
  }

  function unpack(raw, comp) {
    if (comp === 1) return Promise.resolve(new Uint8Array(raw));
    if (comp === 32773) return Promise.resolve(packBits(raw));
    if (comp === 5) return Promise.resolve(lzw(raw));
    /* Deflate (8, and the old 32946) */
    return inflate(raw);
  }

  function packBits(src) {
    const out = [];
    let i = 0;
    while (i < src.length) {
      const n = (src[i++] << 24) >> 24;
      if (n >= 0) { for (let k = 0; k <= n && i < src.length; k++) out.push(src[i++]); }
      else if (n !== -128) { const v = src[i++]; for (let k = 0; k < 1 - n; k++) out.push(v); }
    }
    return Uint8Array.from(out);
  }

  /* TIFF's LZW: codes MSB first, a code wider early ("early change") */
  function lzw(src) {
    const out = [];
    let dict = [], width = 9, buf = 0, bits = 0, prev = null, i = 0;
    function reset() { dict = []; for (let k = 0; k < 256; k++) dict.push([k]); dict.push(null, null); width = 9; prev = null; }
    reset();
    for (;;) {
      while (bits < width && i < src.length) { buf = (buf << 8) | src[i++]; bits += 8; }
      if (bits < width) break;
      const code = (buf >> (bits - width)) & ((1 << width) - 1);
      bits -= width;
      buf &= (1 << bits) - 1;
      if (code === 257) break;
      if (code === 256) { reset(); continue; }
      let entry;
      if (code < dict.length && dict[code]) entry = dict[code];
      else if (prev) entry = prev.concat([prev[0]]);
      else break;
      for (let k = 0; k < entry.length; k++) out.push(entry[k]);
      if (prev) dict.push(prev.concat([entry[0]]));
      prev = entry;
      if (dict.length + 1 >= 1 << width && width < 12) width++;
    }
    return Uint8Array.from(out);
  }

  function inflate(raw) {
    if (typeof DecompressionStream !== 'function') return Promise.reject(new Error('Deflate TIFF needs a newer browser'));
    const s = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Response(s).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  /* ---------------- on the page ---------------- */

  function toDataUrl(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }
  function load(src) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('This picture could not be read')); };
      img.src = src;
    });
  }
  function canvasPng(w, h, draw) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    draw(c.getContext('2d'));
    return c.toDataURL('image/png');
  }

  /** file → { url (PNG or JPEG data: URL), w, h } */
  function read(file) {
    return file.slice(0, 16).arrayBuffer().then(function (head) {
      const kind = kindOf(file.name, file.type, new Uint8Array(head));
      if (kind === 'heic') throw new Error('HEIC pictures cannot be read here: save it as JPEG or PNG first');
      if (kind === 'tiff') {
        return file.arrayBuffer().then(decodeTiff).then(function (t) {
          const url = canvasPng(t.w, t.h, function (g) { g.putImageData(new ImageData(t.rgba, t.w, t.h), 0, 0); });
          return { url: url, w: t.w, h: t.h };
        });
      }
      return toDataUrl(file).then(function (url) {
        return load(url).then(function (img) {
          let w = img.naturalWidth, h = img.naturalHeight;
          if (kind === 'png' || kind === 'jpeg') return { url: url, w: w || 1, h: h || 1 };
          /* SVG with no size of its own, or a tiny one: drawn large enough to stay sharp */
          if (!w || !h) { w = 1200; h = 900; }
          const isSvg = /svg/i.test(file.type) || /\.svg$/i.test(file.name);
          const k = isSvg ? Math.max(1, 1600 / Math.max(w, h)) : 1;
          const W = Math.round(w * k), H = Math.round(h * k);
          return { url: canvasPng(W, H, function (g) { g.drawImage(img, 0, 0, W, H); }), w: W, h: H };
        });
      });
    });
  }

  root.ADDPDF_IMGREAD = { read: read, decodeTiff: decodeTiff, kindOf: kindOf, ACCEPT: ACCEPT, _: { packBits: packBits, lzw: lzw } };
})(typeof window !== 'undefined' ? window : this);
