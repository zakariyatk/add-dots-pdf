/* Add Dots PDF — Insert PDF: which pages
   -------------------------------------
   A PDF of more than one page, inserted (Menu > Insert > PDF, or Insert PDF
   on the ribbon), first shows its pages: every one ticked to start, each a
   picture to click, and a box for the pages as numbers ("1-3, 5, 8-"), the
   two kept in step. Insert adds the pages ticked, in their order, after the
   page on screen (core insertPdfs); Cancel adds nothing. Several files: one
   part each. Merge (Add at the end) and a dropped file add every page.

   The dialog is the New Blank PDF one's (css/app.css .blankdlg). */
(function () {
  'use strict';

  const X = window.ADDPDF;
  if (!X) { console.error('[pagepick] core bridge missing'); return; }

  /** "1-3, 5, 8-" → [1, 2, 3, 5, 8 … n], in order, each once; null when it cannot be read */
  function parseRange(text, n) {
    const t = String(text || '').trim().toLowerCase();
    if (!t || t === 'all') return range(1, n);
    const out = [], seen = {};
    const parts = t.split(/[,;\s]+/).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const m = /^(\d*)\s*[-–]\s*(\d*)$/.exec(parts[i]) || /^(\d+)$/.exec(parts[i]);
      if (!m) return null;
      let a, b;
      if (m.length === 2) { a = b = +m[1]; } else { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : n; }
      if (!a || !b || a > n || b > n) return null;
      const step = a <= b ? 1 : -1;
      for (let k = a; k !== b + step; k += step) if (!seen[k]) { seen[k] = 1; out.push(k); }
    }
    return out;
  }
  function range(a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o; }
  /** [1, 2, 3, 5, 8, 9, 10] → "1-3, 5, 8-10" */
  function rangeText(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      let j = i;
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
      out.push(j > i ? list[i] + '-' + list[j] : String(list[i]));
      i = j;
    }
    return out.join(', ');
  }

  let dlg = null;
  function build() {
    if (dlg) return dlg;
    dlg = document.createElement('div');
    dlg.className = 'pop blankdlg pagepick';
    dlg.id = 'pagePickDlg';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('aria-labelledby', 'ppkTitle');
    dlg.hidden = true;
    dlg.innerHTML =
      '<header class="bdhead"><b id="ppkTitle">Insert PDF: choose pages</b><span class="grow"></span>' +
      '<button class="x" id="ppkX" type="button" aria-label="Close">&times;</button></header>' +
      '<div class="ppkbody" id="ppkBody"></div>' +
      '<p class="bdnote" id="ppkNote"></p>' +
      '<footer><button class="btn primary" id="ppkGo" type="button">Insert</button>' +
      '<button class="btn" id="ppkCancel" type="button">Cancel</button></footer>';
    document.body.appendChild(dlg);
    return dlg;
  }

  /* each page's picture, drawn as it comes into view */
  function drawThumbs(host, doc) {
    const io = 'IntersectionObserver' in window ? new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { io.unobserve(e.target); draw(e.target); } });
    }, { root: host.closest('.ppkbody') }) : null;
    function draw(c) {
      const n = +c.dataset.n;
      doc.getPage(n).then(function (pg) {
        const v1 = pg.getViewport({ scale: 1 });
        const k = 110 / Math.max(v1.width, v1.height);
        const vp = pg.getViewport({ scale: k * (window.devicePixelRatio || 1) });
        c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
        c.style.aspectRatio = v1.width + ' / ' + v1.height;
        return pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      }).catch(function () { /* a page that will not draw keeps its number */ });
    }
    host.querySelectorAll('canvas').forEach(function (c) { if (io) io.observe(c); else draw(c); });
    return io;
  }

  /** files: [{ name, doc (pdf.js) }] → Promise of [[page numbers]…] per file, or null (Cancel) */
  function pick(files) {
    const d = build();
    const body = d.querySelector('#ppkBody');
    body.innerHTML = '';
    const parts = [], observers = [];
    files.forEach(function (f, k) {
      const n = f.doc.numPages;
      const sec = document.createElement('section');
      sec.className = 'ppkfile';
      sec.innerHTML =
        '<h4><span class="ppkname"></span> <small>' + n + (n === 1 ? ' page' : ' pages') + '</small></h4>' +
        '<div class="ppkrow">' +
          '<label class="rad"><input type="radio" name="ppkAll' + k + '" value="all" checked> All pages</label>' +
          '<label class="rad"><input type="radio" name="ppkAll' + k + '" value="some"> Pages</label>' +
          '<input class="ppkrange" type="text" spellcheck="false" aria-label="Pages to insert" placeholder="1-3, 5">' +
          '<span class="eg">Example: 1,3,5-8</span>' +
        '</div>' +
        '<div class="ppkgrid" role="group" aria-label="Pages"></div>';
      sec.querySelector('.ppkname').textContent = f.name;
      const grid = sec.querySelector('.ppkgrid');
      for (let i = 1; i <= n; i++) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'ppkpg on'; b.dataset.n = i;
        b.setAttribute('aria-pressed', 'true');
        b.title = 'Page ' + i;
        b.innerHTML = '<canvas data-n="' + i + '"></canvas><span><i class="ppktick" aria-hidden="true"></i>' + i + '</span>';
        grid.appendChild(b);
      }
      body.appendChild(sec);
      const P = { n: n, sec: sec, grid: grid, input: sec.querySelector('.ppkrange'), chosen: range(1, n) };
      parts.push(P);
      const radios = sec.querySelectorAll('input[type=radio]');
      function paint(fromInput) {
        const on = {};
        P.chosen.forEach(function (i) { on[i] = 1; });
        grid.querySelectorAll('.ppkpg').forEach(function (b) {
          const v = !!on[b.dataset.n];
          b.classList.toggle('on', v); b.setAttribute('aria-pressed', v ? 'true' : 'false');
        });
        const all = P.chosen.length === n;
        radios[0].checked = all; radios[1].checked = !all;
        if (!fromInput) P.input.value = all ? '' : rangeText(P.chosen);
        P.input.classList.remove('bad');
        total();
      }
      P.paint = paint;
      radios[0].addEventListener('change', function () { P.chosen = range(1, n); paint(); });
      radios[1].addEventListener('change', function () { P.input.focus(); });
      P.input.addEventListener('focus', function () { radios[1].checked = true; });
      P.input.addEventListener('input', function () {
        const r = parseRange(P.input.value, n);
        if (!r) { P.input.classList.add('bad'); P.bad = true; total(); return; }
        P.bad = false;
        P.chosen = r;
        paint(true);
        radios[0].checked = !P.input.value.trim(); radios[1].checked = !!P.input.value.trim();
      });
      P.input.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') go(); });
      grid.addEventListener('click', function (e) {
        const b = e.target.closest('.ppkpg');
        if (!b) return;
        const i = +b.dataset.n;
        const at = P.chosen.indexOf(i);
        if (at >= 0) P.chosen.splice(at, 1);
        else { P.chosen.push(i); P.chosen.sort(function (a, c) { return a - c; }); }
        P.bad = false;
        paint();
      });
      observers.push(drawThumbs(grid, f.doc));
    });

    const note = d.querySelector('#ppkNote'), goBtn = d.querySelector('#ppkGo');
    function total() {
      const bad = parts.some(function (P) { return P.bad; });
      const n = parts.reduce(function (s, P) { return s + P.chosen.length; }, 0);
      const badP = parts.filter(function (P) { return P.bad; })[0];
      note.textContent = badP ? 'Use page numbers from 1 to ' + badP.n + (parts.length > 1 ? ' in ' + files[parts.indexOf(badP)].name : '') + ', like 1,3,5-8' : '';
      goBtn.disabled = bad || !n;
      goBtn.textContent = n ? 'Insert ' + n + (n === 1 ? ' page' : ' pages') : 'Insert';
    }
    total();

    return new Promise(function (resolve) {
      function done(v) {
        d.hidden = true;
        observers.forEach(function (o) { if (o) o.disconnect(); });
        document.removeEventListener('keydown', onKey, true);
        body.innerHTML = '';
        resolve(v);
      }
      function onKey(e) { if (e.key === 'Escape' && !d.hidden) { e.preventDefault(); e.stopPropagation(); done(null); } }
      go = function () { if (!goBtn.disabled) done(parts.map(function (P) { return P.chosen.slice(); })); };
      goBtn.onclick = go;
      d.querySelector('#ppkCancel').onclick = function () { done(null); };
      d.querySelector('#ppkX').onclick = function () { done(null); };
      document.addEventListener('keydown', onKey, true);
      d.hidden = false;
      goBtn.focus();
    });
  }
  let go = function () {};

  X.pickPdfPages = pick;
  X.pageRange = { parse: parseRange, text: rangeText };
})();
