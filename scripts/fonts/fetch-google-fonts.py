"""Fetches the Google Fonts the Text tool offers, into
apps/web/public/assets/fonts/google/, and writes the list the app reads
(apps/web/public/js/fonts-list.js).

Each family comes in up to four styles (regular, bold, italic, bold italic),
as the static TrueType files the Google Fonts CSS API serves. Every glyph is
padded to a multiple of 4 bytes, for the reason given in build-noto-emoji.py:
fontkit, which embeds a subset of a font into a saved PDF, would otherwise
shift the glyphs after an odd-length one and they would print blank. Each
family's licence (SIL OFL 1.1 or Apache 2.0) is fetched from
github.com/google/fonts and kept beside its files.

    python3 -m venv .venv && .venv/bin/pip install fonttools==4.60.1
    .venv/bin/python scripts/fonts/fetch-google-fonts.py [--refetch]

Files already there are kept as they are, so a rerun fetches only families
added to the list; --refetch fetches every file again.
"""

import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "apps/web/public/assets/fonts/google"
LIST = ROOT / "apps/web/public/js/fonts-list.js"

# The groups the font pickers show, in order. A family written in a script
# beyond Latin gives a sample in it for the pickers to show.
SANS, SERIF, MONO, HAND, DISPLAY = "Sans serif", "Serif", "Monospace", "Handwriting", "Display"
SAMPLE = {
    "Malayalam": "മലയാളം",
    "Hindi, Marathi & Nepali": "हिन्दी",
    "Tamil": "தமிழ்",
    "Telugu": "తెలుగు",
    "Kannada": "ಕನ್ನಡ",
    "Bengali": "বাংলা",
    "Gujarati": "ગુજરાતી",
    "Punjabi": "ਪੰਜਾਬੀ",
    "Sinhala": "සිංහල",
    "Thai": "ภาษาไทย",
    "Khmer": "ខ្មែរ",
    "Lao": "ພາສາລາວ",
    "Myanmar": "မြန်မာ",
    "Chinese (Simplified)": "简体中文",
    "Chinese (Traditional)": "繁體中文",
    "Japanese": "日本語",
    "Korean": "한국어",
}

# name, CSS fallback, group, and options:
#   script: the font that draws this script (an ISO 15924 code, as the
#           engine's scriptOf gives it) when the font a text mark is in lacks
#           it, on screen and in the saved PDF
#   regular: regular style only (the CJK fonts are 6 to 10 MB a style)
FAMILIES = [
    ("Roboto", "sans-serif", SANS, {}),
    ("Open Sans", "sans-serif", SANS, {}),
    ("Lato", "sans-serif", SANS, {}),
    ("Montserrat", "sans-serif", SANS, {}),
    ("Poppins", "sans-serif", SANS, {}),
    ("Inter", "sans-serif", SANS, {}),
    ("Noto Sans", "sans-serif", SANS, {}),
    ("Source Sans 3", "sans-serif", SANS, {}),
    ("Raleway", "sans-serif", SANS, {}),
    ("Nunito", "sans-serif", SANS, {}),
    ("Ubuntu", "sans-serif", SANS, {}),
    ("PT Sans", "sans-serif", SANS, {}),
    ("Fira Sans", "sans-serif", SANS, {}),
    ("Work Sans", "sans-serif", SANS, {}),
    ("Rubik", "sans-serif", SANS, {}),
    ("Quicksand", "sans-serif", SANS, {}),
    ("Josefin Sans", "sans-serif", SANS, {}),
    ("Barlow", "sans-serif", SANS, {}),
    ("Comfortaa", "sans-serif", SANS, {}),
    ("Merriweather", "serif", SERIF, {}),
    ("Playfair Display", "serif", SERIF, {}),
    ("Lora", "serif", SERIF, {}),
    ("PT Serif", "serif", SERIF, {}),
    ("Noto Serif", "serif", SERIF, {}),
    ("Roboto Slab", "serif", SERIF, {}),
    ("Libre Baskerville", "serif", SERIF, {}),
    ("EB Garamond", "serif", SERIF, {}),
    ("Crimson Text", "serif", SERIF, {}),
    ("Cormorant Garamond", "serif", SERIF, {}),
    ("Bitter", "serif", SERIF, {}),
    ("Roboto Mono", "monospace", MONO, {}),
    ("Source Code Pro", "monospace", MONO, {}),
    ("JetBrains Mono", "monospace", MONO, {}),
    ("IBM Plex Mono", "monospace", MONO, {}),
    ("Dancing Script", "cursive", HAND, {}),
    ("Caveat", "cursive", HAND, {}),
    ("Pacifico", "cursive", HAND, {}),
    ("Great Vibes", "cursive", HAND, {}),
    ("Satisfy", "cursive", HAND, {}),
    ("Indie Flower", "cursive", HAND, {}),
    ("Shadows Into Light", "cursive", HAND, {}),
    ("Permanent Marker", "cursive", HAND, {}),
    ("Bebas Neue", "sans-serif", DISPLAY, {}),
    ("Oswald", "sans-serif", DISPLAY, {}),
    ("Anton", "sans-serif", DISPLAY, {}),
    ("Abril Fatface", "serif", DISPLAY, {}),
    ("Lobster", "cursive", DISPLAY, {}),
    ("Righteous", "sans-serif", DISPLAY, {}),
    # Asian scripts
    ("Noto Sans Malayalam", "sans-serif", "Malayalam", {"script": "Mlym"}),
    ("Noto Serif Malayalam", "serif", "Malayalam", {}),
    ("Manjari", "sans-serif", "Malayalam", {}),
    ("Gayathri", "sans-serif", "Malayalam", {}),
    ("Chilanka", "cursive", "Malayalam", {}),
    ("Baloo Chettan 2", "sans-serif", "Malayalam", {}),
    ("Noto Sans Devanagari", "sans-serif", "Hindi, Marathi & Nepali", {"script": "Deva"}),
    ("Noto Serif Devanagari", "serif", "Hindi, Marathi & Nepali", {}),
    ("Hind", "sans-serif", "Hindi, Marathi & Nepali", {}),
    ("Mukta", "sans-serif", "Hindi, Marathi & Nepali", {}),
    ("Kalam", "cursive", "Hindi, Marathi & Nepali", {}),
    ("Noto Sans Tamil", "sans-serif", "Tamil", {"script": "Taml"}),
    ("Noto Serif Tamil", "serif", "Tamil", {}),
    ("Mukta Malar", "sans-serif", "Tamil", {}),
    ("Noto Sans Telugu", "sans-serif", "Telugu", {"script": "Telu"}),
    ("Noto Serif Telugu", "serif", "Telugu", {}),
    ("Noto Sans Kannada", "sans-serif", "Kannada", {"script": "Knda"}),
    ("Noto Serif Kannada", "serif", "Kannada", {}),
    ("Noto Sans Bengali", "sans-serif", "Bengali", {"script": "Beng"}),
    ("Noto Serif Bengali", "serif", "Bengali", {}),
    ("Hind Siliguri", "sans-serif", "Bengali", {}),
    ("Noto Sans Gujarati", "sans-serif", "Gujarati", {"script": "Gujr"}),
    ("Hind Vadodara", "sans-serif", "Gujarati", {}),
    ("Noto Sans Gurmukhi", "sans-serif", "Punjabi", {"script": "Guru"}),
    ("Noto Sans Sinhala", "sans-serif", "Sinhala", {"script": "Sinh"}),
    ("Noto Sans Thai", "sans-serif", "Thai", {"script": "Thai"}),
    ("Sarabun", "sans-serif", "Thai", {}),
    ("Kanit", "sans-serif", "Thai", {}),
    ("Noto Sans Khmer", "sans-serif", "Khmer", {"script": "Khmr"}),
    ("Noto Sans Lao", "sans-serif", "Lao", {"script": "Laoo"}),
    ("Noto Sans Myanmar", "sans-serif", "Myanmar", {"script": "Mymr"}),
    ("Noto Sans SC", "sans-serif", "Chinese (Simplified)", {"script": "Hani", "regular": True}),
    ("Noto Sans TC", "sans-serif", "Chinese (Traditional)", {"regular": True}),
    ("Noto Sans JP", "sans-serif", "Japanese", {"regular": True}),
    ("Noto Sans KR", "sans-serif", "Korean", {"script": "Hang", "regular": True}),
]

# regular, bold, italic, bold italic: the order core.js's fontIdx counts in
STYLES = [("r", 0, 400), ("b", 0, 700), ("i", 1, 400), ("bi", 1, 700)]


def get(url: str) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url), timeout=60) as r:
        return r.read()


def css_for(name: str) -> str:
    """The family's @font-face rules, asking for every style it has."""
    fam = name.replace(" ", "+")
    for axes in (":ital,wght@0,400;0,700;1,400;1,700", ":wght@400;700", ":ital@0;1", ""):
        try:
            return get(f"https://fonts.googleapis.com/css2?family={fam}{axes}").decode()
        except urllib.error.HTTPError:
            continue  # a style the family lacks: ask for fewer
    sys.exit(f"{name}: not on Google Fonts")


def licence(name: str) -> str:
    d = re.sub(r"[^a-z0-9]", "", name.lower())
    for path in (f"ofl/{d}/OFL.txt", f"apache/{d}/LICENSE.txt", f"ufl/{d}/UFL.txt"):
        try:
            return get(f"https://raw.githubusercontent.com/google/fonts/main/{path}").decode()
        except urllib.error.HTTPError:
            continue
    sys.exit(f"{name}: no licence found in google/fonts")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    out = []
    for name, fallback, group, opt in FAMILIES:
        fid = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
        css = css_for(name)
        faces = {}
        for block in re.findall(r"@font-face\s*{([^}]*)}", css):
            style = 1 if "font-style: italic" in block else 0
            weight = int(re.search(r"font-weight:\s*(\d+)", block).group(1))
            url = re.search(r"url\((https://[^)]+\.ttf)\)", block)
            if url:
                faces[(style, weight)] = url.group(1)
        have = []
        for key, ital, wght in STYLES:
            url = faces.get((ital, wght))
            if not url or (opt.get("regular") and key != "r"):
                have.append(0)
                continue
            path = OUT / f"{fid}-{key}.ttf"
            have.append(1)
            if path.exists() and "--refetch" not in sys.argv:
                continue  # fetched before: kept as it is, so a rerun adds only what is new
            path.write_bytes(get(url))
            font = TTFont(path, recalcTimestamp=False)
            font["glyf"].padding = 4
            font.save(path)
        if not have[0]:
            sys.exit(f"{name}: no regular style")
        lic = OUT / f"{fid}-LICENSE.txt"
        if not lic.exists() or "--refetch" in sys.argv:
            lic.write_text(licence(name))
        entry = {"id": fid, "name": name, "fallback": fallback, "styles": have, "group": group}
        if group in SAMPLE:
            entry["sample"] = SAMPLE[group]
        if opt.get("script"):
            entry["script"] = opt["script"]
        out.append(entry)
        print(f"{name}: {''.join(k for (k, _, _), h in zip(STYLES, have) if h)}")

    LIST.write_text(
        "/* The Google Fonts the Text tool offers: written by\n"
        "   scripts/fonts/fetch-google-fonts.py, with their files in\n"
        "   assets/fonts/google/. styles: has regular, bold, italic, bold italic;\n"
        "   group: where the font pickers list it; sample: a word in its script;\n"
        "   script: draws that script for text in a font that lacks it. */\n"
        "self.ADDDOTS_FONT_LIST = "
        + "[\n  "
        + ",\n  ".join(json.dumps(f, ensure_ascii=False) for f in out)
        + "\n];\n"
    )


if __name__ == "__main__":
    main()
