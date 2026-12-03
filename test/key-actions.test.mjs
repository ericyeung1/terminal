// Which keys act on the drawings (public/js/key-actions.js). Run: node test/key-actions.test.mjs
import assert from 'node:assert/strict';
import { drawingKeyAction as act } from '../public/js/key-actions.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

ok('Delete, Ctrl+D, Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z map to drawing actions', () => {
  assert.equal(act({ key: 'Delete' }), 'delete');
  assert.equal(act({ key: 'd', ctrlKey: true }), 'duplicate');
  assert.equal(act({ key: 'z', ctrlKey: true }), 'undo');
  assert.equal(act({ key: 'Z', metaKey: true }), 'undo');
  assert.equal(act({ key: 'y', ctrlKey: true }), 'redo');
  assert.equal(act({ key: 'z', ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(act({ key: 'q', ctrlKey: true }), null);
  assert.equal(act({ key: 'z', ctrlKey: true, altKey: true }), null);
});

ok('with a dialog open (Settings included) or typing in a box, nothing acts on the drawings', () => {
  for (const ctx of [{ modalOpen: true }, { typing: true }]) {
    assert.equal(act({ key: 'Delete' }, ctx), null);
    assert.equal(act({ key: 'z', ctrlKey: true }, ctx), null);
    assert.equal(act({ key: 'y', ctrlKey: true }, ctx), null);
  }
});

ok('Escape closes Settings when it is open, even while typing in it', () => {
  assert.equal(act({ key: 'Escape' }, { settingsOpen: true, modalOpen: true, typing: true }), 'closeSettings');
  assert.equal(act({ key: 'Escape' }, {}), null);
});

console.log(`key-actions: ${n} checks passed`);
