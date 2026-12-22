/* Remembering the window's place between launches (src/winstate.js), in
   plain Node. */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isOnAnyDisplay, safeBounds, load, save } = require('../src/winstate');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adddots-winstate-'));
}

const FULL_HD = { x: 0, y: 0, width: 1920, height: 1080 };

test('a window is on a display only by a real corner, not a sliver', () => {
  assert.ok(isOnAnyDisplay({ x: 100, y: 100, width: 800, height: 600 }, [FULL_HD]));
  assert.ok(
    !isOnAnyDisplay({ x: 1900, y: 1070, width: 800, height: 600 }, [FULL_HD]),
    'only 20x10 is on screen',
  );
  assert.ok(!isOnAnyDisplay({ x: -5000, y: -5000, width: 800, height: 600 }, [FULL_HD]));
});

test('safeBounds keeps a position that still lands on some display', () => {
  const saved = { x: 100, y: 80, width: 1000, height: 700, maximized: false };
  assert.deepEqual(safeBounds(saved, [FULL_HD]), { x: 100, y: 80, width: 1000, height: 700 });
});

test('safeBounds drops the position when no display has it, keeps the size', () => {
  const saved = { x: 4000, y: 4000, width: 1000, height: 700 };
  assert.deepEqual(safeBounds(saved, [FULL_HD]), { width: 1000, height: 700 });
});

test('safeBounds never shrinks below the window minimums, or past something absurd', () => {
  assert.deepEqual(safeBounds({ width: 10, height: 10 }, [FULL_HD], { minWidth: 360, minHeight: 480 }), {
    width: 360,
    height: 480,
  });
  assert.deepEqual(safeBounds({ width: 999999, height: 999999 }, [FULL_HD]), { width: 10000, height: 10000 });
});

test('safeBounds says nothing for a state with no usable size', () => {
  assert.equal(safeBounds(null, [FULL_HD]), null);
  assert.equal(safeBounds({ x: 1, y: 1 }, [FULL_HD]), null);
});

test('save then load round-trips, and a missing or broken file is simply no state', () => {
  const dir = tmp();
  assert.equal(load(dir), null);
  const state = { x: 10, y: 20, width: 1000, height: 700, maximized: true };
  save(dir, state);
  assert.deepEqual(load(dir), state);
  fs.writeFileSync(path.join(dir, 'window-state.json'), 'not json');
  assert.equal(load(dir), null);
  fs.rmSync(dir, { recursive: true });
});

test('save does not throw when the folder cannot be written to', () => {
  assert.doesNotThrow(() => save(path.join(os.tmpdir(), 'adddots-missing-' + Date.now()), { width: 1 }));
});
