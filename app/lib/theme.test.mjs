import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { THEME_SCRIPT } from './theme.mjs';

// Runs THEME_SCRIPT the way the inline <head> script runs: with window,
// document, localStorage and matchMedia as globals, no DOM beyond
// document.documentElement.dataset.
function runThemeScript({ saved = null, dark = false, throws = false } = {}) {
  const dataset = {};
  const changeListeners = [];
  const media = {
    matches: dark,
    addEventListener(event, listener) {
      if (event === 'change') changeListeners.push(listener);
    },
  };
  const fakeWindow = {
    matchMedia: () => media,
    addEventListener: () => {},
  };
  const fakeLocalStorage = {
    getItem() {
      if (throws) throw new Error('storage blocked');
      return saved;
    },
    setItem: () => {},
  };
  const context = vm.createContext({
    window: fakeWindow,
    document: { documentElement: { dataset } },
    localStorage: fakeLocalStorage,
  });
  vm.runInContext(THEME_SCRIPT, context);
  return {
    dataset,
    media,
    fireChange() {
      changeListeners.forEach((listener) => listener());
    },
  };
}

test('nothing saved on a light device resolves to light', () => {
  const { dataset } = runThemeScript({ saved: null, dark: false });
  assert.equal(dataset.theme, 'light');
});

test('nothing saved on a dark device resolves to dark', () => {
  const { dataset } = runThemeScript({ saved: null, dark: true });
  assert.equal(dataset.theme, 'dark');
});

test("saved 'light' wins on a dark device", () => {
  const { dataset } = runThemeScript({ saved: 'light', dark: true });
  assert.equal(dataset.theme, 'light');
});

test("saved 'dark' wins on a light device", () => {
  const { dataset } = runThemeScript({ saved: 'dark', dark: false });
  assert.equal(dataset.theme, 'dark');
});

test('localStorage throwing falls back to the device preference', () => {
  const { dataset } = runThemeScript({ dark: true, throws: true });
  assert.equal(dataset.theme, 'dark');
});

test('the matchMedia change listener re-applies the theme', () => {
  const { dataset, media, fireChange } = runThemeScript({ saved: null, dark: false });
  assert.equal(dataset.theme, 'light');
  media.matches = true;
  fireChange();
  assert.equal(dataset.theme, 'dark');
  media.matches = false;
  fireChange();
  assert.equal(dataset.theme, 'light');
});
