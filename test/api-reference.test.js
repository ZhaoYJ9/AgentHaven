'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
const routes = [...source.matchAll(/^\s*\['(GET|POST|PUT|PATCH|DELETE)',\s*\/(\^.*?\$)\//gm)]
  .map((m) => ({ method: m[1], pattern: new RegExp(m[2]), parameters: (m[2].match(/\(/g) || []).length }));

function assertCovered(markdown, registered = routes) {
  const rows = [...markdown.matchAll(/^\| `(GET|POST|PUT|PATCH|DELETE)` \| `([^`]+)` \|/gm)]
    .map((m) => ({ method: m[1], pathname: m[2].replace(/:[\w]+/g, 'example'), parameters: (m[2].match(/:[\w]+/g) || []).length }));
  assert.ok(registered.length > 0, 'route extraction must not silently become empty');
  for (const route of registered) {
    assert.ok(rows.some((row) => row.method === route.method && row.parameters === (route.parameters || 0) && route.pattern.test(row.pathname)),
      `undocumented route: ${route.method} ${route.pattern}`);
  }
}

test('HTTP reference covers every registered method and path', () => {
  const markdown = fs.readFileSync(path.join(__dirname, '../docs/api.md'), 'utf8');
  assertCovered(markdown);
  assert.match(markdown, /\| `GET` \| `\/api\/stream` \|/);
});

test('coverage detects a newly added route without documentation', () => {
  const markdown = fs.readFileSync(path.join(__dirname, '../docs/api.md'), 'utf8');
  assert.throws(() => assertCovered(markdown, [...routes, { method: 'GET', pattern: /^\/api\/new-route$/ }]),
    /undocumented route/);
});

test('a literal next-task row cannot stand in for the task-id route', () => {
  assert.throws(() => assertCovered('| `GET` | `/api/tasks/next` | preview |', [
    { method: 'GET', pattern: /^\/api\/tasks\/([\w-]+)$/, parameters: 1 },
  ]), /undocumented route/);
});
