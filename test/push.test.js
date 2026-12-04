'use strict';
// MCP resources with subscriptions (the inbox is pushed, not polled) and webhooks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Store } = require('../src/store');
const { createHandler } = require('../src/mcp');
const webhooks = require('../src/webhooks');
const { start } = require('../src/server');

const tmpStore = () => new Store({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ah-push-')) });
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
function session(s, agent = 'claude', protocolVersion = '2025-06-18') {
  const sent = [];
  const h = createHandler({ store: s, agent, notify: (m) => sent.push(m) });
  const rpc = (method, params) => h({ jsonrpc: '2.0', id: 1, method, params });
  const init = rpc('initialize', { protocolVersion, clientInfo: { name: agent } }).result;
  return { h, rpc, sent, init, read: (uri) => JSON.parse(rpc('resources/read', { uri }).result.contents[0].text) };
}
const updated = (uri) => ({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });

// ---- resources ---------------------------------------------------------------------

test('resources: the capability is advertised in every protocol version, titles only where the protocol has them', () => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const { init, rpc, h } = session(tmpStore(), 'claude', version);
    assert.equal(init.protocolVersion, version);
    assert.deepEqual(init.capabilities.resources, { subscribe: true }, version);
    const list = rpc('resources/list').result.resources;
    assert.deepEqual(list.map((r) => r.uri), ['agenthaven://inbox', 'agenthaven://board']);
    assert.equal('title' in list[0], version >= '2025-06-18', version);
    assert.equal(list[0].mimeType, 'application/json');
    const templates = rpc('resources/templates/list').result.resourceTemplates;
    assert.deepEqual(templates.map((t) => t.uriTemplate), ['agenthaven://task/{id}']);
    h.close();
  }
});

test('resources: read the inbox, the board and a task; unknown and foreign uris are refused', () => {
  const s = tmpStore();
  const { rpc, read, h } = session(s);
  const t = s.createTask({ title: 'Ship it', files: ['a.js'], actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  s.createTask({ title: 'Finished', actor: 'codex' });
  s.sendMessage({ actor: 'codex', to: 'claude', body: 'ready when you are' });

  const inbox = read('agenthaven://inbox');
  assert.deepEqual([inbox.agent, inbox.count, inbox.messages[0].body], ['claude', 1, 'ready when you are']);
  assert.equal(read('agenthaven://inbox').count, 1, 'reading the resource marks nothing as read');
  const board = read('agenthaven://board');
  assert.deepEqual(board.counts, { todo: 1, doing: 1, blocked: 0, review: 0, done: 0 });
  assert.deepEqual(board.tasks.map((x) => [x.title, x.status]), [['Ship it', 'doing'], ['Finished', 'todo']]);
  assert.equal(read(`agenthaven://task/${t.id}`).title, 'Ship it');
  assert.deepEqual(rpc('resources/list').result.resources.map((r) => r.uri), ['agenthaven://inbox', 'agenthaven://board', `agenthaven://task/${t.id}`], 'tasks you hold are listed');

  for (const uri of ['agenthaven://task/task_nope', 'agenthaven://nope', 'file:///etc/passwd', 'agenthaven://task/../x', undefined]) {
    assert.equal(rpc('resources/read', { uri }).error.code, -32002, String(uri));
    assert.equal(rpc('resources/subscribe', { uri }).error.code, -32002, String(uri));
  }
  h.close();
});

test('resources: a subscription is told when its resource changed, and only then', () => {
  const s = tmpStore();
  const { rpc, sent, h } = session(s);
  const t = s.createTask({ title: 'Mine', actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  const inbox = 'agenthaven://inbox';
  const task = `agenthaven://task/${t.id}`;
  assert.deepEqual(rpc('resources/subscribe', { uri: inbox }).result, {});
  assert.deepEqual(rpc('resources/subscribe', { uri: task }).result, {});
  const poll = () => h.resources.poll();

  assert.deepEqual(poll(), [], 'nothing changed yet');
  s.heartbeat({ actor: 'codex' });
  s.heartbeat({ actor: 'claude' }); // renews the lease of the task: not news
  s.createTask({ title: 'Someone else\'s business', actor: 'codex' });
  assert.deepEqual(poll(), [], 'other agents\' activity and a renewed lease wake nobody');

  s.sendMessage({ actor: 'codex', to: 'claude', body: 'look at this' });
  assert.deepEqual(poll(), [inbox]);
  assert.deepEqual(sent, [updated(inbox)]);
  assert.deepEqual(poll(), [], 'told once');

  s.comment(t.id, { actor: 'codex', body: 'a question about your task' });
  assert.deepEqual(poll().sort(), [inbox, task].sort());

  rpc('resources/unsubscribe', { uri: inbox });
  s.sendMessage({ actor: 'codex', to: 'claude', body: 'again' });
  s.deleteTask(t.id, { actor: 'you', version: s.getTask(t.id).version });
  assert.deepEqual(poll(), [task], 'a deleted task is one last update');
  assert.equal(sent.length, 4);
  assert.deepEqual(h.resources.subscriptions(), [task]);
  h.close();
  assert.deepEqual(h.resources.subscriptions(), []);
});

test('resources: subscriptions are capped per session', () => {
  const s = tmpStore();
  const { rpc, h } = session(s);
  const ids = Array.from({ length: 51 }, (_, i) => s.createTask({ title: `T${i}`, actor: 'claude' }).id);
  const results = ids.map((id) => rpc('resources/subscribe', { uri: `agenthaven://task/${id}` }));
  assert.equal(results.filter((r) => r.result).length, 50);
  assert.match(results[50].error.message, /at most 50 subscriptions/);
  h.close();
});

test('resources: the workspace file is watched, so the push needs no polling by the agent', async () => {
  const s = tmpStore();
  s.registerAgent({ actor: 'codex' });
  const { rpc, sent, h } = session(s);
  rpc('resources/subscribe', { uri: 'agenthaven://inbox' });
  await new Promise((r) => setTimeout(r, 1100)); // let the watcher take its first look at the file
  s.sendMessage({ actor: 'codex', to: 'claude', body: 'pushed' });
  await until(() => sent.length > 0);
  assert.deepEqual(sent[0], updated('agenthaven://inbox'));
  h.close();
});

// ---- webhooks ----------------------------------------------------------------------

function receiver(answer = (req, res) => res.writeHead(204).end()) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push({ url: req.url, headers: req.headers, body }); answer(req, res, got.length); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ got, server, url: `http://127.0.0.1:${server.address().port}/hook` })));
}

test('webhooks: only a human sets them; other hosts need an explicit allow and https', () => {
  const s = tmpStore();
  s.takeLead({ actor: 'you', agent: 'lead-bot' });
  const local = { url: 'http://127.0.0.1:9000/hook' };
  assert.throws(() => webhooks.set(s, [local], 'claude'), /only a human sets webhooks/);
  assert.throws(() => webhooks.set(s, [local], 'lead-bot'), /only a human sets webhooks/);
  assert.throws(() => webhooks.set(s, [{ url: 'https://hooks.example.com/x' }], 'you'), /hooks\.example\.com is not this computer; set allowRemote: true/);
  assert.throws(() => webhooks.set(s, [{ url: 'http://hooks.example.com/x', allowRemote: true }], 'you'), /another host must use https/);
  assert.throws(() => webhooks.set(s, [{ url: 'http://127.0.0.1.example.com/x' }], 'you'), /is not this computer/);
  assert.throws(() => webhooks.set(s, [{ url: 'http://user:pw@127.0.0.1/x' }], 'you'), /must not carry a user name or password/);
  assert.throws(() => webhooks.set(s, [{ url: 'file:///etc/passwd' }], 'you'), /must start with http/);
  assert.throws(() => webhooks.set(s, [{ ...local, events: ['Task Done'] }], 'you'), /webhook events must be a list/);
  assert.throws(() => webhooks.set(s, [{ ...local, secret: 'short' }], 'you'), /secret must be 16 to 200 characters/);
  assert.throws(() => webhooks.set(s, Array(11).fill(local), 'you'), /at most 10 webhooks/);
  assert.equal(s.getSettings().webhooks, undefined, 'nothing was saved by a refused call');

  const res = webhooks.set(s, [{ id: 'a', ...local }, { id: 'b', url: 'https://hooks.example.com/x', allowRemote: true, events: ['task.*'] }, { id: 'c', url: 'http://localhost:1/x' }, { id: 'd', url: 'http://[::1]:1/x' }], 'you');
  assert.deepEqual(res.newSecrets.map((x) => x.id), ['a', 'b', 'c', 'd']);
  assert.ok(res.webhooks.every((h) => h.hasSecret && !('secret' in h)));
  // Saving again keeps the secrets it has.
  const again = webhooks.set(s, [{ id: 'a', ...local, events: ['task.done'] }], 'you');
  assert.deepEqual(again.newSecrets, []);
  assert.equal(s.getSettings().webhooks[0].secret, res.newSecrets[0].secret);
});

test('webhooks: selected events are POSTed as signed JSON; history is not replayed', async () => {
  const s = tmpStore();
  const rx = await receiver();
  const old = s.createTask({ title: 'Before the webhook existed', actor: 'claude' });
  const { newSecrets } = webhooks.set(s, [{ id: 'main', url: rx.url, events: ['task.done', 'message.*'] }], 'you');
  const engine = webhooks.start(s, { timer: false });
  try {
    engine.tick();
    assert.equal(engine.status().queued, 0, 'starts from now');
    s.updateTask(old.id, { actor: 'you', version: 1, status: 'done' });
    s.createTask({ title: 'Not selected', actor: 'claude' });
    s.sendMessage({ actor: 'claude', to: 'codex', body: 'hello' });
    engine.tick();
    await until(() => engine.idle());

    assert.deepEqual(rx.got.map((g) => g.headers['x-agenthaven-event']), ['task.done', 'message.sent']);
    const [first] = rx.got;
    const event = JSON.parse(first.body);
    assert.deepEqual([event.event, event.actor, event.ref, event.workspace], ['task.done', 'you', old.id, 'default']);
    assert.deepEqual(event.task, { id: old.id, title: 'Before the webhook existed', status: 'done', assignee: null, priority: 2 });
    assert.equal(first.headers['x-agenthaven-delivery'], event.id);
    assert.equal(first.headers['content-type'], 'application/json');
    const sig = first.headers['x-agenthaven-signature'];
    assert.match(sig, /^t=\d+,v1=[0-9a-f]{64}$/);
    assert.equal(webhooks.verify(newSecrets[0].secret, sig, first.body), true);
    assert.equal(webhooks.verify(newSecrets[0].secret, sig, `${first.body} `), false, 'a changed body');
    assert.equal(webhooks.verify('another-secret-entirely', sig, first.body), false);
    assert.equal(webhooks.verify(newSecrets[0].secret, sig, first.body, { now: Date.now() + 3600000 }), false, 'an old signature');
    assert.deepEqual(engine.status().hooks.main.delivered, 2);

    // A second engine (a restarted server) continues after the last delivered event.
    const next = webhooks.start(s, { timer: false });
    next.tick();
    assert.equal(next.status().queued, 0);
    next.stop();
  } finally { engine.stop(); rx.server.close(); }
});

test('webhooks: payloads pass Guard again, so a secret never leaves in one', async () => {
  const s = tmpStore();
  const rx = await receiver();
  webhooks.set(s, [{ id: 'main', url: rx.url }], 'you');
  const engine = webhooks.start(s, { timer: false });
  const token = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
  try {
    engine.tick();
    // A log line written around Guard (an old file, a hand edit).
    s.withLock((data) => Store.log(data, 'script', 'custom.event', null, { note: `deploy with ${token}`, nested: [{ deep: `again ${token}` }] }));
    engine.tick();
    await until(() => rx.got.length === 1);
    assert.ok(!rx.got[0].body.includes(token));
    assert.match(JSON.parse(rx.got[0].body).detail.note, /^deploy with \[/);
  } finally { engine.stop(); rx.server.close(); }
  assert.equal(webhooks.scrub({ a: 'x'.repeat(5000) }).a.length, 2001);
});

test('webhooks: failed deliveries are retried a few times, then dropped and counted', async () => {
  const s = tmpStore();
  webhooks.set(s, [{ id: 'flaky', url: 'http://127.0.0.1:9/x', events: ['note.added'] }, { id: 'dead', url: 'http://127.0.0.1:9/y', events: ['note.added'] }], 'you');
  const calls = { flaky: 0, dead: 0 };
  const send = async (hook) => { calls[hook.id] += 1; return hook.id === 'flaky' && calls.flaky === 3 ? { ok: true, status: 200 } : { ok: false, status: 503, error: 'HTTP 503' }; };
  const engine = webhooks.start(s, { timer: false, send, retryMs: [1, 1, 1] });
  try {
    engine.tick();
    s.addNote({ title: 'n', body: 'b', actor: 'claude' });
    await until(() => { engine.tick(); return engine.idle(); });
    assert.deepEqual(calls, { flaky: 3, dead: webhooks.LIMITS.attempts });
    const st = engine.status().hooks;
    assert.deepEqual([st.flaky.delivered, st.flaky.failed, st.dead.delivered, st.dead.failed, st.dead.lastError], [1, 0, 0, 1, 'HTTP 503']);
  } finally { engine.stop(); }
});

test('webhooks: the queue is bounded and a slow receiver never holds up a write', async () => {
  const s = tmpStore();
  webhooks.set(s, [{ id: 'slow', url: 'http://127.0.0.1:9/x', events: ['note.added'] }], 'you');
  const hanging = [];
  const engine = webhooks.start(s, { timer: false, send: () => new Promise((resolve) => hanging.push(resolve)) });
  try {
    engine.tick();
    const t0 = Date.now();
    for (let i = 0; i < 230; i += 1) s.addNote({ title: `n${i}`, body: 'b', actor: 'claude' });
    engine.tick();
    assert.equal(s.listNotes().length, 230, 'every write went through');
    assert.ok(Date.now() - t0 < 20000);
    const st = engine.status();
    assert.equal(st.queued, webhooks.LIMITS.queue);
    assert.equal(st.hooks.slow.dropped, 30);
    assert.equal(hanging.length, webhooks.LIMITS.parallel, 'only a few deliveries run at once');
  } finally { engine.stop(); hanging.forEach((r) => r({ ok: true })); }
});

test('webhooks: a receiver that does not answer times out, and redirects are not followed', async () => {
  const elsewhere = await receiver();
  const silent = await receiver(() => { /* never answers */ });
  const redirect = await receiver((req, res) => res.writeHead(302, { Location: elsewhere.url }).end());
  const body = JSON.stringify({ id: 'evt_1', event: 'task.done' });
  try {
    const slow = await webhooks.post({ url: silent.url, secret: 's'.repeat(32) }, body, { timeoutMs: 150 });
    assert.deepEqual([slow.ok, slow.error], [false, 'no answer within 150 ms']);
    const moved = await webhooks.post({ url: redirect.url, secret: 's'.repeat(32) }, body);
    assert.deepEqual([moved.ok, moved.status], [false, 302]);
    assert.equal(elsewhere.got.length, 0);
    // A URL edited by hand into the settings is checked again when it is called.
    const remote = await webhooks.post({ url: 'http://example.com/x', secret: 's'.repeat(32) }, body);
    assert.deepEqual([remote.ok, remote.final], [false, true]);
  } finally { for (const r of [elsewhere, silent, redirect]) { r.server.closeAllConnections?.(); r.server.close(); } }
});

test('webhooks: the server process delivers them', async () => {
  const s = tmpStore();
  const rx = await receiver();
  const { server, url } = await start({ store: s, dream: false });
  const json = { 'Content-Type': 'application/json' };
  try {
    const set = await (await fetch(`${url}api/webhooks`, { method: 'PUT', headers: json, body: JSON.stringify({ webhooks: [{ id: 'ci', url: rx.url, events: ['task.created'] }] }) })).json();
    await new Promise((r) => setTimeout(r, 1200)); // the delivery loop takes its starting point
    await fetch(`${url}api/tasks`, { method: 'POST', headers: { ...json, 'X-AgentHaven-Agent': 'claude' }, body: JSON.stringify({ title: 'Seen by the webhook' }) });
    await until(() => rx.got.some((g) => g.headers['x-agenthaven-event'] === 'task.created'));
    const hit = rx.got.find((g) => g.headers['x-agenthaven-event'] === 'task.created');
    assert.equal(JSON.parse(hit.body).task.title, 'Seen by the webhook');
    assert.ok(webhooks.verify(set.newSecrets[0].secret, hit.headers['x-agenthaven-signature'], hit.body));

    assert.deepEqual(await (await fetch(`${url}api/webhooks/ci/test`, { method: 'POST' })).json(), { queued: true, id: 'ci' });
    await until(() => rx.got.some((g) => g.headers['x-agenthaven-event'] === 'webhook.test'));
    const status = await (await fetch(`${url}api/webhooks`)).json();
    assert.ok(status.delivery.hooks.ci.delivered >= 2);
    assert.equal((await fetch(`${url}api/webhooks/nope/test`, { method: 'POST' })).status, 404);
  } finally { server.close(); rx.server.close(); }
});
