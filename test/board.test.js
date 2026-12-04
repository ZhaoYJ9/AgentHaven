'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { createHandler, vendorOf } = require('../src/mcp');
const { start } = require('../src/server');
const wb = require('../src/workboard');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tmpDir = (p = 'ah-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tmpStore = (opts = {}) => new Store({ dataDir: tmpDir(), ...opts });


test('leases: a quiet agent loses its claim, a heartbeat keeps it', async () => {
  let time = Date.now();
  const s = tmpStore({ leaseMs: 2000, now: () => time });
  const a = s.createTask({ title: 'A', files: ['src/a.js'], actor: 'x' });
  const b = s.createTask({ title: 'B', actor: 'x' });
  s.claimTask(a.id, { actor: 'claude' });
  s.claimTask(b.id, { actor: 'codex' });

  time += 1200;
  s.heartbeat({ actor: 'codex' });

  time += 900;
  const after = s.getTask(a.id);
  assert.equal(after.status, 'todo');
  assert.equal(after.assignee, null);
  assert.match(after.handoffs.at(-1).summary, /Lease expired/);
  assert.equal(s.getTask(b.id).assignee, 'codex');
  assert.ok(s.activity().some((e) => e.action === 'task.lease_expired' && e.ref === a.id));
  assert.deepEqual(s.fileClaims(), []);
  assert.equal(s.claimTask(a.id, { actor: 'gemini' }).assignee, 'gemini');
});

test('dependencies: no claim before they are done, no cycles', () => {
  const s = tmpStore();
  const design = s.createTask({ title: 'Design', actor: 'x' });
  const build = s.createTask({ title: 'Build', dependsOn: [design.id], actor: 'x' });
  assert.deepEqual(s.listTasks().find((t) => t.id === build.id).waitingOn, [design.id]);
  assert.throws(() => s.claimTask(build.id, { actor: 'codex' }), /waiting on "Design"/);
  const d = s.getTask(design.id);
  assert.throws(() => s.updateTask(design.id, { version: d.version, dependsOn: [build.id], actor: 'x' }), /cycle/);
  assert.throws(() => s.createTask({ title: 'Z', dependsOn: ['task_nope'], actor: 'x' }), /not found/);
  s.updateTask(design.id, { version: d.version, status: 'done', actor: 'x' });
  assert.equal(s.claimTask(build.id, { actor: 'codex' }).status, 'doing');
});

test('next_task: priority first, skills and files respected, claims atomically', () => {
  const s = tmpStore();
  s.registerAgent({ actor: 'trainer', kind: 'neural-network', skills: ['GPU'] });
  const low = s.createTask({ title: 'Low', priority: 3, actor: 'x' });
  const gpu = s.createTask({ title: 'Train', priority: 0, skills: ['gpu'], actor: 'x' });
  const high = s.createTask({ title: 'High', priority: 'P1', files: ['src/'], actor: 'x' });
  const busy = s.createTask({ title: 'Busy', files: ['src/x.js'], actor: 'x' });
  s.claimTask(busy.id, { actor: 'gemini' });
  const forCodex = s.nextTask({ actor: 'codex' });
  assert.equal(forCodex.task.id, low.id, 'gpu task needs skills, src/ is in use');
  assert.ok(forCodex.skipped.some((r) => r.startsWith(gpu.id)));
  assert.ok(forCodex.skipped.some((r) => r.startsWith(high.id) && /gemini/.test(r)));
  const forTrainer = s.nextTask({ actor: 'trainer', claim: true });
  assert.equal(forTrainer.task.id, gpu.id);
  assert.equal(forTrainer.task.assignee, 'trainer');
  assert.ok(forTrainer.task.leaseUntil);
});

test('review: criteria and a second pair of eyes gate "done"', () => {
  const s = tmpStore();
  const t = s.createTask({ title: 'Fix', criteria: ['has test', 'docs updated'], review: true, actor: 'roel' });
  s.claimTask(t.id, { actor: 'codex' });
  let cur = s.getTask(t.id);
  assert.throws(() => s.updateTask(t.id, { version: cur.version, status: 'done', actor: 'codex' }), /criteria still open/);
  s.setCriterion(t.id, { actor: 'codex', criterion: '1', done: true });
  s.setCriterion(t.id, { actor: 'codex', criterion: 'docs updated', done: true });
  cur = s.getTask(t.id);
  assert.throws(() => s.updateTask(t.id, { version: cur.version, status: 'done', actor: 'codex' }), /review/);
  assert.throws(() => s.updateTask(t.id, { version: cur.version, status: 'done', actor: 'gemini' }), /codex holds this task/);
  s.submitForReview(t.id, { actor: 'codex', summary: 'done', verification: 'npm test: 12 passed' });
  assert.throws(() => s.reviewTask(t.id, { actor: 'codex', approve: true }), /own work/);
  assert.throws(() => s.reviewTask(t.id, { actor: 'claude', approve: false }), /comment/);
  const back = s.reviewTask(t.id, { actor: 'claude', approve: false, comment: 'add an edge case' });
  assert.equal(back.status, 'doing');
  s.submitForReview(t.id, { actor: 'codex', summary: 'edge case added', verification: 'npm test: 13 passed' });
  const ok = s.reviewTask(t.id, { actor: 'claude', approve: true, comment: 'lgtm' });
  assert.equal(ok.status, 'done');
  assert.equal(ok.reviewedBy, 'claude');
  assert.deepEqual(ok.comments.map((c) => c.kind), ['review-request', 'changes-requested', 'review-request', 'approval']);
});

test('a human may close or reassign any task', () => {
  const s = tmpStore();
  const t = s.createTask({ title: 'X', review: true, actor: 'roel' });
  s.claimTask(t.id, { actor: 'codex' });
  const cur = s.getTask(t.id);
  assert.equal(s.updateTask(t.id, { version: cur.version, status: 'done', actor: 'you' }).status, 'done');
});

test('progress: usage adds up, metrics become series, the budget blocks the task', () => {
  const s = tmpStore();
  const t = s.createTask({ title: 'Train', budget: { costUsd: 1 }, actor: 'roel' });
  assert.throws(() => s.reportProgress(t.id, { actor: 'trainer', progress: 10 }), /claim the task first/);
  s.claimTask(t.id, { actor: 'trainer' });
  s.reportProgress(t.id, { actor: 'trainer', progress: 25, usage: { costUsd: 0.6, tokens: 10 }, metrics: { loss: 1.2 } });
  const r = s.reportProgress(t.id, { actor: 'trainer', progress: 50, usage: { costUsd: 0.6 }, metrics: { loss: 0.8 } });
  assert.equal(r.status, 'blocked');
  assert.match(r.blockedReason, /Budget exceeded: \$1\.20 of \$1\.00/);
  const full = s.getTask(t.id);
  assert.deepEqual(full.metrics.loss.map((p) => p.v), [1.2, 0.8]);
  assert.equal(full.usage.tokens, 10);
  assert.deepEqual(s.listTasks()[0].metrics, { loss: 0.8 });
  assert.throws(() => s.reportProgress(t.id, { actor: 'trainer', progress: 120 }), /0\.\.100/);
  assert.throws(() => s.reportProgress(t.id, { actor: 'trainer', metrics: { loss: 'x' } }), /number/);
  assert.equal(s.stats().usage.costUsd, 1.2);
});

test('events: a cursor returns only what is new', () => {
  const s = tmpStore();
  const first = s.events({ since: 0 });
  s.createTask({ title: 'A', actor: 'x' });
  s.createTask({ title: 'B', actor: 'x' });
  const page = s.events({ since: first.cursor });
  assert.deepEqual(page.events.map((e) => e.detail), ['A', 'B']);
  assert.equal(s.events({ since: page.cursor }).events.length, 0);
});

test('paths normalise and delete needs a version', () => {
  const s = tmpStore();
  const t = s.createTask({ title: 'P', files: ['src//a.js', './src/./b.js', 'src/lib/../c.js', '.'], actor: 'x' });
  assert.deepEqual(t.files, ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.throws(() => s.deleteTask(t.id, { actor: 'x' }), { code: 'INVALID' });
  const dep = s.createTask({ title: 'Q', dependsOn: [t.id], actor: 'x' });
  s.deleteTask(t.id, { version: 1, actor: 'x' });
  assert.deepEqual(s.getTask(dep.id).dependsOn, []);
});

test('listTasks: an unknown status is an error, not an empty board', async () => {
  const s = tmpStore();
  s.createTask({ title: 'a', actor: 'you' });
  assert.equal(s.listTasks().length, 1);
  assert.equal(s.listTasks({ status: '' }).length, 1);
  assert.equal(s.listTasks({ status: 'todo' }).length, 1);
  assert.equal(s.listTasks({ status: 'doing' }).length, 0);
  assert.throws(() => s.listTasks({ status: 'In Progress' }), /status must be one of todo, doing, blocked, review, done/);
  assert.throws(() => s.listTasks({ status: 'bogus' }), /status must be one of/);
  const { server, url } = await start({ store: s });
  try {
    const bad = await fetch(`${url}api/tasks?status=In%20Progress`);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /status must be one of todo, doing, blocked, review, done/);
    assert.equal((await fetch(`${url}api/tasks?status=todo`)).status, 200);
  } finally {
    server.close();
  }
});

test('schema 1 workspace files still load', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'default.json'), `﻿${JSON.stringify({ schema: 1, tasks: [{ id: 'task_aaaaaaaaaaaa', title: 'Old', description: '', status: 'todo', assignee: null, files: [], createdBy: 'x', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', version: 1 }], notes: [], log: [{ id: 'evt_1', at: '2026-01-01T00:00:00.000Z', actor: 'x', action: 'task.created' }] })}`);
  const s = new Store({ dataDir: dir });
  const [t] = s.listTasks();
  assert.equal(t.priority, 2);
  assert.deepEqual(t.criteria, []);
  assert.equal(s.claimTask(t.id, { actor: 'codex' }).status, 'doing');
  assert.equal(s.activity()[0].seq, 2);
});

test('workboard: agents of any vendor collaborate by editing WORKBOARD.md', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const add = (...lines) => fs.appendFileSync(file, `${lines.join('\n')}\n`);
  add('codex: hello kind=llm vendor=OpenAI model=gpt-5 skills=python', '- gemini: hello vendor=Google',
    'codex: new P1 Add retry [files: src/fetch.js] [criteria: retries 3 times; has test] [review]', 'nonsense');
  let r = wb.syncOnce(s, dir);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true, false]);
  const [task] = s.listTasks();
  assert.equal(task.priority, 1);
  assert.deepEqual(task.files, ['src/fetch.js']);
  assert.equal(task.criteria.length, 2);
  const short = task.id.slice(5, 10);
  add(`gemini: next`, `codex: claim ${short}`, `gemini: progress ${short} 40% halfway | tokens=1000 cost=0.02 tests=12`,
    `gemini: check ${short} 1`, `gemini: check ${short} 2`, `gemini: done ${short} retry with backoff | verified: npm test, 31 passed`, `gemini: approve ${short}`, `codex: approve ${short} nice`);
  r = wb.syncOnce(s, dir);
  assert.deepEqual(r.results.map((x) => x.ok), [true, false, true, true, true, true, false, true]);
  assert.match(r.results[1].message, /claimed by gemini/);
  assert.match(r.results[6].message, /own work/);
  const done = s.getTask(task.id);
  assert.equal(done.status, 'done');
  assert.equal(done.reviewedBy, 'codex');
  assert.equal(done.usage.costUsd, 0.02);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /## Recently done[\s\S]*Add retry/);
  assert.match(text, /\| codex \| llm \| OpenAI \/ gpt-5 \|/);
  assert.match(text, /✗ `codex: approve|✗ `gemini: approve/);
  assert.deepEqual(wb.inboxLines(text), [], 'the Inbox is emptied after a sync');
  const log = fs.readFileSync(path.join(dir, wb.LOGBOOK), 'utf8');
  assert.match(log, /\*\*codex\*\* · approved/);
  const lines = log.split('\n').length;
  wb.syncOnce(s, dir);
  assert.equal(fs.readFileSync(path.join(dir, wb.LOGBOOK), 'utf8').split('\n').length, lines, 'the logbook is append-only, no repeats');
});

test('workboard: a progress line without a valid percentage is refused with a hint', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-progress-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const add = (...lines) => fs.appendFileSync(file, `${lines.join('\n')}\n`);
  add('codex: new P1 Add retry');
  wb.syncOnce(s, dir);
  const [task] = s.listTasks();
  const short = task.id.slice(5, 10);
  add(`codex: claim ${short}`);
  wb.syncOnce(s, dir);
  const before = s.getTask(task.id);

  add(`codex: progress ${short} 50 percent tests pass`,
    `codex: progress ${short}`,
    `codex: progress ${short} -5%`,
    `codex: progress ${short} 150% too far`);
  let r = wb.syncOnce(s, dir);
  assert.deepEqual(r.results.map((x) => x.ok), [false, false, false, false]);
  for (const x of r.results.slice(0, 3)) assert.match(x.message, /write "progress <task> 40%/);
  assert.match(r.results[3].message, /0\.\.100/);
  const unchanged = s.getTask(task.id);
  assert.equal(unchanged.progress, before.progress);
  assert.equal(unchanged.progressNote, before.progressNote);
  assert.deepEqual(unchanged.metrics, before.metrics);

  add(`codex: progress ${short} 40% retry works | tokens=1 cost=0.01`,
    `codex: progress ${short} | loss=0.41`);
  r = wb.syncOnce(s, dir);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]);
  const after = s.getTask(task.id);
  assert.equal(after.progress, 40);
  assert.equal(after.progressNote, 'retry works');
  assert.equal(after.usage.tokens, 1);
  assert.equal(after.usage.costUsd, 0.01);
  assert.equal(after.metrics.loss.at(-1).v, 0.41);
});

test('workboard: parsing helpers', () => {
  assert.deepEqual(wb.parseProgress('40% epoch 4 | loss=0.5 cost=0.1 tokens=20'), { progress: 40, message: 'epoch 4', usage: { costUsd: 0.1, tokens: 20 }, metrics: { loss: 0.5 } });
  assert.throws(() => wb.parseProgress('10% | loss=abc'), /key=number/);
  const n = wb.parseNew('P0 Ship it [after: task_abc, task_def] [skills: gpu] [budget: $3] [review]');
  assert.equal(n.title, 'Ship it');
  assert.equal(n.priority, 0);
  assert.deepEqual(n.dependsOn, ['task_abc', 'task_def']);
  assert.deepEqual(n.budget, { costUsd: 3 });
  assert.deepEqual(wb.parseNew('x [budget: 3]').budget, { costUsd: 3 });
  assert.deepEqual(wb.parseNew('x [budget: 0.5]').budget, { costUsd: 0.5 });
  assert.throws(() => wb.parseNew('x [budget: ]'), /needs an amount/);
  assert.throws(() => wb.parseNew('x [budget: $]'), /needs an amount/);
  assert.throws(() => wb.parseNew('x [budget: $ ]'), /needs an amount/);
  assert.equal(n.review, true);
  assert.throws(() => wb.parseNew('P5 fix it'), /priority must be P0 \(urgent\) to P3 \(low\)/);
  assert.throws(() => wb.parseNew('P9 fix it'), /priority must be P0 \(urgent\) to P3 \(low\)/);
  assert.throws(() => wb.parseNew('x [file: a.js]'), /unknown option \[file: \.\.\.\]; use files, after, skills, criteria, budget or \[review\]/);
  assert.throws(() => wb.parseNew('x [depends: y]'), /unknown option \[depends: \.\.\.\]/);
  assert.equal(wb.parseNew('Fix [WIP] banner').title, 'Fix [WIP] banner');
  assert.equal(wb.parseNew('P1 another [files: a.js]').title, 'another');
});

test('MCP: vendor detection, next_task, progress and review tools', () => {
  const s = tmpStore();
  assert.equal(vendorOf('codex-mcp-client'), 'OpenAI');
  assert.equal(vendorOf('gemini-cli'), 'Google');
  assert.equal(vendorOf('claude-code'), 'Anthropic');
  const call = (h, name, args) => {
    const res = h({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }).result;
    return res.isError ? { error: res.content[0].text } : JSON.parse(res.content[0].text);
  };
  const codex = createHandler({ store: s });
  codex({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client', version: '1.0' } } });
  const claude = createHandler({ store: s, agent: 'claude' });
  claude({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-code' } } });
  const agents = call(codex, 'list_agents', {});
  assert.equal(agents.find((a) => a.name === 'codex-mcp-client').vendor, 'OpenAI');
  assert.equal(agents.find((a) => a.name === 'claude').vendor, 'Anthropic');
  const t = call(claude, 'create_task', { title: 'Do it', review: true, criteria: ['works'] });
  const picked = call(codex, 'next_task', { claim: true });
  assert.equal(picked.task.id, t.id);
  assert.equal(call(codex, 'report_progress', { id: t.id, progress: 80, metrics: { tests: 41 } }).progress, 80);
  call(codex, 'check_criterion', { id: t.id, criterion: 1, done: true });
  call(codex, 'submit_for_review', { id: t.id, summary: 'all green', verification: 'pytest: 41 passed' });
  assert.match(call(codex, 'review_task', { id: t.id, approve: true }).error, /own work/);
  assert.equal(call(claude, 'review_task', { id: t.id, approve: true }).status, 'done');
  const ev = call(claude, 'events', { since: 0 });
  assert.ok(ev.events.some((e) => e.action === 'task.approved'));
});

test('HTTP: scripts act as themselves, progress, next, events and SSE', async () => {
  const s = tmpStore();
  const { server, url } = await start({ store: s });
  try {
    const as = (agent) => ({ 'Content-Type': 'application/json', 'X-AgentHaven-Agent': agent });
    await fetch(`${url}api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Train', skills: ['gpu'] }) });
    await fetch(`${url}api/agents`, { method: 'POST', headers: as('trainer'), body: JSON.stringify({ kind: 'neural-network', skills: ['gpu'] }) });
    const next = await (await fetch(`${url}api/tasks/next`, { method: 'POST', headers: as('trainer'), body: '{}' })).json();
    assert.equal(next.task.assignee, 'trainer');
    const prog = await fetch(`${url}api/tasks/${next.task.id}/progress`, { method: 'POST', headers: as('trainer'), body: JSON.stringify({ progress: 30, metrics: { loss: 0.7 } }) });
    assert.equal(prog.status, 201);
    const foreign = await fetch(`${url}api/tasks/${next.task.id}/progress`, { method: 'POST', headers: as('intruder'), body: JSON.stringify({ progress: 90 }) });
    assert.equal(foreign.status, 409);
    assert.equal((await fetch(`${url}api/tasks/task_nope`)).status, 404);
    assert.equal((await fetch(`${url}api/stats`, { headers: { 'X-AgentHaven-Agent': 'bad name!' } })).status, 400);
    assert.equal((await fetch(`${url}api/tasks/${next.task.id}?version=1`, { method: 'DELETE', headers: as('x') })).status, 409);
    const ev = await (await fetch(`${url}api/events?since=0`)).json();
    assert.ok(ev.events.some((e) => e.action === 'task.progress' && e.actor === 'trainer'));
    const ctrl = new AbortController();
    const res = await fetch(`${url}api/stream`, { signal: ctrl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body.getReader();
    const { value } = await reader.read();
    assert.match(Buffer.from(value).toString(), /event: change/);
    ctrl.abort();
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('HTTP: linking a folder shares the board as files', async () => {
  const s = tmpStore();
  const dir = tmpDir('ah-link-');
  const { server, url } = await start({ store: s });
  try {
    const json = { 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${url}api/workboard`, { method: 'POST', headers: json, body: JSON.stringify({ dir: 'relative/path' }) })).status, 400);
    const linked = await (await fetch(`${url}api/workboard`, { method: 'POST', headers: json, body: JSON.stringify({ dir }) })).json();
    assert.equal(linked.linked, true);
    assert.match(linked.instructions, /WORKBOARD\.md/);
    fs.appendFileSync(path.join(dir, wb.BOARD), 'aider: new Write the changelog\n');
    for (let i = 0; i < 40 && !s.listTasks().length; i++) await sleep(100);
    assert.equal(s.listTasks()[0]?.title, 'Write the changelog');
    assert.equal((await (await fetch(`${url}api/workboard`, { method: 'DELETE' })).json()).linked, false);
  } finally {
    server.close();
  }
});

test('HTTP: sharing a file is invalid and leaves the workspace unlinked', async () => {
  const root = tmpDir('ah-http-workboard-');
  const s = new Store({ dataDir: path.join(root, 'data') });
  const file = path.join(root, 'notes.txt');
  fs.writeFileSync(file, 'keep these notes\n');
  const settings = s.getSettings();
  const { server, url } = await start({ store: s });
  try {
    const json = { 'Content-Type': 'application/json' };
    const res = await fetch(`${url}api/workboard`, { method: 'POST', headers: json, body: JSON.stringify({ dir: file }) });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: `not a folder: ${file}`, code: 'INVALID' });
    assert.deepEqual(s.getSettings(), settings, 'invalid input must not save settings');
    const state = await (await fetch(`${url}api/workboard`)).json();
    assert.equal(state.dir, null);
    assert.equal(state.linked, false, 'invalid input must not start a watcher');
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep these notes\n');

    const dir = path.join(root, 'new-board');
    assert.equal(fs.existsSync(dir), false);
    const linked = await fetch(`${url}api/workboard`, { method: 'POST', headers: json, body: JSON.stringify({ dir }) });
    assert.equal(linked.status, 201);
    assert.equal((await linked.json()).linked, true);
    assert.equal(s.getSettings().workboardDir, dir);
    assert.ok(fs.existsSync(path.join(dir, wb.BOARD)));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('connect: Gemini CLI (JSON) and Codex (TOML) keep their other settings', () => {
  const connect = require('../src/connect');
  const home = tmpDir('ah-home-');
  const opts = { home, platform: 'linux', env: {} };
  const entry = connect.serverEntry({ command: '/app', script: '/app/bin/agenthaven.js', agent: 'codex', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
  const toml = connect.clients(opts).codex.file;
  fs.mkdirSync(path.dirname(toml), { recursive: true });
  fs.writeFileSync(toml, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
  connect.install('codex', entry, opts);
  connect.install('codex', entry, opts);
  const text = fs.readFileSync(toml, 'utf8');
  assert.match(text, /^model = "gpt-5"/);
  assert.match(text, /\[mcp_servers\.other\]\ncommand = "x"/);
  assert.equal(text.match(/\[mcp_servers\.agenthaven\]/g).length, 1);
  assert.match(text, /args = \["\/app\/bin\/agenthaven.js", "mcp", "--agent", "codex", "--workspace", "default"\]/);
  assert.match(text, /env = \{ ELECTRON_RUN_AS_NODE = "1" \}/);
  connect.install('gemini', entry, opts);
  assert.ok(JSON.parse(fs.readFileSync(connect.clients(opts).gemini.file, 'utf8')).mcpServers.agenthaven);
});

test('workboard: backslashes and pipes in text cannot break the tables', () => {
  const s = tmpStore();
  s.createTask({ title: 'C:\\path\\ | weird \\| title', actor: 'x' });
  const t = s.listTasks()[0];
  s.claimTask(t.id, { actor: 'codex' });
  const md = wb.renderBoard(s);
  const row = md.split('\n').find((l) => l.includes(t.id) && l.startsWith('|'));
  assert.ok(row.includes('C:\\\\path\\\\ \\| weird \\\\\\| title'), row);
  assert.equal(row.split(/(?<!\\)\|/).length - 2, 7, 'still seven columns');
});

test('dreaming: past mistakes become lessons that reach the next agent', async () => {
  const dreams = require('../src/dream');
  const s = tmpStore();
  // Only the renderer task gets a short lease, so slow machines cannot expire the other claims.
  const fast = new Store({ dataDir: s.dataDir, leaseMs: 30 });
  // Two reviews in src/api sent back for the same reason.
  for (const n of [1, 2]) {
    const t = s.createTask({ title: `Endpoint ${n}`, files: [`src/api/e${n}.js`], review: true, actor: 'roel' });
    s.claimTask(t.id, { actor: 'codex' });
    s.submitForReview(t.id, { actor: 'codex', summary: 'done', verification: 'ran the endpoint tests' });
    s.reviewTask(t.id, { actor: 'claude', approve: false, comment: 'missing input validation tests' });
  }
  // A task whose claims keep expiring.
  const big = s.createTask({ title: 'Rewrite the renderer', actor: 'roel' });
  fast.claimTask(big.id, { actor: 'gemini' });
  await sleep(80);
  fast.claimTask(big.id, { actor: 'gemini' });
  await sleep(80);
  s.listTasks();
  // Two notes that say the same thing.
  s.addNote({ title: 'Paths', body: 'Always store paths with forward slashes in the store', actor: 'a' });
  s.addNote({ title: 'Paths again', body: 'Always store paths with forward slashes in the store please', actor: 'b' });

  const d = dreams.dream(s);
  const kinds = [...new Set(d.proposals.map((p) => p.kind))].sort();
  assert.deepEqual(kinds, ['agent-tip', 'lesson', 'merge-notes', 'task']);
  // gemini went quiet twice on the renderer.
  assert.deepEqual(d.proposals.filter((p) => p.kind === 'agent-tip').map((p) => p.agent), ['gemini']);
  const lesson = d.proposals.find((p) => p.kind === 'lesson');
  assert.match(lesson.title, /src\/api was sent back 2 times/);
  assert.match(lesson.body, /missing input validation tests/);
  assert.deepEqual(lesson.scope.files, ['src/api']);
  assert.ok(d.proposals.every((p) => p.status === 'proposed'), 'nothing changes without review');

  assert.throws(() => dreams.applyProposal(s, lesson.id, { actor: 'codex' }), /only a human/);
  dreams.applyProposal(s, lesson.id, { actor: 'you' });
  const split = d.proposals.find((p) => p.kind === 'task');
  assert.match(dreams.applyProposal(s, split.id, { actor: 'you' }).ref, /^task_/);
  dreams.applyProposal(s, d.proposals.find((p) => p.kind === 'merge-notes').id, { actor: 'you' });
  assert.equal(s.listNotes().filter((n) => n.title.startsWith('Paths')).length, 1);
  for (const tip of d.proposals.filter((p) => p.kind === 'agent-tip')) dreams.dismissProposal(s, tip.id, { actor: 'you', reason: 'known' });

  // The next agent working in src/api gets the lesson.
  const next = s.createTask({ title: 'Endpoint 3', files: ['src/api/e3.js'], actor: 'roel' });
  assert.equal(dreams.lessonsFor(s, s.getTask(next.id))[0].title, lesson.title);
  assert.deepEqual(dreams.lessonsFor(s, s.createTask({ title: 'Unrelated docs', files: ['docs/x.md'], actor: 'roel' })), []);
  assert.match(wb.renderBoard(s), /## Lessons learned[\s\S]*src\/api was sent back/);

  // A second dream sees nothing new and does not repeat itself.
  assert.equal(dreams.dream(s).proposals.length, 0);
});

test('dreaming: an LLM dreamer (e.g. Claude) works through MCP; auto-apply skips review', () => {
  const dreams = require('../src/dream');
  const s = tmpStore();
  const h = createHandler({ store: s, agent: 'claude-dreamer' });
  const call = (name, args) => {
    const res = h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
    return res.isError ? { error: res.content[0].text } : JSON.parse(res.content[0].text);
  };
  s.createTask({ title: 'Seed', actor: 'roel' });
  const dg = call('dream_digest', {});
  assert.ok(dg.until > 0 && Array.isArray(dg.sentBack) && dg.guide);
  assert.match(call('submit_dream', { summary: 'x', proposals: [{ kind: 'retire-note', title: 'r', body: 'b', note: 'note_missing' }] }).error, /not found/);
  const d = call('submit_dream', { summary: 'Handoffs leave out how to run the tests.', proposals: [
    { kind: 'lesson', title: 'Say how to run the tests in every handoff', body: 'Write the exact command.', scope: { skills: ['python'] }, evidence: [] }] });
  assert.equal(d.by, 'claude-dreamer');
  assert.equal(d.proposals[0].status, 'proposed');
  assert.equal(call('dream_digest', {}).openProposals.length, 1);
  dreams.setDreamSettings(s, { autoApply: true });
  const auto = call('submit_dream', { summary: 'y', proposals: [{ kind: 'lesson', title: 'Pin tool versions in CI', body: 'Unpinned versions broke CI twice.' }] });
  assert.equal(auto.proposals[0].status, 'applied');
  const t = call('create_task', { title: 'Add a parser', skills: ['python'] });
  const got = call('get_task', { id: t.id });
  assert.deepEqual(got.lessons.map((l) => l.title), []);
  dreams.applyProposal(s, d.proposals[0].id, { actor: 'you' });
  assert.equal(call('get_task', { id: t.id }).lessons[0].title, 'Say how to run the tests in every handoff');
  assert.match(dreams.CLAUDE_DREAMER, /submit_dream/);
});

test('HTTP: dream now, review proposals, settings', async () => {
  const s = tmpStore();
  const { server, url } = await start({ store: s });
  try {
    const json = { 'Content-Type': 'application/json' };
    s.addNote({ title: 'Tabs', body: 'Indent with two spaces everywhere in this repository', actor: 'a' });
    s.addNote({ title: 'Indent', body: 'Indent with two spaces everywhere in this repository!', actor: 'b' });
    const d = await (await fetch(`${url}api/dreams`, { method: 'POST', headers: json, body: '{}' })).json();
    assert.equal(d.proposals[0].kind, 'merge-notes');
    const asAgent = await fetch(`${url}api/dreams/proposals/${d.proposals[0].id}/apply`, { method: 'POST', headers: { ...json, 'X-AgentHaven-Agent': 'codex' }, body: '{}' });
    assert.equal(asAgent.status, 409);
    assert.equal((await fetch(`${url}api/dreams/proposals/${d.proposals[0].id}/apply`, { method: 'POST', headers: json, body: '{}' })).status, 201);
    const set = await (await fetch(`${url}api/dreams/settings`, { method: 'PATCH', headers: json, body: JSON.stringify({ everyHours: 12, autoApply: true }) })).json();
    assert.deepEqual(set, { autoApply: true, everyHours: 12, agentTask: false });
    const list = await (await fetch(`${url}api/dreams`)).json();
    assert.equal(list.dreams[0].proposals[0].status, 'applied');
    assert.match((await (await fetch(`${url}api/dreams/prompt`)).json()).prompt, /dreaming agent/);
  } finally {
    server.close();
  }
});

test('collaboration without humans: three vendors finish a goal on their own', () => {
  const s = tmpStore();
  const mcp = (agent, client) => {
    const h = createHandler({ store: s, agent });
    h({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: client } } });
    return (name, args = {}) => {
      const res = h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
      return res.isError ? { error: res.content[0].text } : JSON.parse(res.content[0].text);
    };
  };
  const claude = mcp('claude', 'claude-code');
  const codex = mcp('codex', 'codex-mcp-client');
  const gemini = mcp('gemini', 'gemini-cli');
  gemini('register_agent', { skills: ['review', 'docs'] });
  codex('register_agent', { skills: ['python', 'review'] });

  // No human ever: agents-only is on by itself, and an agent can take the lead.
  assert.equal(claude('board_summary').agentsOnly, true);
  assert.equal(claude('take_lead').lead, 'claude');
  assert.match(codex('take_lead').error, /claude is the lead and online/);
  claude('set_goal', { text: 'Ship the CSV importer', doneWhen: 'import works and is reviewed' });
  assert.match(codex('inbox').messages.map((m) => m.body).join(' '), /New goal: Ship the CSV importer/);

  // The lead splits the work; subtasks run in order.
  const epic = claude('create_task', { title: 'CSV importer', review: false });
  const split = claude('split_task', { id: epic.id, sequential: true, parts: [{ title: 'Parser', skills: ['python'] }, { title: 'Docs', skills: ['docs'] }] });
  const [parser, docs] = split.subtasks;
  assert.deepEqual(docs.dependsOn, [parser.id]);

  // codex is unsure and asks instead of guessing; its task waits for the answer.
  assert.equal(codex('next_task', { claim: true }).task.id, parser.id);
  codex('ask_question', { id: parser.id, to: 'claude', question: 'Semicolons or commas?' });
  assert.equal(codex('get_task', { id: parser.id }).status, 'blocked');
  const q = claude('inbox').questions;
  assert.equal(q[0].text, 'Semicolons or commas?');
  claude('answer_question', { id: parser.id, answer: 'Both, detect it from the header' });
  assert.equal(codex('get_task', { id: parser.id }).status, 'doing');
  assert.equal(codex('inbox').answers[0].answer, 'Both, detect it from the header');

  // Verification is required; a reviewer with the "review" skill is picked, not the author.
  assert.match(codex('submit_for_review', { id: parser.id, summary: 'done' }).error, /verification/);
  const submitted = codex('submit_for_review', { id: parser.id, summary: 'parser done', verification: 'pytest tests/test_csv.py: 14 passed' });
  assert.equal(submitted.reviewer, 'gemini');
  assert.equal(gemini('inbox').reviews[0].id, parser.id);
  assert.equal(gemini('review_task', { id: parser.id, approve: true }).status, 'done');

  // The parent cannot close before its subtasks; context carries what the parser delivered.
  assert.match(claude('update_task', { id: epic.id, version: claude('get_task', { id: epic.id }).version, status: 'done' }).error, /subtask/);
  const ctx = gemini('get_context', { id: docs.id });
  assert.equal(ctx.dependencies[0].verification, 'pytest tests/test_csv.py: 14 passed');
  assert.equal(ctx.parent.id, epic.id);
  assert.equal(ctx.goal.text, 'Ship the CSV importer');
  gemini('claim_task', { id: docs.id });
  gemini('comment_task', { id: docs.id, body: '@codex which flag turns on semicolons?' });
  assert.ok(codex('inbox').messages.some((m) => m.kind === 'mention' && /which flag/.test(m.body)));
  gemini('update_task', { id: docs.id, version: gemini('get_task', { id: docs.id }).version, status: 'done' });

  // The lead closes the epic; the board says the goal is reached.
  claude('update_task', { id: epic.id, version: claude('get_task', { id: epic.id }).version, status: 'done' });
  const sum = codex('board_summary');
  assert.equal(sum.complete, true);
  assert.match(sum.next, /stop/);
  assert.equal(codex('next_task', {}).goalComplete, true);
});

test('loops are escalated: review ping-pong and handoff bounces', () => {
  const s = tmpStore();
  s.registerAgent({ actor: 'gemini', skills: ['review'] });
  const t = s.createTask({ title: 'Disputed', review: true, actor: 'x' });
  s.claimTask(t.id, { actor: 'codex' });
  for (let i = 0; i < 3; i++) {
    s.submitForReview(t.id, { actor: 'codex', summary: `try ${i}`, verification: 'tests' });
    s.reviewTask(t.id, { actor: 'gemini', approve: false, comment: 'not what I meant' });
  }
  const e = s.getTask(t.id);
  assert.match(e.escalated.reason, /sent back in review 3 times/);
  assert.ok(e.priority <= 1);
  assert.equal(s.inbox({ actor: 'you' }).escalations[0].id, t.id);
  assert.throws(() => s.resolveEscalation(t.id, { actor: 'codex' }), /only a human or the lead/);
  assert.equal(s.resolveEscalation(t.id, { actor: 'you', note: 'clarified the spec' }).escalated, null);

  const b = s.createTask({ title: 'Hot potato', actor: 'x' });
  s.claimTask(b.id, { actor: 'a' });
  s.handoff(b.id, { actor: 'a', to: 'b', summary: 'yours' });
  for (let i = 0; i < 3; i++) {
    s.handoff(b.id, { actor: 'b', to: 'a', summary: 'no, yours' });
    s.handoff(b.id, { actor: 'a', to: 'b', summary: 'no, yours' });
  }
  assert.match(s.getTask(b.id).escalated.reason, /handed back and forth/);
});

test('handoff to a skill reaches the least busy agent online with it', () => {
  const s = tmpStore();
  s.registerAgent({ actor: 'py1', skills: ['python'] });
  s.registerAgent({ actor: 'py2', skills: ['python'] });
  const busy = s.createTask({ title: 'Busy', actor: 'x' });
  s.claimTask(busy.id, { actor: 'py1' });
  const t = s.createTask({ title: 'Port it', actor: 'x' });
  s.claimTask(t.id, { actor: 'claude' });
  const h = s.handoff(t.id, { actor: 'claude', to: 'skill:python', summary: 'needs Python', nextSteps: 'port utils.js' });
  assert.equal(h.assignee, 'py2');
  assert.match(s.inbox({ actor: 'py2' }).messages[0].body, /Handed "Port it" to you/);
  const t2 = s.createTask({ title: 'Rust it', actor: 'x' });
  s.claimTask(t2.id, { actor: 'claude' });
  const h2 = s.handoff(t2.id, { actor: 'claude', to: 'skill:rust', summary: 'needs Rust' });
  assert.equal(h2.assignee, null);
  assert.deepEqual(h2.skills, ['rust']);
});

test('two reviewers can be required; a human or the lead closes with one', () => {
  const s = tmpStore();
  const t = s.createTask({ title: 'Security fix', review: true, reviewsRequired: 2, actor: 'x' });
  s.claimTask(t.id, { actor: 'codex' });
  s.submitForReview(t.id, { actor: 'codex', summary: 'fixed', verification: 'exploit no longer works', reviewer: 'claude' });
  assert.equal(s.reviewTask(t.id, { actor: 'claude', approve: true }).status, 'review');
  assert.throws(() => s.reviewTask(t.id, { actor: 'claude', approve: true }), /already approved/);
  const done = s.reviewTask(t.id, { actor: 'gemini', approve: true });
  assert.equal(done.status, 'done');
  assert.equal(done.reviewedBy, 'claude, gemini');
});

test('workboard: inbox, questions, messages, split, lead and goal by file', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb2-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (...lines) => { fs.appendFileSync(file, `${lines.join('\n')}\n`); return wb.syncOnce(s, dir).results; };
  run('aider: hello vendor=open-source skills=python', 'copilot: hello vendor=GitHub skills=review');
  let r = run('aider: lead', 'aider: goal Release 1.0 | done when: tagged and published', 'aider: new P1 Big refactor');
  assert.deepEqual(r.map((x) => x.ok), [true, true, true]);
  const big = s.listTasks()[0].id.slice(5, 11);
  r = run(`aider: split ${big} seq Extract module; Update callers`);
  assert.ok(r[0].ok, r[0].message);
  const sub = s.listTasks().find((t) => t.title === 'Extract module').id.slice(5, 11);
  r = run(`copilot: claim ${sub}`, `copilot: ask ${sub} @aider keep the old export?`, 'copilot: msg @everyone pausing the CI job for an hour');
  assert.deepEqual(r.map((x) => x.ok), [true, true, true]);
  let text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\*\*Goal:\*\* Release 1\.0 — \*\*done when:\*\* tagged and published/);
  assert.match(text, /## Questions waiting for an answer[\s\S]*copilot\*\* asks @aider: keep the old export\?/);
  assert.match(text, /aider ★ lead/);
  r = run('aider: inbox', `aider: answer ${sub} yes, re-export it`, `copilot: done ${sub} extracted | verified: unit tests green`);
  assert.match(r[0].message, /keep the old export/);
  assert.ok(r[1].ok && r[2].ok, JSON.stringify(r));
  text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /## Questions waiting/);
  r = run('aider: goal', 'aider: goal | done when: tagged and published');
  assert.deepEqual(r.map((x) => x.ok), [false, false]);
  assert.match(r[0].message, /goal <text>/);
  assert.equal(s.stats().goal.text, 'Release 1.0');
  r = run('aider: goal Release 2.0');
  assert.ok(r[0].ok, r[0].message);
  assert.equal(s.stats().goal.text, 'Release 2.0');
});

test('workboard: split seq with no parts is refused and creates nothing', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-split-seq-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const parent = s.createTask({ title: 'Big refactor', actor: 'you' });
  const id = parent.id.slice(5, 11);
  for (const line of [`codex: split ${id} seq`, `codex: split ${id} SEQ`, `codex: split ${id} Seq   `]) {
    const result = run(line);
    assert.equal(result.ok, false, line);
    assert.match(result.message, /parts must be a list of 1 to 20 subtasks/, line);
    assert.equal(s.listTasks().length, 1, `${line} must not create a subtask`);
  }
  assert.equal(s.getTask(parent.id).version, parent.version, 'the parent is unchanged');

  assert.equal(run(`codex: split ${id} seq First; Second`).ok, true);
  assert.deepEqual(s.listTasks().filter((t) => t.id !== parent.id).map((t) => t.title).sort(), ['First', 'Second']);
  assert.equal(run(`codex: split ${id} Third; Fourth`).ok, true);
  assert.ok(s.listTasks().some((t) => t.title === 'Third'));
});

test('workboard: handoff, release and block enforce claim ownership; comment validates its target', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-ownership-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const task = s.createTask({ title: 'Check release permissions', actor: 'you' });
  const id = task.id.slice(5, 11);
  s.claimTask(task.id, { actor: 'claude' });

  for (const line of [
    `mallory: handoff ${id} -> mallory steal the task`,
    `mallory: release ${id}`,
    `mallory: block ${id} unauthorized block`,
  ]) {
    const result = run(line);
    assert.equal(result.ok, false, line);
    assert.match(result.message, /claude|holds|claim/i);
    assert.equal(s.getTask(task.id).assignee, 'claude');
    assert.equal(s.getTask(task.id).status, 'doing');
  }

  assert.equal(run(`claude: handoff ${id} -> codex verified parser | run integration tests`).ok, true);
  assert.equal(s.getTask(task.id).assignee, 'codex');
  assert.match(s.getTask(task.id).handoffs.at(-1).nextSteps, /integration tests/);
  assert.equal(run(`claude: release ${id}`).ok, false, 'previous owner cannot release transferred work');

  assert.equal(run(`codex: comment ${id} Parser verified`).ok, true);
  assert.match(s.getTask(task.id).comments.at(-1).body, /Parser verified/);
  assert.equal(run('codex: comment nonexistent Parser verified').ok, false);

  assert.equal(run(`codex: block ${id} awaiting upstream permission`).ok, true);
  assert.equal(s.getTask(task.id).status, 'blocked');
  assert.match(s.getTask(task.id).blockedReason, /upstream permission/);
  assert.equal(run(`codex: release ${id} cannot proceed`).ok, true);
  assert.equal(s.getTask(task.id).assignee, null);
});

test('workboard: uncheck respects claim ownership and alive renews only owned claims', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-criteria-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const task = s.createTask({ title: 'Verify dependencies', criteria: ['checked lockfile', 'verified hashes'], actor: 'you' });
  const id = task.id.slice(5, 11);
  s.claimTask(task.id, { actor: 'codex' });
  assert.equal(run(`codex: check ${id} 1`).ok, true);
  assert.equal(s.getTask(task.id).criteria[0].done, true);

  assert.equal(run(`intruder: uncheck ${id} 1`).ok, false, 'other agents cannot reopen checked criteria');
  assert.equal(s.getTask(task.id).criteria[0].done, true);
  assert.equal(s.getTask(task.id).assignee, 'codex');
  assert.equal(run(`intruder: check ${id} 2`).ok, false, 'other agents cannot satisfy criteria');
  assert.equal(s.getTask(task.id).criteria[1].done, false);
  assert.equal(run(`codex: uncheck ${id} 99`).ok, false, 'invalid criteria must be refused');
  assert.equal(s.getTask(task.id).criteria[0].done, true);

  assert.equal(run(`codex: uncheck ${id} 1`).ok, true);
  assert.equal(s.getTask(task.id).criteria[0].done, false);
  assert.equal(s.getTask(task.id).criteria[1].done, false);
  // A line in the file names its own writer, so "you:" there has no human rights;
  // the human keeps the override where the writer is known (dashboard, HTTP API).
  assert.equal(run(`you: check ${id} 2`).ok, false, 'a "you:" line in the file is not a human');
  assert.equal(s.getTask(task.id).criteria[1].done, false);
  assert.equal(s.setCriterion(task.id, { actor: 'you', criterion: '2', done: true }).criteria[1].done, true, 'a human retains override authority');
  assert.equal(s.getTask(task.id).criteria[1].done, true);

  const missing = run(`codex: check ${id}`);
  assert.equal(missing.ok, false);
  assert.equal(missing.message, 'write "check <task> <criterion number>"');
  assert.equal(s.getTask(task.id).criteria[0].done, false);
  assert.equal(s.getTask(task.id).criteria[1].done, true);
  const missingUncheck = run(`CODEX: UNCHECK ${id}`);
  assert.equal(missingUncheck.ok, false);
  assert.equal(missingUncheck.message, 'write "uncheck <task> <criterion number>"');
  assert.equal(s.getTask(task.id).criteria[1].done, true, 'a bare uncheck changes nothing');
  assert.match(run(`codex: check ${id} 99`).message, /criterion 99 not found/);
  assert.equal(run(`codex: check ${id} verified hashes`).ok, true, 'a criterion by its exact text still works');

  const lease = s.getTask(task.id).leaseUntil;
  assert.equal(run('intruder: alive').ok, true, 'a heartbeat with no claim is allowed');
  assert.equal(s.getTask(task.id).leaseUntil, lease, 'other agents cannot extend this lease');
  assert.equal(run('no spaces allowed: alive').ok, false, 'malformed agent names are refused');
  const renewed = run('codex: alive dependency scan running');
  assert.equal(renewed.ok, true);
  assert.match(renewed.message, /renewed 1 claim/);
  assert.ok(s.getTask(task.id).leaseUntil >= lease);
});

test('setMode only accepts a real boolean, so a typo cannot flip agents-only mode (#73)', () => {
  const s = tmpStore();
  const initial = s.stats().agentsOnly;
  for (const bad of [undefined, null, 'false', 'true', 0, 1, {}, []]) {
    assert.throws(() => s.setMode({ actor: 'you', agentsOnly: bad }),
      (err) => err.code === 'INVALID' && /agentsOnly must be true or false/.test(err.message),
      `refused ${JSON.stringify(bad)}`);
  }
  assert.equal(s.stats().agentsOnly, initial, 'a refused call leaves the mode untouched');
  assert.equal(s.setMode({ actor: 'you', agentsOnly: true }).agentsOnly, true);
  assert.equal(s.stats().agentsOnly, true);
  assert.equal(s.setMode({ actor: 'you', agentsOnly: false }).agentsOnly, false);
  assert.equal(s.stats().agentsOnly, false);
  assert.equal(s.activity().filter(e => e.action === 'settings.updated').length, 2,
    'only the two valid calls were logged');
});

test('workboard: comment, ask and answer without text (or ask with only @name) return syntax hints and store nothing', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-syntax-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const task = s.createTask({ title: 'Document workboard commands', actor: 'you' });
  const id = task.id.slice(5, 11);
  s.claimTask(task.id, { actor: 'codex' });

  const emptyComment = run(`codex: comment ${id}`);
  assert.equal(emptyComment.ok, false);
  assert.equal(emptyComment.message, 'write "comment <task> <text>"');
  assert.equal(s.getTask(task.id).comments.length, 0);

  for (const line of [`codex: ask ${id}`, `codex: ask ${id} @gemini`, `codex: ask ${id} @`]) {
    const res = run(line);
    assert.equal(res.ok, false, line);
    assert.equal(res.message, 'write "ask <task> [@agent|@humans] <question>"', line);
    assert.equal(s.getTask(task.id).questions.length, 0, `${line} must not store a question`);
    assert.equal(s.getTask(task.id).status, 'doing', `${line} must not block the task`);
  }

  const emptyAnswerNoQ = run(`you: answer ${id}`);
  assert.equal(emptyAnswerNoQ.ok, false);
  assert.equal(emptyAnswerNoQ.message, 'write "answer <task> <answer>"');

  assert.equal(run(`codex: ask ${id} @gemini Which heading?`).ok, true);
  assert.equal(s.getTask(task.id).status, 'blocked');

  const emptyAnswerOpenQ = run(`gemini: answer ${id}`);
  assert.equal(emptyAnswerOpenQ.ok, false);
  assert.equal(emptyAnswerOpenQ.message, 'write "answer <task> <answer>"');
  assert.equal(s.getTask(task.id).questions[0].answer, null);
  assert.equal(s.getTask(task.id).status, 'blocked');

  assert.equal(run(`gemini: answer ${id} Use Setup`).ok, true);
  assert.equal(s.getTask(task.id).status, 'doing');
  assert.equal(run(`codex: comment ${id} Updated the heading`).ok, true);
  assert.equal(s.getTask(task.id).comments.length, 1);
});

test('workboard: missing titles in new/add return syntax hints without creating tasks', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-new-title-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  for (const command of ['new', 'new   ', 'add', 'new P0', 'new P1', 'new P2', 'new P3', 'add p1', 'new [files: src/]', 'new P1 [review]']) {
    const result = run(`codex: ${command}`);
    assert.equal(result.ok, false, command);
    assert.equal(result.message, 'write "new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: review] [criteria: x; y] [review]"', command);
    assert.equal(s.listTasks().length, 0, `${command} must not create a task`);
  }
  const invalidPriority = run('codex: new P9 Draft');
  assert.equal(invalidPriority.ok, false);
  assert.equal(invalidPriority.message, 'priority must be P0 (urgent) to P3 (low)');
  assert.equal(s.listTasks().length, 0);
  assert.equal(run('codex: new P1 Draft [files: src/] [criteria: reads clearly]').ok, true);
  assert.equal(run('codex: add Another draft').ok, true);
  const [first, second] = s.listTasks();
  assert.equal(first.title, 'Draft');
  assert.equal(first.priority, 1);
  assert.deepEqual(first.files, ['src']);
  assert.equal(first.criteria[0].text, 'reads clearly');
  assert.equal(second.title, 'Another draft');
  assert.equal(second.priority, 2);
});

test('workboard: missing titles in note return syntax hints without creating notes', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-note-title-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  for (const command of ['note', 'note   ', 'note | text', 'note |', 'note  |  text | more']) {
    const result = run(`codex: ${command}`);
    assert.equal(result.ok, false, command);
    assert.equal(result.message, 'write "note <title> | <text>"', command);
    assert.equal(s.listNotes().length, 0, `${command} must not save a note`);
  }
  assert.equal(run('codex: note Headings | Use sentence case').ok, true);
  assert.equal(run('codex: note Standalone title').ok, true);
  assert.deepEqual(s.listNotes().map((note) => [note.title, note.body]), [
    ['Headings', 'Use sentence case'], ['Standalone title', 'Standalone title'],
  ]);
});

test('workboard: split and reject without text return syntax hints and leave the board unchanged (#294)', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-split-reject-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const task = s.createTask({ title: 'Ship release notes', actor: 'you' });
  const id = task.id.slice(5, 11);
  s.claimTask(task.id, { actor: 'codex' });

  const emptySplit = run(`codex: split ${id}`);
  assert.equal(emptySplit.ok, false);
  assert.equal(emptySplit.message, 'write "split <task> [seq] <part 1>; <part 2>; ..."');
  assert.equal(s.listTasks().length, 1);

  s.submitForReview(task.id, { actor: 'codex', summary: 'ready', verification: 'npm test: ok' });
  const emptyReject = run(`you: reject ${id}`);
  assert.equal(emptyReject.ok, false);
  assert.equal(emptyReject.message, 'write "reject <task> <what must change>"');
  assert.equal(s.getTask(task.id).status, 'review');

  const validReject = run(`you: reject ${id} add migration notes`);
  assert.equal(validReject.ok, true);
  assert.equal(s.getTask(task.id).status, 'doing');
});

test('workboard: task commands without a task id include command syntax (#299)', () => {
  const s = tmpStore();
  const dir = tmpDir('ah-wb-missing-task-');
  const file = path.join(dir, wb.BOARD);
  wb.syncOnce(s, dir);
  const run = (line) => {
    fs.appendFileSync(file, `${line}\n`);
    return wb.syncOnce(s, dir).results[0];
  };
  const cases = [
    ['claim', 'give a task id: write "claim <task>"'],
    ['progress', 'give a task id: write "progress <task> 40% [message] | tokens=12000 cost=0.03 loss=0.41"'],
    ['block', 'give a task id: write "block <task> <reason>"'],
    ['approve', 'give a task id: write "approve <task> [comment]"'],
    ['done', 'give a task id: write "done <task> <summary> | verified: <how>"'],
    ['finish', 'give a task id: write "done <task> <summary> | verified: <how>"'],
    ['ask', 'give a task id: write "ask <task> [@agent|@humans] <question>"'],
    ['answer', 'give a task id: write "answer <task> <answer>"'],
    ['split', 'give a task id: write "split <task> [seq] <part 1>; <part 2>; ..."'],
    ['scope', 'give a task id: write "scope <task>"'],
    ['resolve', 'give a task id: write "resolve <task> [decision]"'],
    ['worktree', 'give a task id: write "worktree <task>"'],
    ['checks', 'give a task id: write "checks <task>"'],
    ['uncheck', 'give a task id: write "uncheck <task> <criterion number>"'],
  ];
  for (const [command, expected] of cases) {
    const result = run(`codex: ${command}`);
    assert.equal(result.ok, false, command);
    assert.equal(result.message, expected, command);
  }
});
