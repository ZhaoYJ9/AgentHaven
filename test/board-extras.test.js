'use strict';
// Idempotency keys, stale-work recovery, the archive, typed links and the
// project-wide Definition of Done: in the store, over MCP, HTTP and the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Store } = require('../src/store');
const idempotency = require('../src/idempotency');
const stale = require('../src/stale');
const archive = require('../src/archive');
const links = require('../src/links');
const policy = require('../src/policy');
const dreams = require('../src/dream');
const { start } = require('../src/server');
const { createHandler, PROFILES, TOOLS } = require('../src/mcp');
const { WRITES } = require('../src/tools-extra');

const CLI = path.join(__dirname, '..', 'bin', 'agenthaven.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ah-x-'));
const DAY = 86400000;
function clocked() {
  const clock = { t: Date.now() };
  const s = new Store({ dataDir: tmp(), now: () => clock.t });
  return { s, clock, days: (n) => { clock.t += n * DAY; } };
}
const mcp = (s, agent = 'claude') => {
  const h = createHandler({ store: s, agent, tools: 'all' });
  h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: agent } } });
  return (name, args = {}) => {
    const r = h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };
};
const actions = (s) => s.activity({ limit: 500 }).map((e) => e.action);

// ---- idempotency -------------------------------------------------------------------

test('requestId: a repeated write returns the first answer and writes nothing again', () => {
  const { s } = clocked();
  const call = mcp(s);
  const first = call('create_task', { title: 'Once', requestId: 'req-1' });
  const again = call('create_task', { title: 'Once', requestId: 'req-1' });
  assert.deepEqual(again, first);
  assert.equal(s.listTasks().length, 1);

  call('claim_task', { id: first.id, requestId: 'claim-1' });
  const c1 = call('comment_task', { id: first.id, body: 'hello', requestId: 'c:1' });
  assert.deepEqual(call('comment_task', { id: first.id, body: 'hello', requestId: 'c:1' }), c1);
  assert.equal(s.getTask(first.id).comments.length, 1);
  // Usage is added to the total: a retry must not count it twice.
  call('report_progress', { id: first.id, usage: { tokens: 100, costUsd: 0.5 }, requestId: 'p1' });
  call('report_progress', { id: first.id, usage: { tokens: 100, costUsd: 0.5 }, requestId: 'p1' });
  assert.deepEqual(s.getTask(first.id).usage, { tokens: 100, costUsd: 0.5 });
  const m = call('send_message', { to: 'codex', body: 'ping', requestId: 'm1' });
  assert.equal(call('send_message', { body: 'ping', to: 'codex', requestId: 'm1' }).id, m.id, 'argument order does not matter');
  assert.equal(s.read().messages.filter((x) => x.body === 'ping').length, 1);
  const n = call('add_note', { title: 'N', body: 'B', requestId: 'n1' });
  assert.equal(call('add_note', { title: 'N', body: 'B', requestId: 'n1' }).id, n.id);
  assert.equal(s.listNotes().length, 1);

  // Without a requestId every call is a new write.
  call('add_note', { title: 'N', body: 'B' });
  assert.equal(s.listNotes().length, 2);
});

test('requestId: belongs to one agent and one call; a refused write can be retried with the same key', () => {
  const { s } = clocked();
  const claude = mcp(s, 'claude');
  const codex = mcp(s, 'codex');
  const t = claude('create_task', { title: 'A', requestId: 'k' });
  assert.notEqual(codex('create_task', { title: 'A', requestId: 'k' }).id, t.id, 'another agent may use the same key');
  assert.match(claude('create_task', { title: 'B', requestId: 'k' }).error, /CONFLICT: requestId k was already used for another create_task call/);
  assert.match(claude('add_note', { title: 'A', body: 'x', requestId: 'k' }).error, /already used for another create_task call/);
  assert.match(claude('create_task', { title: 'C', requestId: 'has space' }).error, /INVALID: requestId must be 1 to 100 characters/);
  assert.match(claude('create_task', { title: 'C', requestId: 7 }).error, /INVALID: requestId must be/);

  // A failure is not remembered: fix the cause and send the same request again.
  codex('claim_task', { id: t.id });
  assert.match(claude('claim_task', { id: t.id, requestId: 'claim' }).error, /already claimed by codex/);
  s.handoff(t.id, { actor: 'codex', summary: 'yours' });
  assert.equal(claude('claim_task', { id: t.id, requestId: 'claim' }).assignee, 'claude');
});

test('requestId: the last 500 are kept, and a large answer is kept as a pointer', () => {
  const { s } = clocked();
  for (let i = 0; i < idempotency.KEEP + 5; i += 1) idempotency.once(s, { actor: 'a', tool: 't', requestId: `r${i}`, args: {} }, () => ({ i }));
  const kept = s.read().requests;
  assert.equal(kept.length, idempotency.KEEP);
  assert.equal(kept[0].key, 'r5');
  let runs = 0;
  assert.deepEqual(idempotency.once(s, { actor: 'a', tool: 't', requestId: 'r504', args: {} }, () => { runs += 1; }), { i: 504 });
  idempotency.once(s, { actor: 'a', tool: 't', requestId: 'r0', args: {} }, () => { runs += 1; return 1; });
  assert.equal(runs, 1, 'a key that fell out of the last 500 is a new request');

  const big = { id: 'task_big', text: 'x'.repeat(idempotency.MAX_RESULT * 2) };
  assert.equal(idempotency.once(s, { actor: 'a', tool: 'get', requestId: 'big', args: {} }, () => big), big);
  const replay = idempotency.once(s, { actor: 'a', tool: 'get', requestId: 'big', args: {} }, () => { throw new Error('ran twice'); });
  assert.deepEqual([replay.replayed, replay.id], [true, 'task_big']);
  assert.ok(JSON.stringify(s.read().requests).length < 200000, 'the workspace file stays small');
});

test('requestId: every write tool declares it in its schema, read tools do not', () => {
  for (const name of WRITES) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool, name);
    assert.equal(tool.inputSchema.properties.requestId.type, 'string', name);
  }
  assert.equal(TOOLS.find((t) => t.name === 'list_tasks').inputSchema.properties.requestId, undefined);
  assert.equal(TOOLS.find((t) => t.name === 'get_task').inputSchema.properties.requestId, undefined);
});

// ---- stale work --------------------------------------------------------------------

test('stale: a blocked task whose holder is gone is released, logged and escalated; its files are free again', () => {
  const { s, days } = clocked();
  s.takeLead({ actor: 'you', agent: 'lead-bot' });
  const t = s.createTask({ title: 'Migrate schema', files: ['db/schema.sql'], actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  s.askQuestion(t.id, { actor: 'claude', to: 'humans', question: 'Which column type for ids?' });
  assert.equal(s.getTask(t.id).status, 'blocked');
  const other = s.createTask({ title: 'Add index', files: ['db/schema.sql'], actor: 'codex' });
  assert.throws(() => s.claimTask(other.id, { actor: 'codex' }), /being worked on by claude/);

  days(2);
  assert.throws(() => s.claimTask(other.id, { actor: 'codex' }), /being worked on by claude/, 'not yet: 72 hours by default');
  assert.equal(stale.staleTasks(s).atRisk[0].id, t.id);
  assert.equal(stale.staleTasks(s).atRisk[0].staleInHours, 24);

  days(28); // 30 simulated days later
  assert.equal(s.claimTask(other.id, { actor: 'codex' }).assignee, 'codex', 'the overlapping claim goes through');
  const after = s.getTask(t.id);
  assert.deepEqual([after.status, after.assignee], ['blocked', null], 'it stays blocked, with nobody holding it');
  assert.match(after.blockedReason, /Waiting for an answer/);
  assert.equal(after.stale.holder, 'claude');
  assert.deepEqual(after.stale.files, ['db/schema.sql']);
  assert.match(after.handoffs[after.handoffs.length - 1].summary, /Released from claude: blocked for 720 h/);
  assert.ok(after.comments.some((c) => c.kind === 'stale'));
  assert.ok(after.escalated, 'escalated');
  const log = s.activity({ limit: 50 });
  assert.deepEqual(log.find((e) => e.action === 'task.files_released').detail, { files: ['db/schema.sql'], from: 'claude', reason: 'stale' });
  assert.equal(log.find((e) => e.action === 'task.stale').detail.holder, 'claude');

  // The lead gets it in the inbox with enough to decide.
  const inbox = s.inbox({ actor: 'lead-bot', markRead: false });
  const msg = inbox.messages.find((m) => m.kind === 'escalation' && m.task === t.id);
  assert.match(msg.body, /Files freed: db\/schema\.sql\. Open question: Which column type for ids\?/);
  assert.ok(inbox.escalations.some((e) => e.id === t.id));
  const report = stale.staleTasks(s);
  assert.equal(report.stale.length, 1);
  assert.deepEqual(report.stale[0].context.openQuestions.map((q) => q.text), ['Which column type for ids?']);
  assert.equal(report.stale[0].context.holder, 'claude');
  assert.deepEqual(report.stale[0].filesFreed, ['db/schema.sql']);

  // next_task does not hand out a blocked task; answering it puts it back on the board, no longer stale.
  s.answerQuestion(t.id, { actor: 'you', answer: 'bigint' });
  s.heartbeat({ actor: 'codex' });
  const back = s.getTask(t.id);
  assert.deepEqual([back.status, back.stale], ['todo', undefined]);
  assert.equal(stale.staleTasks(s).stale.length, 0);
});

test('stale: a review task keeps its author, but its files are set aside until it is decided', () => {
  const { s, days } = clocked();
  const t = s.createTask({ title: 'New parser', files: ['src/parser.js'], review: true, actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  s.submitForReview(t.id, { actor: 'claude', summary: 'done', verification: 'npm test: 12 passed' });
  const other = s.createTask({ title: 'Parser docs', files: ['src/parser.js'], actor: 'codex' });
  assert.throws(() => s.claimTask(other.id, { actor: 'codex' }), /being worked on by claude/);

  days(30);
  s.claimTask(other.id, { actor: 'codex' });
  const r = s.getTask(t.id);
  assert.deepEqual([r.status, r.assignee, r.files, r.releasedFiles], ['review', 'claude', [], ['src/parser.js']]);
  assert.match(stale.staleTasks(s).stale[0].context.verification, /12 passed/);
  assert.ok(actions(s).includes('task.files_released'));

  // Approved: done, with its files back on the record.
  s.reviewTask(t.id, { actor: 'you', approve: true });
  s.heartbeat({ actor: 'codex' });
  const done = s.getTask(t.id);
  assert.deepEqual([done.status, done.files, done.releasedFiles, done.stale], ['done', ['src/parser.js'], undefined, undefined]);
});

test('stale: a holder who is still around is left alone, and staleHours 0 turns it off', () => {
  const { s, days } = clocked();
  const t = s.createTask({ title: 'Waiting', files: ['a.js'], actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  s.updateTask(t.id, { actor: 'claude', version: s.getTask(t.id).version, status: 'blocked', blockedReason: 'waiting for the vendor' });
  days(10);
  // The real clock of `lastSeen` is ahead of nothing here, so move it: the holder checked in an hour ago.
  const raw = s.read();
  raw.agents.claude.lastSeen = new Date(s.now() - 3600000).toISOString();
  s.write(raw);
  s.heartbeat({ actor: 'codex' });
  assert.equal(s.getTask(t.id).assignee, 'claude', 'seen recently: not stale');

  assert.throws(() => policy.setPolicy(s, { staleHours: 0 }, 'claude'), /only a human changes the board policy/);
  policy.setPolicy(s, { staleHours: 0 }, 'you');
  days(300);
  s.heartbeat({ actor: 'codex' });
  assert.equal(s.getTask(t.id).assignee, 'claude');
  assert.match(stale.staleTasks(s).hint, /off/);

  policy.setPolicy(s, { staleHours: 24 }, 'you');
  assert.equal(s.getTask(t.id).assignee, null, 'a read is enough to trigger the reaper');
  assert.ok(PROFILES.lead.includes('stale_tasks') && !PROFILES.core.includes('stale_tasks'));
  assert.equal(mcp(s, 'lead')('stale_tasks', { limit: 5 }).stale.length, 1);
});

// ---- archive -----------------------------------------------------------------------

function finished(s, title, files, actor = 'claude') {
  const t = s.createTask({ title, files, actor });
  s.claimTask(t.id, { actor });
  s.reportProgress(t.id, { actor, usage: { tokens: 1000, costUsd: 0.25 } });
  return s.updateTask(t.id, { actor, version: s.getTask(t.id).version, status: 'done' });
}

test('archive: a done task leaves the board in full, can be found and comes back on restore', () => {
  const { s } = clocked();
  const a = finished(s, 'Fix login', ['src/auth/login.js']);
  const open = s.createTask({ title: 'Still open', actor: 'claude' });
  assert.throws(() => archive.archiveTask(s, open.id, { actor: 'claude' }), /task is todo; only done tasks are archived/);
  assert.throws(() => archive.archiveTask(s, a.id, { actor: 'codex' }), /only the agent who did or created this task, the lead or a human/);
  s.comment(a.id, { actor: 'codex', body: 'nice' });

  assert.deepEqual(archive.archiveTask(s, a.id, { actor: 'claude' }), { archived: a.id, title: 'Fix login', inArchive: 1 });
  assert.deepEqual(s.listTasks().map((t) => t.id), [open.id]);
  assert.throws(() => s.getTask(a.id), /not found/);
  assert.ok(fs.existsSync(path.join(s.dataDir, 'default.archive.json')));
  assert.deepEqual(Store.listWorkspaces(s.dataDir), ['default'], 'the archive file is not a workspace');

  const page = archive.listArchive(s, {});
  assert.equal(page.total, 1);
  assert.deepEqual(page.items[0].files, ['src/auth/login.js']);
  assert.equal(archive.listArchive(s, { query: 'LOGIN' }).total, 1);
  assert.equal(archive.listArchive(s, { query: 'nothing like it' }).total, 0);
  const full = archive.listArchive(s, { id: a.id });
  assert.equal(full.comments[0].body, 'nice', 'nothing is lost');
  assert.equal(full.archivedBy, 'claude');

  assert.throws(() => archive.restoreTask(s, 'task_nope', { actor: 'you' }), /not in the archive/);
  assert.equal(archive.restoreTask(s, a.id, { actor: 'you' }).status, 'done');
  assert.equal(s.getTask(a.id).comments.length, 1);
  assert.equal(archive.listArchive(s, {}).total, 0);
  assert.ok(actions(s).includes('task.archived') && actions(s).includes('task.restored'));
});

test('archive: a task whose context is still needed stays', () => {
  const { s } = clocked();
  const dep = finished(s, 'Design the API', ['docs/api.md']);
  const next = s.createTask({ title: 'Build the API', dependsOn: [dep.id], actor: 'claude' });
  assert.throws(() => archive.archiveTask(s, dep.id, { actor: 'claude' }), /"Build the API" \(task_\w+\) depends on it and is not done/);
  const parent = s.createTask({ title: 'Epic', actor: 'claude' });
  const { subtasks } = s.splitTask(parent.id, { actor: 'claude', parts: ['Part one', 'Part two'] });
  s.claimTask(subtasks[0].id, { actor: 'claude' });
  s.updateTask(subtasks[0].id, { actor: 'claude', version: s.getTask(subtasks[0].id).version, status: 'done' });
  assert.throws(() => archive.archiveTask(s, subtasks[0].id, { actor: 'claude' }), /its parent "Epic" \(task_\w+\) is not done/);
  assert.equal(next.status, 'todo');
});

test('archive: done tasks are archived by themselves after settings.archiveDays, with a rule-based summary', () => {
  const { s, days } = clocked();
  finished(s, 'Fix login', ['src/auth/login.js']);
  finished(s, 'Fix logout', ['src/auth/logout.js'], 'codex');
  finished(s, 'Write the guide', ['docs/guide.md']);
  const keep = s.createTask({ title: 'Open work', actor: 'claude' });
  days(40);
  s.heartbeat({ actor: 'codex' });
  assert.equal(s.listTasks().length, 4, 'off until a human sets archiveDays');

  policy.setPolicy(s, { archiveDays: 30 }, 'you');
  assert.deepEqual(s.listTasks().map((t) => t.id), [keep.id], 'the live board is small again');
  const page = archive.listArchive(s, { limit: 2 });
  assert.deepEqual([page.total, page.items.length, page.next, page.archiveDays], [3, 2, 2, 30]);
  assert.deepEqual(page.summary.usage, { tokens: 3000, costUsd: 0.75 });
  assert.deepEqual([page.summary.areas[0].area, page.summary.areas[0].count, page.summary.areas[0].examples.slice().sort()], ['src/auth', 2, ['Fix login', 'Fix logout']]);
  assert.deepEqual(page.summary.agents, [{ agent: 'claude', count: 2 }, { agent: 'codex', count: 1 }]);
  const full = archive.listArchive(s, { limit: 100 }).items.map((t) => archive.listArchive(s, { id: t.id }));
  assert.deepEqual(archive.summarize(full), archive.summarize(full.slice().reverse()), 'the same tasks give the same summary');
  const event = s.activity({ limit: 20 }).find((e) => e.action === 'tasks.archived');
  assert.equal(event.detail.count, 3);

  // The summary is one shared note that agents and the dreamer can read.
  const note = s.listNotes({ query: 'archived work' })[0];
  assert.equal(note.id, archive.NOTE_ID);
  assert.match(note.body, /^3 finished task\(s\) are archived/);
  assert.match(note.body, /- src\/auth: 2 \(/);
  assert.deepEqual(dreams.digest(s).archived.count, 3);

  // A restored task is not swept straight back.
  const id = page.items[0].id;
  archive.restoreTask(s, id, { actor: 'you' });
  s.heartbeat({ actor: 'codex' });
  assert.ok(s.listTasks().some((t) => t.id === id));
  days(31);
  s.heartbeat({ actor: 'codex' });
  assert.ok(!s.listTasks().some((t) => t.id === id));
  assert.equal(s.listNotes({ query: 'archived work' }).length, 1, 'still one note');
});

test('archive: a broken archive file stops no write and loses no task', () => {
  const { s, days } = clocked();
  const a = finished(s, 'Old work', ['a.js']);
  fs.writeFileSync(archive.fileOf(s), '{ broken');
  policy.setPolicy(s, { archiveDays: 1 }, 'you');
  days(5);
  s.createTask({ title: 'New work', actor: 'claude' });
  assert.equal(s.getTask(a.id).status, 'done', 'stays on the board');
  assert.throws(() => archive.listArchive(s, {}));
  assert.equal(fs.readFileSync(archive.fileOf(s), 'utf8'), '{ broken', 'never overwritten');
});

// ---- links -------------------------------------------------------------------------

test('links: typed, shown in both directions in get_task and get_context, and never a dependency', () => {
  const { s } = clocked();
  const call = mcp(s);
  const a = call('create_task', { title: 'Refactor store', files: ['src/store.js'] });
  const b = call('create_task', { title: 'Lock is not re-entrant', discoveredFrom: a.id });
  assert.match(call('create_task', { title: 'X', discoveredFrom: 'task_nope' }).error, /NOT_FOUND: task task_nope not found/);
  assert.equal(s.listTasks().length, 2, 'nothing was created for the refused call');

  assert.deepEqual(call('get_task', { id: b.id }).links, [{ type: 'discovered-from', task: a.id, title: 'Refactor store', status: 'todo', assignee: null, by: 'claude' }]);
  assert.deepEqual(call('get_task', { id: a.id }).links.map((l) => [l.type, l.task]), [['led-to', b.id]]);
  assert.deepEqual(call('get_context', { id: a.id }).links.map((l) => l.type), ['led-to']);

  const c = call('create_task', { title: 'Lock deadlocks when nested' });
  const linked = call('link_tasks', { id: c.id, to: b.id, type: 'duplicates' });
  assert.deepEqual(linked.links.map((l) => l.type), ['duplicates']);
  assert.equal(call('link_tasks', { id: c.id, to: b.id, type: 'duplicates' }).links.length, 1, 'adding it twice changes nothing');
  assert.equal(call('link_tasks', { id: c.id, to: a.id }).links[1].type, 'relates-to');
  assert.match(call('link_tasks', { id: c.id, to: c.id }).error, /cannot link to itself/);
  assert.match(call('link_tasks', { id: c.id, to: a.id, type: 'blocks' }).error, /type must be one of discovered-from, duplicates, supersedes, relates-to/);
  assert.match(call('link_tasks', { id: c.id, to: 'task_nope' }).error, /NOT_FOUND/);
  assert.equal(call('claim_task', { id: c.id }).assignee, 'claude', 'a link does not make a task wait');

  assert.match(mcp(s, 'codex')('link_tasks', { id: c.id, to: a.id, remove: true }).error, /claude made this link/);
  assert.equal(call('link_tasks', { id: c.id, to: a.id, remove: true }).links.length, 1);
  assert.ok(actions(s).includes('task.linked') && actions(s).includes('task.unlinked'));
  assert.equal(TOOLS.find((t) => t.name === 'create_task').inputSchema.properties.discoveredFrom.type, 'string');
  assert.ok(PROFILES.plan.includes('link_tasks'));
});

test('links: the dreamer uses them as evidence', () => {
  const { s } = clocked();
  const root = s.createTask({ title: 'Port the importer', files: ['src/import/csv.js'], actor: 'claude' });
  const found = ['Dates are parsed in local time', 'Empty rows crash the importer'].map((title) => s.createTask({ title, discoveredFrom: root.id, actor: 'claude' }));
  const d1 = s.createTask({ title: 'Fix date parsing', actor: 'codex' });
  const d2 = s.createTask({ title: 'Importer crashes on blank lines', actor: 'codex' });
  links.linkTasks(s, d1.id, { actor: 'codex', to: found[0].id, type: 'duplicates' });
  links.linkTasks(s, d2.id, { actor: 'codex', to: found[1].id, type: 'duplicates' });

  const digest = dreams.digest(s);
  assert.equal(digest.links.length, 4);
  const proposals = dreams.heuristicProposals(digest);
  const scope = proposals.find((p) => /uncovered 2 more tasks/.test(p.title));
  assert.deepEqual(scope.scope.files, ['src/import']);
  assert.deepEqual(scope.evidence, [root.id, found[0].id, found[1].id]);
  const dup = proposals.find((p) => p.title === 'Look for an existing task before creating one');
  assert.equal(dup.evidence.length, 4);
});

// ---- Definition of Done ------------------------------------------------------------

test('Definition of Done: merged into every new task, and agents cannot strip it', () => {
  const { s } = clocked();
  s.takeLead({ actor: 'you', agent: 'lead-bot' });
  assert.throws(() => policy.setPolicy(s, { dod: ['x'] }, 'claude'), /only a human/);
  assert.throws(() => policy.setPolicy(s, { dod: ['x'] }, 'lead-bot'), /only a human/, 'not the lead either');
  assert.throws(() => policy.setPolicy(s, { dod: 'tests' }, 'you'), /dod must be a list/);
  assert.throws(() => policy.setPolicy(s, {}, 'you'), /nothing to change/);
  assert.deepEqual(policy.setPolicy(s, { dod: ['Tests pass', 'Docs updated', 'Tests pass'] }, 'you').dod, ['Tests pass', 'Docs updated']);

  const call = mcp(s);
  const t = call('create_task', { title: 'Add export', criteria: ['CSV has a header', 'Tests pass'] });
  assert.deepEqual(t.criteria.map((c) => [c.text, Boolean(c.dod)]), [['Tests pass', true], ['Docs updated', true], ['CSV has a header', false]]);
  assert.deepEqual(call('create_task', { title: 'No criteria of its own' }).criteria.map((c) => c.text), ['Tests pass', 'Docs updated']);
  const { subtasks } = call('split_task', { id: t.id, parts: [{ title: 'Part', criteria: ['Own'] }, { title: 'Other' }] });
  assert.deepEqual(subtasks.map((x) => x.criteria.map((c) => c.text)), [['Tests pass', 'Docs updated', 'Own'], ['Tests pass', 'Docs updated']]);
  assert.ok(subtasks[0].criteria[0].dod);

  // An agent rewrites the criteria: the Definition of Done ones come back, with their state.
  const mine = call('create_task', { title: 'Sneaky' });
  call('claim_task', { id: mine.id });
  call('check_criterion', { id: mine.id, criterion: 'Tests pass', done: true });
  const cut = call('update_task', { id: mine.id, version: s.getTask(mine.id).version, criteria: ['Only this'] });
  assert.deepEqual(cut.criteria.map((c) => [c.text, c.done, Boolean(c.dod)]), [['Tests pass', true, true], ['Docs updated', false, true], ['Only this', false, false]]);
  assert.match(call('update_task', { id: mine.id, version: cut.version, status: 'done' }).error, /acceptance criteria still open: Docs updated; Only this/);
  const lead = mcp(s, 'lead-bot')('update_task', { id: mine.id, version: cut.version, criteria: [] });
  assert.equal(lead.criteria.length, 2, 'the lead cannot strip it either');

  // A person can take one off a single task, and change the list for tasks made from now on.
  const human = s.updateTask(mine.id, { actor: 'you', version: lead.version, criteria: ['Tests pass'] });
  assert.deepEqual(human.criteria.map((c) => c.text), ['Tests pass']);
  policy.setPolicy(s, { dod: [] }, 'you');
  assert.deepEqual(call('create_task', { title: 'After' }).criteria, []);
});

// ---- HTTP and CLI ------------------------------------------------------------------

test('HTTP: the new routes, human-only policy and webhooks, and the Idempotency-Key header', async () => {
  const s = new Store({ dataDir: tmp() });
  const { server, url } = await start({ store: s, dream: false, webhooks: false });
  const api = async (method, route, body, headers = {}) => {
    const res = await fetch(`${url}api/${route}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const claude = { 'X-AgentHaven-Agent': 'claude' };
  try {
    const key = { ...claude, 'Idempotency-Key': 'http-1' };
    const made = await api('POST', 'tasks', { title: 'Once over HTTP' }, key);
    const again = await api('POST', 'tasks', { title: 'Once over HTTP' }, key);
    assert.deepEqual([made.status, again.status, again.body.id], [201, 201, made.body.id]);
    assert.equal((await api('GET', 'tasks')).body.length, 1);
    assert.equal((await api('POST', 'tasks', { title: 'Different' }, key)).status, 409);
    assert.equal((await api('POST', 'tasks', { title: 'x' }, { ...claude, 'Idempotency-Key': 'not ok!' })).status, 400);

    const res = await api('POST', 'reservations', { globs: ['src/**'], ttlMinutes: 5 }, claude);
    assert.deepEqual([res.status, res.body.agent], [201, 'claude']);
    assert.equal((await api('POST', 'reservations', { paths: ['src/a.js'] }, { 'X-AgentHaven-Agent': 'codex' })).status, 409);
    assert.equal((await api('GET', 'reservations')).body.length, 1);
    assert.deepEqual((await api('POST', 'reservations/release', { all: true }, claude)).body.released, [res.body.id]);

    assert.equal((await api('PATCH', 'policy', { dod: ['Tests pass'] }, claude)).status, 409);
    assert.equal((await api('PATCH', 'policy', { dod: ['Tests pass'] }, { 'X-AgentHaven-Agent': 'you' })).status, 409, 'an agent that calls itself "you" is still an agent');
    assert.deepEqual((await api('PATCH', 'policy', { dod: ['Tests pass'], archiveDays: 14 })).body, { dod: ['Tests pass'], staleHours: 72, archiveDays: 14 });
    assert.deepEqual((await api('GET', 'policy', null, claude)).body.dod, ['Tests pass']);
    assert.equal((await api('PATCH', 'policy', { staleHours: -1 })).status, 400);

    const other = await api('POST', 'tasks', { title: 'Found on the way', discoveredFrom: made.body.id }, claude);
    assert.deepEqual(other.body.criteria.map((c) => c.text), ['Tests pass']);
    assert.equal((await api('GET', `tasks/${other.body.id}`)).body.links[0].type, 'discovered-from');
    assert.equal((await api('POST', `tasks/${other.body.id}/links`, { to: made.body.id, type: 'supersedes' }, claude)).body.links.length, 2);
    assert.equal((await api('POST', `tasks/${other.body.id}/links`, { to: made.body.id, type: 'nope' }, claude)).status, 400);

    assert.equal((await api('POST', `tasks/${made.body.id}/archive`, null, claude)).status, 409, 'not done yet');
    await api('PATCH', `tasks/${made.body.id}`, { version: 1, status: 'done' });
    assert.equal((await api('POST', `tasks/${made.body.id}/archive`, null, claude)).body.archived, made.body.id);
    assert.equal((await api('GET', 'archive?q=once')).body.total, 1);
    assert.equal((await api('GET', `archive?id=${made.body.id}`)).body.title, 'Once over HTTP');
    assert.equal((await api('POST', `archive/${made.body.id}/restore`, null, claude)).body.restored, made.body.id);
    assert.equal((await api('GET', 'stale')).body.staleHours, 72);

    assert.equal((await api('GET', 'webhooks', null, claude)).status, 409);
    assert.equal((await api('PUT', 'webhooks', { webhooks: [{ url: 'http://127.0.0.1:9/h' }] }, claude)).status, 409);
    const set = await api('PUT', 'webhooks', { webhooks: [{ id: 'local', url: 'http://127.0.0.1:9/h', events: ['task.done'] }] });
    assert.equal(set.body.newSecrets[0].id, 'local');
    const listed = await api('GET', 'webhooks');
    assert.deepEqual(listed.body.webhooks, [{ id: 'local', url: 'http://127.0.0.1:9/h', events: ['task.done'], allowRemote: false, enabled: true, hasSecret: true }]);
    assert.ok(!JSON.stringify(listed.body).includes(set.body.newSecrets[0].secret), 'the secret is shown once, never again');
    assert.equal((await api('POST', 'webhooks/local/test')).status, 400, 'this test server does not deliver');
  } finally { server.close(); }
});

test('CLI: every new verb prints JSON and refuses with one line and exit 1', () => {
  const home = tmp();
  const env = { ...process.env, AGENTHAVEN_HOME: home, AGENTHAVEN_WORKSPACE: 'default' };
  delete env.AGENTHAVEN_AGENT;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: home, encoding: 'utf8', env });
  const json = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const s = new Store({ dataDir: home });

  assert.deepEqual(json('dod', 'add', 'Tests', 'pass').dod, ['Tests pass']);
  assert.deepEqual(json('dod', 'add', 'Docs updated').dod, ['Tests pass', 'Docs updated']);
  assert.deepEqual(json('dod', 'remove', '1').dod, ['Docs updated']);
  assert.deepEqual(json('dod'), { dod: ['Docs updated'] });
  assert.deepEqual(json('policy', 'staleHours=48', 'archiveDays=30'), { dod: ['Docs updated'], staleHours: 48, archiveDays: 30 });
  const denied = run('policy', 'staleHours=1', '--agent', 'claude');
  assert.deepEqual([denied.status, denied.stdout], [1, '']);
  assert.match(denied.stderr, /^only a human changes the board policy/);
  assert.match(run('policy', 'bogus').stderr, /unknown setting bogus/);

  const r = json('reserve', 'src/**', 'README.md', 'ttl=15', '--agent', 'claude');
  assert.deepEqual([r.agent, r.globs, r.paths, r.ttlMinutes], ['claude', ['src/**'], ['README.md'], 15]);
  assert.equal(json('reservations').length, 1);
  const clash = run('reserve', 'src/a.js', '--agent', 'codex');
  assert.equal(clash.status, 1);
  assert.match(clash.stderr, /^src\/\*\* is reserved by claude until/);
  assert.match(run('reserve').stderr, /usage: agenthaven reserve/);
  assert.match(run('reserve', 'x', 'ttl=soon').stderr, /ttl must be a whole number/);
  assert.deepEqual(json('release', r.id, '--agent', 'claude').released, [r.id]);

  assert.deepEqual(json('dod', 'clear').dod, []);
  const a = s.createTask({ title: 'Shipped', actor: 'claude' });
  const b = s.createTask({ title: 'Follow-up', actor: 'claude' });
  assert.equal(json('relate', b.id, 'discovered-from', a.id, '--agent', 'claude').links[0].type, 'discovered-from');
  assert.match(run('relate', b.id).stderr, /usage: agenthaven relate <task> <discovered-from\|duplicates\|supersedes\|relates-to> <other task>/);
  s.updateTask(a.id, { actor: 'you', version: 1, status: 'done' });
  assert.equal(json('archive', a.id).archived, a.id);
  assert.equal(json('archive', 'list', 'shipped').total, 1);
  assert.equal(json('archive').summary.count, 1);
  assert.equal(json('restore', a.id).restored, a.id);
  assert.equal(json('stale').staleHours, 48);

  assert.match(run('webhooks', 'add', 'https://example.com/hook').stderr, /example\.com is not this computer/);
  const added = json('webhooks', 'add', 'http://localhost:9/hook', 'events=task.done,message.sent');
  assert.equal(added.newSecrets.length, 1);
  assert.deepEqual(json('webhooks').webhooks.map((h) => h.events), [['task.done', 'message.sent']]);
  assert.deepEqual(json('webhooks', 'remove', added.webhooks[0].id).webhooks, []);

  const help = run('help').stdout;
  for (const verb of ['reserve', 'release', 'reservations', 'stale', 'archive', 'restore', 'relate', 'policy', 'dod', 'webhooks', 'hook install-pre-commit']) assert.match(help, new RegExp(`agenthaven ${verb}\\b`));
  assert.match(run('reserv').stderr, /Did you mean "reserve"\?/);
});
