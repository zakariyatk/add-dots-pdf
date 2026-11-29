/* Add Dots PDF — Interface language
   ---------------------------------
   The interface in the language chosen in Preferences (js/prefs.js), kept on
   this device ('adddots.lang') and shared by every window and tab.

   The app's scripts write their labels in English, as they always have.
   This file puts the chosen language in their place on the page itself: each
   piece of interface text (a text node, or a title, aria-label, placeholder,
   data-label, data-head or data-sub) is looked up in the language's
   dictionary, js/i18n/<code>.js, by its English, and shown translated; the
   English is remembered, so a
   change of language, or back to English, takes effect at once without a
   reload. What the scripts add or change later (menus, dialogs, toasts) is
   translated as it appears, through a MutationObserver that runs only while
   a language other than English is chosen.

   Numbers inside a label are matched as {0}, {1}…: "Page 3 of 10" is the
   dictionary's "Page {0} of {1}", the numbers put back in order.

   The document is never touched: the pages, their text and marks, the find
   results, bookmarks, comments, layer names, file and font names (SKIP).

   The dictionaries are written by scripts/i18n/translate.mjs from the strings
   scripts/i18n/extract.mjs collects (scripts/i18n/README.md). Loads before
   the other scripts, so a chosen language is in place from the first paint. */
(function () {
  'use strict';

  const KEY = 'adddots.lang';

  /* code, name in its own language, name in English, writing direction */
  const LANGS = [
    ['en', 'English', 'English'],
    ['ar', 'العربية', 'Arabic', 'rtl'],
    ['bn', 'বাংলা', 'Bengali'],
    ['cs', 'Čeština', 'Czech'],
    ['da', 'Dansk', 'Danish'],
    ['de', 'Deutsch', 'German'],
    ['el', 'Ελληνικά', 'Greek'],
    ['es', 'Español', 'Spanish'],
    ['fa', 'فارسی', 'Persian', 'rtl'],
    ['fi', 'Suomi', 'Finnish'],
    ['fil', 'Filipino', 'Filipino'],
    ['fr', 'Français', 'French'],
    ['gu', 'ગુજરાતી', 'Gujarati'],
    ['he', 'עברית', 'Hebrew', 'rtl'],
    ['hi', 'हिन्दी', 'Hindi'],
    ['hu', 'Magyar', 'Hungarian'],
    ['id', 'Bahasa Indonesia', 'Indonesian'],
    ['it', 'Italiano', 'Italian'],
    ['ja', '日本語', 'Japanese'],
    ['kn', 'ಕನ್ನಡ', 'Kannada'],
    ['ko', '한국어', 'Korean'],
    ['ml', 'മലയാളം', 'Malayalam'],
    ['mr', 'मराठी', 'Marathi'],
    ['ms', 'Bahasa Melayu', 'Malay'],
    ['nb', 'Norsk', 'Norwegian'],
    ['nl', 'Nederlands', 'Dutch'],
    ['pa', 'ਪੰਜਾਬੀ', 'Punjabi'],
    ['pl', 'Polski', 'Polish'],
    ['pt', 'Português', 'Portuguese'],
    ['ro', 'Română', 'Romanian'],
    ['ru', 'Русский', 'Russian'],
    ['sv', 'Svenska', 'Swedish'],
    ['sw', 'Kiswahili', 'Swahili'],
    ['ta', 'தமிழ்', 'Tamil'],
    ['te', 'తెలుగు', 'Telugu'],
    ['th', 'ไทย', 'Thai'],
    ['tr', 'Türkçe', 'Turkish'],
    ['uk', 'Українська', 'Ukrainian'],
    ['ur', 'اردو', 'Urdu', 'rtl'],
    ['vi', 'Tiếng Việt', 'Vietnamese'],
    ['zh-CN', '简体中文', 'Chinese (Simplified)'],
    ['zh-TW', '繁體中文', 'Chinese (Traditional)']
  ];
  const BY = {};
  LANGS.forEach(function (l) { BY[l[0]] = l; });

  /* what is the document's, or a name, and stays as it is */
  const SKIP = [
    '#stage', '#hitList', '#findNow', '#recentList', '#recoverList', '#pinList', '#vList',
    '#bkList', '#bksTree', '#cList', '#layList', '#mgList', '#docTitle', '.dtlist',
    '#txFont', '#mpFont', '#tpFontList', '#tpFont', '.tpopt', '#prLang', '#phLang',
    '[translate="no"]', '[contenteditable]', 'textarea', 'script', 'style', 'code', 'kbd'
  ].join(',');
  /* data-label, data-head and data-sub are shown by CSS (content: attr(…)) */
  const ATTRS = ['title', 'aria-label', 'placeholder', 'data-label', 'data-head', 'data-sub'];

  const dicts = { en: {} };
  const pending = {};
  let lang = 'en';
  let dict = {};

  /* the English of every node and attribute shown translated */
  const textOrig = new WeakMap();   /* Text → English */
  const attrOrig = new WeakMap();   /* Element → { attr: English } */

  function stored() {
    try { return localStorage.getItem(KEY) || 'en'; } catch (e) { return 'en'; }
  }
  /* 'system': the device's language, when there is a dictionary for it */
  function resolve(code) {
    if (code !== 'system') return BY[code] ? code : 'en';
    const want = (navigator.languages || [navigator.language || 'en']).map(String);
    for (let i = 0; i < want.length; i++) {
      const w = want[i];
      if (BY[w]) return w;
      if (/^zh/i.test(w)) return /TW|HK|MO|Hant/i.test(w) ? 'zh-TW' : 'zh-CN';
      if (/^(no|nn)\b/i.test(w)) return 'nb';
      if (/^tl\b/i.test(w)) return 'fil';
      const base = w.split('-')[0].toLowerCase();
      if (BY[base]) return base;
    }
    return 'en';
  }

  /* ---------------- looking up ---------------- */

  const NUM = /\d+(?:[.,]\d+)?/g;
  function lookup(s) {
    if (lang === 'en' || !s) return null;
    const hit = dict[s];
    if (hit) return hit;
    if (!/\d/.test(s)) return null;
    const nums = [];
    let i = 0;
    const key = s.replace(NUM, function (n) { nums.push(n); return '{' + (i++) + '}'; });
    const t = dict[key];
    if (!t) return null;
    return t.replace(/\{(\d+)\}/g, function (m, k) { return nums[+k] != null ? nums[+k] : m; });
  }
  /* a string, translated (for scripts that build text the observer cannot
     reach, such as a canvas or a native dialog) */
  function t(s) {
    const core = String(s == null ? '' : s);
    const trimmed = core.trim();
    const hit = lookup(trimmed);
    return hit ? core.replace(trimmed, hit) : core;
  }

  function skipped(el) {
    return !el || (el.closest ? !!el.closest(SKIP) : false);
  }

  function doText(node) {
    const el = node.parentElement;
    if (!el || skipped(el)) return;
    let en = textOrig.get(node);
    if (en === undefined) {
      if (!/[A-Za-z]/.test(node.nodeValue)) return;
      en = node.nodeValue;
    }
    const trimmed = en.trim();
    const hit = lookup(trimmed);
    const want = hit ? en.replace(trimmed, hit) : en;
    if (hit) textOrig.set(node, en);
    if (node.nodeValue !== want) node.nodeValue = want;
  }
  function doAttrs(el) {
    if (!el.getAttribute || (el.parentElement && skipped(el.parentElement))) return;
    if (el.matches && el.matches('#tpFont, #txFont, #mpFont, [translate="no"] *')) return;
    let o = attrOrig.get(el);
    for (let i = 0; i < ATTRS.length; i++) {
      const a = ATTRS[i];
      const cur = el.getAttribute(a);
      if (cur == null) continue;
      const en = o && o[a] != null ? o[a] : cur;
      if (!/[A-Za-z]/.test(en)) continue;
      const hit = lookup(en.trim());
      if (hit) { if (!o) attrOrig.set(el, (o = {})); o[a] = en; }
      const want = hit || en;
      if (cur !== want) el.setAttribute(a, want);
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      if (skipped(root.parentElement)) return;
      doAttrs(root);
      if (root.matches(SKIP)) return;
    }
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (n.nodeType === 1 && n.matches(SKIP)) {
          doAttrs(n);
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = w.nextNode())) {
      if (n.nodeType === 3) doText(n); else doAttrs(n);
    }
  }

  /* ---------------- following the page ---------------- */

  /* Our own writes come back as records too, after the fact: each pass
     ends by dropping them (takeRecords), as nothing else runs in between. */
  const obs = new MutationObserver(function (list) {
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m.type === 'childList') {
        for (let k = 0; k < m.addedNodes.length; k++) walk(m.addedNodes[k]);
      } else if (m.type === 'characterData') {
        /* the script wrote new English (or anything else): that is the English now */
        textOrig.delete(m.target);
        doText(m.target);
      } else if (m.type === 'attributes') {
        const o = attrOrig.get(m.target);
        if (o) delete o[m.attributeName];
        doAttrs(m.target);
      }
    }
    obs.takeRecords();
  });
  let watching = false;
  function watch(on) {
    if (on && !watching) {
      obs.observe(document.documentElement, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS
      });
    } else if (!on && watching) {
      obs.disconnect();
    }
    watching = on;
  }

  /* ---------------- choosing ---------------- */

  function load(code) {
    if (dicts[code]) return Promise.resolve(dicts[code]);
    if (!pending[code]) {
      pending[code] = new Promise(function (ok, fail) {
        const sc = document.createElement('script');
        sc.src = 'js/i18n/' + code + '.js';
        sc.onload = function () { dicts[code] ? ok(dicts[code]) : fail(new Error('no dictionary: ' + code)); };
        sc.onerror = function () { sc.remove(); delete pending[code]; fail(new Error('dictionary did not load: ' + code)); };
        document.head.appendChild(sc);
      });
    }
    return pending[code];
  }

  const listeners = [];
  function apply(code) {
    lang = code;
    dict = dicts[code] || {};
    const html = document.documentElement;
    html.lang = code;
    html.dataset.lang = code;
    /* the writing direction is the text's own: a right-to-left language reads
       right to left in each label, and the layout stays as it is */
    html.dataset.dir = (BY[code] && BY[code][3]) || 'ltr';
    watch(code !== 'en');
    if (document.body) walk(document.body);
    walk(document.head.querySelector('title'));
    obs.takeRecords();
    listeners.forEach(function (f) { try { f(code); } catch (e) { /* a listener's own trouble */ } });
  }

  let choice = stored();
  function use(code) {
    const to = resolve(code);
    if (to === 'en') { apply('en'); return Promise.resolve('en'); }
    return load(to).then(function () { if (resolve(choice) === to) apply(to); return to; }, function (e) {
      console.warn('[i18n]', e);
      apply('en');
      return 'en';
    });
  }

  window.ADDDOTS_I18N = {
    langs: LANGS.map(function (l) { return { code: l[0], name: l[1], english: l[2], rtl: l[3] === 'rtl' }; }),
    /* what was chosen ('en', 'ml', 'system'…), and what is shown */
    choice: function () { return choice; },
    current: function () { return lang; },
    /* choose a language for every window: kept, and shown at once */
    set: function (code) {
      choice = code === 'system' || BY[code] ? code : 'en';
      try { localStorage.setItem(KEY, choice); } catch (e) { /* this window only */ }
      return use(choice);
    },
    t: t,
    on: function (f) { listeners.push(f); },
    /* a dictionary file adds itself: ADDDOTS_I18N.add('ml', { 'Open': 'തുറക്കുക', … }) */
    add: function (code, d) { dicts[code] = d; }
  };

  /* every window together: a choice made in one reaches the rest */
  window.addEventListener('storage', function (e) {
    if (e.key === KEY && (e.newValue || 'en') !== choice) { choice = e.newValue || 'en'; use(choice); }
  });

  function start() { if (choice !== 'en') use(choice); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
