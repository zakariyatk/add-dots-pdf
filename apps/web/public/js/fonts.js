/* Add Dots PDF — Google Fonts for text
   ------------------------------------
   The fonts the Text tool offers beyond Helvetica, Times and Courier: the
   families in js/fonts-list.js, their files in assets/fonts/google/ (fetched
   by scripts/fonts/fetch-google-fonts.py). A text mark in one names it as
   'g:<id>'.

   On screen each is an @font-face the browser loads the first time it is
   used. A style the family lacks (Pacifico has no bold) is given the nearest
   one it has, the same file the saved PDF embeds, so the page and the PDF
   agree. Saving embeds the file as a subset of the characters used (core.js,
   save-worker.js). Loads before core.js.

   Scripts beyond Latin: a family marked with a script (Noto Sans Malayalam
   for 'Mlym', and so on) draws that script for text in any font that lacks
   it. Each is a second @font-face, "ADS <script>", limited by unicode-range to
   its script, so the browser fetches it only when such a character is on the
   page; it stands in every font's CSS before the generic family, as the
   engine embeds the same file in the saved PDF (E.scriptOf). */
(function () {
  'use strict';

  const list = window.ADDDOTS_FONT_LIST || [];
  const byId = {};
  list.forEach(function (f) { byId['g:' + f.id] = f; });
  const KEYS = ['r', 'b', 'i', 'bi'];
  /* nearest style the family has: bold italic → bold → italic → regular */
  const NEAR = [[0], [1, 0], [2, 0], [3, 1, 2, 0]];

  function file(f, style) {
    const fam = byId[f];
    if (!fam) return null;
    const k = NEAR[style].filter(function (i) { return fam.styles[i]; })[0] || 0;
    return 'assets/fonts/google/' + fam.id + '-' + KEYS[k] + '.ttf';
  }
  function cssName(fam) { return 'ADG ' + fam.name; }

  /* every style of every family, each pointing at the file that draws it */
  const rules = [];
  list.forEach(function (fam) {
    for (let s = 0; s < 4; s++) {
      rules.push('@font-face{font-family:"' + cssName(fam) + '";font-weight:' + (s & 1 ? 700 : 400) +
        ';font-style:' + (s & 2 ? 'italic' : 'normal') + ';font-display:swap;src:url("' +
        file('g:' + fam.id, s) + '") format("truetype")}');
    }
  });
  /* the fallback for each script, at each style */
  const E = window.ADDPDFEngine;
  const scripts = {};
  list.forEach(function (fam) { if (fam.script && !scripts[fam.script]) scripts[fam.script] = 'g:' + fam.id; });
  const hex = function (n) { return n.toString(16).toUpperCase(); };
  Object.keys(scripts).forEach(function (sc) {
    const ranges = E && E.scriptRanges ? E.scriptRanges(sc) : [];
    if (!ranges.length) return;
    const range = ranges.map(function (r) { return 'U+' + hex(r[0]) + '-' + hex(r[1]); }).join(',');
    for (let s = 0; s < 4; s++) {
      rules.push('@font-face{font-family:"ADS ' + sc + '";font-weight:' + (s & 1 ? 700 : 400) +
        ';font-style:' + (s & 2 ? 'italic' : 'normal') + ';font-display:swap;unicode-range:' + range +
        ';src:url("' + file(scripts[sc], s) + '") format("truetype")}');
    }
  });
  const SCRIPT_CSS = Object.keys(scripts).map(function (sc) { return '"ADS ' + sc + '"'; }).join(', ');
  const withScripts = function (stack, generic) {
    return stack + (SCRIPT_CSS ? ', ' + SCRIPT_CSS : '') + ', ' + generic;
  };

  /* the groups, in the order the list first names them */
  const groups = [];
  list.forEach(function (fam) { if (groups.indexOf(fam.group) < 0) groups.push(fam.group); });
  const sampleOf = {};
  list.forEach(function (fam) { if (fam.sample && !sampleOf[fam.group]) sampleOf[fam.group] = fam.sample; });
  const esc = function (t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  };

  const st = document.createElement('style');
  st.id = 'gfonts';
  st.textContent = rules.join('\n');
  document.head.appendChild(st);

  window.ADDDOTS_FONTS = {
    list: list,
    is: function (f) { return !!byId[f]; },
    /* the CSS font-family of 'g:<id>' */
    css: function (f) {
      const fam = byId[f];
      return fam ? withScripts('"' + cssName(fam) + '"', fam.fallback) : null;
    },
    /* a standard font's CSS stack ('Helvetica, Arial' and 'sans-serif'), with
       the script fallbacks between them */
    stack: withScripts,
    /* the file of the font that draws a script (E.scriptOf), at a style */
    scriptFile: function (sc, style) { return scripts[sc] ? file(scripts[sc], style || 0) : null; },
    /* the pickers' groups in order, and a word in each one's script, if any */
    groups: groups,
    sample: function (group) { return sampleOf[group] || ''; },
    group: function (f) { return byId[f] ? byId[f].group : 'Standard'; },
    name: function (f) { return byId[f] ? byId[f].name : null; },
    /* the file for a style (fontIdx: 0 regular, 1 bold, 2 italic, 3 bold italic) */
    file: file,
    /* <option>s for a font <select>: the standard three, then these, by group */
    options: function () {
      return '<optgroup label="Standard">' +
        '<option value="helv">Helvetica</option><option value="times">Times</option>' +
        '<option value="cour">Courier</option></optgroup>' +
        groups.map(function (g) {
          const label = g + (sampleOf[g] ? ' · ' + sampleOf[g] : '');
          return '<optgroup label="' + esc(label) + '">' + list.filter(function (fam) { return fam.group === g; })
            .map(function (fam) {
              return '<option value="g:' + fam.id + '" style="font-family:\'' + cssName(fam) + '\',' +
                fam.fallback + '">' + esc(fam.name) + '</option>';
            }).join('') + '</optgroup>';
        }).join('');
    }
  };
})();
