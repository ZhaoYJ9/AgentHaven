'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const ui = join(__dirname, '..', 'ui');
const app = readFileSync(join(ui, 'app.js'), 'utf8');

function loadDashboard() {
  const elements = new Map();
  const document = Object.assign(new EventTarget(), {
    activeElement: { tagName: 'BODY' },
    createElement(tagName) {
      return Object.assign(new EventTarget(), {
        tagName,
        append() {},
        after() {},
        focus() { document.activeElement = this; },
        showModal() { this.open = true; },
        open: false,
      });
    },
    querySelector(selector) {
      if (selector === 'dialog[open]') return [...elements.values()].find((element) => element.open);
      if (!elements.has(selector)) elements.set(selector, this.createElement('DIV'));
      return elements.get(selector);
    },
    querySelectorAll() { return []; },
  });

  runInNewContext(app, {
    document,
    window: {},
    setInterval() {},
    // Startup requests do not need to resolve to exercise keyboard handling.
    fetch: () => new Promise(() => {}),
  }, { filename: 'ui/app.js' });

  const press = (key) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { document, press };
}

test('the dashboard opens shortcut help with ?', () => {
  const { document, press } = loadDashboard();
  assert.equal(press('?'), true);
  assert.equal(document.querySelector('#shortcuts-dialog').open, true);
});

test('the dashboard still focuses the new task and filter fields with n and /', () => {
  const { document, press } = loadDashboard();
  for (const [key, selector] of [['n', '#task-title'], ['/', '#filter']]) {
    document.activeElement = { tagName: 'BODY' };
    assert.equal(press(key), true);
    assert.equal(document.activeElement, document.querySelector(selector));
  }
});

test('shortcut help ignores form fields and an already open dialog', () => {
  const { document, press } = loadDashboard();
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    document.activeElement = { tagName };
    assert.equal(press('?'), false, tagName);
    assert.equal(document.querySelector('#shortcuts-dialog').open, false, tagName);
  }
  document.activeElement = { tagName: 'BODY' };
  document.querySelector('#ws-dialog').showModal();
  assert.equal(press('?'), false);
  assert.equal(document.querySelector('#shortcuts-dialog').open, false);
});

test('shortcut help lists all four keys and offers a native Close button', () => {
  const html = readFileSync(join(ui, 'index.html'), 'utf8');
  const dialog = html.match(/<dialog id="shortcuts-dialog"[^>]*>[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog, 'shortcut dialog is present');
  assert.deepEqual([...dialog.matchAll(/<kbd>([^<]+)<\/kbd>/g)].map((match) => match[1]), ['n', '/', '?', 'Esc']);
  assert.match(dialog, /<form\b[^>]*\bmethod="dialog"/);
  assert.match(dialog, /<button\b[^>]*\btype="submit"[^>]*>Close<\/button>/);
});
