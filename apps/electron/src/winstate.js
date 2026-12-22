/* Remembering the main window's size, position and maximized state between
   launches (src/main.js), apart from Electron so it can be tested in plain
   Node (test/winstate.test.js). */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'window-state.json';

/* true when enough of `bounds` falls inside some display's work area that it
   is worth putting the window back there — a sliver is not: a display that
   was unplugged should not strand the window half off every remaining one */
function isOnAnyDisplay(bounds, displays) {
  return displays.some((d) => {
    const left = Math.max(bounds.x, d.x);
    const right = Math.min(bounds.x + bounds.width, d.x + d.width);
    const top = Math.max(bounds.y, d.y);
    const bottom = Math.min(bounds.y + bounds.height, d.y + d.height);
    return right - left > 80 && bottom - top > 80;
  });
}

/* `saved`, made to fit the displays connected now: its size kept (bounded to
   something sane), its position kept only when it would still land
   somewhere visible — a laptop undocked from a bigger monitor gets the
   window's last size back, centered, rather than off in empty space. */
function safeBounds(saved, displays, limits) {
  const lim = limits || {};
  const minW = lim.minWidth || 360,
    minH = lim.minHeight || 480;
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) return null;
  const width = Math.max(minW, Math.min(Math.round(saved.width), 10000));
  const height = Math.max(minH, Math.min(Math.round(saved.height), 10000));
  const hasPos = Number.isFinite(saved.x) && Number.isFinite(saved.y);
  if (!hasPos || !isOnAnyDisplay({ x: saved.x, y: saved.y, width, height }, displays || [])) {
    return { width, height };
  }
  return { x: Math.round(saved.x), y: Math.round(saved.y), width, height };
}

function load(userDataDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(userDataDir, FILE), 'utf8'));
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null; /* no saved state yet, or it is not readable: the default */
  }
}

function save(userDataDir, state) {
  try {
    fs.writeFileSync(path.join(userDataDir, FILE), JSON.stringify(state));
  } catch {
    /* the window still closes; its place next time is simply not remembered */
  }
}

module.exports = { isOnAnyDisplay, safeBounds, load, save };
