# Interface languages

The app's interface can be shown in 41 languages besides English
(Menu › Preferences › General › Language, or Settings › Language on a
phone). The choice is kept on the device and applies to every window and
tab at once, with no reload.

## How it works

- `public/js/i18n.js` is the runtime. The app's scripts write their labels
  in English. `i18n.js` looks each piece of interface text up in the chosen
  language's dictionary (by its English) and shows the translation instead:
  text, `title`, `aria-label`, `placeholder` and `data-label`. Text the
  scripts add later is translated as it appears. Numbers in a label are
  matched as `{0}`, `{1}`… (`Page 3 of 10` is `Page {0} of {1}`).
- The document is never translated: the pages, find results, bookmarks,
  comments, layer, file and font names are left alone (`SKIP` in
  `i18n.js`; any element with `translate="no"` is skipped too).
- `public/js/i18n/<code>.js` holds the dictionaries. Each is loaded only
  when its language is chosen, and the service worker caches it then.

## Updating the strings

After changing interface text:

```bash
npm run build -w @adddots/web
```

```bash
node apps/web/scripts/i18n/extract.mjs
```

```bash
node apps/web/scripts/i18n/translate.mjs
```

`extract.mjs` collects the English into `strings.json`, from the scripts
and `index.html` and from the running app (menus, ribbon tabs, tools,
dialogs). `translate.mjs` translates only strings that are new, by machine,
and drops strings that are gone. Pass language codes to do just those
(`translate.mjs ml hi`).

## Correcting a translation

The first translation of every string is a machine's. To correct one, put
it in `fixes/<code>.json` (create the file if there is none), as
`{ "English": "translation" }`, and run `translate.mjs <code>`. A fix always
wins over the machine translation and survives every rerun. An empty string
as the fix keeps that label in English.

## Adding a language

Add it to `LANGS` in `public/js/i18n.js` (code, its own name, its English
name, and `'rtl'` if it is written right to left), then run
`translate.mjs <code>`. Right-to-left languages are translated with the
layout left as it is.
