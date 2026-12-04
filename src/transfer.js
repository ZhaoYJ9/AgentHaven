'use strict';
// Export, backup and restore of a board.
// - `exportBoard`: the tasks (with their links), the archived tasks, notes, goal,
//   templates and Definition of Done of a workspace as one JSON document, as JSONL
//   (one record per line: easy to diff, grep and stream) or as a Markdown board for
//   people.
// - `importBoard`: reads a JSON or JSONL export back. The file is untrusted text:
//   every record is validated, Guard removes secrets and marks injection-like text,
//   and nothing that grants authority, runs commands or belongs to one machine
//   (agents, the lead, check commands, the repository, linked folders, check
//   receipts, file reservations, webhooks, idempotency records, staleHours,
//   archiveDays, the "you:" switch) is ever imported. Templates and the Definition
//   of Done are a person's settings: they are taken from the file only when a
//   person imports.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Store, ValidationError, ConflictError, STATUSES, ACTIVE, normFile, isReservedKey } = require('./store');
const guard = require('./guard');
const archive = require('./archive');
const links = require('./links');
const pkg = require('../package.json');

const FORMATS = ['json', 'jsonl', 'markdown'];
const MODES = ['merge', 'replace'];
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
const MAX = { tasks: 20000, notes: 20000, files: 100, deps: 50, skills: 20, criteria: 50, comments: 300, handoffs: 200, questions: 100, metricKeys: 20, metricPoints: 500, problems: 20 };
const TASK_ID = /^task_[A-Za-z0-9_-]{1,60}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,60}$/;
const TEMPLATE_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const METRIC = /^[\w.\-/]{1,40}$/;

const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

// ---- export ----------------------------------------------------------------------

function snapshot(store) {
  const data = store.fresh();
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const t of data.tasks) counts[t.status] += 1;
  const settings = {};
  if (data.settings.goal) settings.goal = data.settings.goal;
  if (data.settings.templates && Object.keys(data.settings.templates).length) settings.templates = data.settings.templates;
  if (Array.isArray(data.settings.dod) && data.settings.dod.length) settings.dod = data.settings.dod;
  // The archived tasks belong to a backup. An archive that cannot be read does not stop the export of the board.
  let archived = [];
  let archiveProblem;
  try { archived = archive.all(store); } catch (err) { archiveProblem = err.message; }
  return {
    meta: { agenthaven: 'export', format: 1, schema: data.schema, version: pkg.version, workspace: store.workspace, exportedAt: new Date().toISOString(), tasks: data.tasks.length, notes: data.notes.length, archived: archived.length,
      ...(archiveProblem ? { archiveProblem } : {}), counts },
    settings,
    agents: Object.values(data.agents).map((a) => ({ name: a.name, kind: a.kind, vendor: a.vendor, model: a.model, skills: a.skills || [] })),
    tasks: data.tasks,
    notes: data.notes,
    archive: archived,
  };
}

// The records of a JSONL export, in order: meta, settings, agents, tasks, notes, archived tasks.
function recordsOf(snap) {
  return [{ type: 'meta', ...snap.meta }, { type: 'settings', settings: snap.settings },
    ...snap.agents.map((agent) => ({ type: 'agent', agent })),
    ...snap.tasks.map((task) => ({ type: 'task', task })),
    ...snap.notes.map((note) => ({ type: 'note', note })),
    ...snap.archive.map((task) => ({ type: 'archived', task }))];
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const day = (iso) => (typeof iso === 'string' ? iso.slice(0, 10) : '');

// A board a person can read, print or paste into a document. Not an import format.
function toMarkdown(snap) {
  const out = [];
  const line = (s = '') => out.push(s);
  const c = snap.meta.counts;
  line(`# Board: ${snap.meta.workspace}`);
  line();
  line(`Exported ${snap.meta.exportedAt.replace('T', ' ').replace(/\.\d+Z$/, 'Z')} by AgentHaven ${snap.meta.version}. ${c.todo} to do, ${c.doing} doing, ${c.blocked} blocked, ${c.review} in review, ${c.done} done.${snap.archive.length ? ` ${snap.archive.length} finished task(s) are in the archive and not listed here.` : ''}`);
  if (snap.settings.goal) {
    line();
    line(`**Goal:** ${oneLine(snap.settings.goal.text)}${snap.settings.goal.doneWhen ? ` **Done when:** ${oneLine(snap.settings.goal.doneWhen)}` : ''}`);
  }
  const titles = new Map(snap.tasks.map((t) => [t.id, t.title]));
  const heading = { doing: 'Doing', review: 'In review', blocked: 'Blocked', todo: 'To do', done: 'Done' };
  for (const status of ['doing', 'review', 'blocked', 'todo', 'done']) {
    const tasks = snap.tasks.filter((t) => t.status === status).sort((a, b) => a.priority - b.priority || String(a.createdAt).localeCompare(String(b.createdAt)));
    if (!tasks.length) continue;
    line();
    line(`## ${heading[status]} (${tasks.length})`);
    for (const t of tasks) {
      line();
      line(`### P${t.priority} ${oneLine(t.title)}`);
      line();
      const facts = [`\`${t.id}\``, t.assignee ? `held by ${t.assignee}` : 'unclaimed'];
      if (typeof t.progress === 'number' && status !== 'done') facts.push(`${t.progress}%`);
      if (t.review) facts.push('needs review');
      if (t.updatedAt) facts.push(`updated ${day(t.updatedAt)}`);
      line(facts.join(' · '));
      if (t.blockedReason) line(`Blocked: ${oneLine(t.blockedReason)}`);
      if (t.files.length) line(`Files: ${t.files.map((f) => `\`${f}\``).join(', ')}`);
      if (t.skills.length) line(`Skills: ${t.skills.join(', ')}`);
      if (t.dependsOn.length) line(`After: ${t.dependsOn.map((d) => (titles.has(d) ? `${oneLine(titles.get(d))} (\`${d}\`)` : `\`${d}\``)).join('; ')}`);
      if (t.parent) line(`Part of: ${titles.has(t.parent) ? `${oneLine(titles.get(t.parent))} (\`${t.parent}\`)` : `\`${t.parent}\``}`);
      if (t.links?.length) line(`Links: ${t.links.map((l) => `${l.type} ${titles.has(l.to) ? `${oneLine(titles.get(l.to))} (\`${l.to}\`)` : `\`${l.to}\``}`).join('; ')}`);
      if (t.description.trim()) { line(); line(t.description.trim()); }
      if (t.criteria.length) { line(); for (const cr of t.criteria) line(`- [${cr.done ? 'x' : ' '}] ${oneLine(cr.text)}`); }
      const open = t.questions.filter((q) => !q.answer);
      if (open.length) { line(); for (const q of open) line(`- Open question from ${q.from} to ${q.to}: ${oneLine(q.text)}`); }
      const last = t.handoffs[t.handoffs.length - 1];
      if (last) { line(); line(`Last handoff (${day(last.at)}, ${last.from}${last.to ? ` to ${last.to}` : ''}): ${oneLine(last.summary)}${last.nextSteps ? ` Next: ${oneLine(last.nextSteps)}` : ''}`); }
      if (t.comments.length) line(`Comments: ${t.comments.length}`);
    }
  }
  const notes = snap.notes.filter((n) => !n.quarantined);
  if (notes.length) {
    line();
    line(`## Notes (${notes.length})`);
    for (const n of notes) {
      line();
      line(`### ${oneLine(n.title)}`);
      line();
      line(`\`${n.id}\` · ${n.author || 'unknown'} · ${day(n.createdAt)}${n.tags?.length ? ` · ${n.tags.join(', ')}` : ''}`);
      line();
      line(String(n.body).trim());
    }
  }
  line();
  return out.join('\n');
}

function exportBoard(store, { format = 'json' } = {}) {
  if (!FORMATS.includes(format)) throw new ValidationError(`format must be one of ${FORMATS.join(', ')}`);
  const snap = snapshot(store);
  let text;
  if (format === 'markdown') text = toMarkdown(snap);
  else if (format === 'jsonl') text = `${recordsOf(snap).map((r) => JSON.stringify(r)).join('\n')}\n`;
  else text = `${JSON.stringify({ ...snap.meta, settings: snap.settings, agents: snap.agents, tasks: snap.tasks, notes: snap.notes, archive: snap.archive }, null, 2)}\n`;
  return { format, text, tasks: snap.tasks.length, notes: snap.notes.length, archived: snap.archive.length, bytes: Buffer.byteLength(text) };
}

// The same export in pages, for a client that cannot take one large answer (MCP).
const PAGE_BYTES = 200000;
const MARKDOWN_CHARS = 60000;
function exportPage(store, { format = 'jsonl', cursor, limit } = {}) {
  if (!['jsonl', 'markdown'].includes(format)) throw new ValidationError('format must be jsonl or markdown (the CLI also writes one JSON file: agenthaven export --out board.json)');
  const snap = snapshot(store);
  if (format === 'markdown') {
    const text = toMarkdown(snap);
    return { format, markdown: text.slice(0, MARKDOWN_CHARS), truncated: text.length > MARKDOWN_CHARS, tasks: snap.tasks.length, notes: snap.notes.length, archived: snap.archive.length };
  }
  const records = recordsOf(snap);
  let start = 0;
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    if (!/^\d{1,9}$/.test(String(cursor))) throw new ValidationError('cursor is not valid; start again without one');
    start = Math.min(Number(cursor), records.length);
  }
  let take = 50;
  if (limit !== undefined && limit !== null) {
    if (!Number.isInteger(limit) || limit < 1) throw new ValidationError('limit must be a whole number from 1 to 200');
    take = Math.min(limit, 200);
  }
  const page = [];
  let bytes = 0;
  for (let i = start; i < records.length && page.length < take; i += 1) {
    const size = JSON.stringify(records[i]).length;
    if (page.length && bytes + size > PAGE_BYTES) break;
    page.push(records[i]);
    bytes += size;
  }
  const end = start + page.length;
  return { format, records: page, total: records.length, nextCursor: end < records.length ? String(end) : null };
}

// ---- import: parsing ---------------------------------------------------------------

function parseExport(text) {
  if (typeof text !== 'string') throw new ValidationError('the import must be text (a JSON or JSONL export)');
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) throw new ValidationError('the import is larger than 50 MB');
  const body = text.replace(/^﻿/, '').trim();
  if (!body) throw new ValidationError('the import file is empty');
  if (!body.startsWith('{')) throw new ValidationError('not an AgentHaven export: expected JSON or JSONL (a Markdown board cannot be imported)');
  const raw = { tasks: [], notes: [], archive: [], hasArchive: false, settings: {}, meta: null };
  let whole;
  try { whole = JSON.parse(body); } catch { whole = undefined; }
  if (whole !== undefined) {
    if (!whole || typeof whole !== 'object' || Array.isArray(whole)) throw new ValidationError('not an AgentHaven export: expected an object');
    if (whole.type === undefined) {
      if (!Array.isArray(whole.tasks) && !Array.isArray(whole.notes)) throw new ValidationError('not an AgentHaven export: no "tasks" or "notes" list');
      raw.tasks = Array.isArray(whole.tasks) ? whole.tasks : [];
      raw.notes = Array.isArray(whole.notes) ? whole.notes : [];
      raw.archive = Array.isArray(whole.archive) ? whole.archive : [];
      raw.hasArchive = Array.isArray(whole.archive);
      raw.settings = whole.settings && typeof whole.settings === 'object' ? whole.settings : {};
      raw.meta = { workspace: whole.workspace, exportedAt: whole.exportedAt, version: whole.version };
      return raw;
    }
  }
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { throw new ValidationError(`line ${i + 1} is not valid JSON`); }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new ValidationError(`line ${i + 1} is not a record`);
    if (rec.type === 'task') raw.tasks.push(rec.task);
    else if (rec.type === 'note') raw.notes.push(rec.note);
    else if (rec.type === 'archived') { raw.archive.push(rec.task); raw.hasArchive = true; }
    else if (rec.type === 'settings') raw.settings = rec.settings && typeof rec.settings === 'object' ? rec.settings : {};
    else if (rec.type === 'meta') { raw.meta = { workspace: rec.workspace, exportedAt: rec.exportedAt, version: rec.version }; if (Number.isInteger(rec.archived)) raw.hasArchive = true; }
    else if (rec.type !== 'agent') throw new ValidationError(`line ${i + 1} has an unknown record type`);
  }
  return raw;
}

// ---- import: validation and Guard -----------------------------------------------------

// Collects what is wrong with the file (so a person sees every problem at once)
// and what Guard changed.
function context() {
  return { problems: [], warnings: [], guard: { secretsRemoved: 0, flagged: 0, quarantinedNotes: 0 }, findings: [] };
}

function validate(raw) {
  const ctx = context();
  const bad = (where, what) => { if (ctx.problems.length < MAX.problems) ctx.problems.push(`${where}: ${what}`); else ctx.more = (ctx.more || 0) + 1; };
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const iso = (v, fallback) => (typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : fallback);
  // A name is one plain line, not a reserved word and not a key or token.
  const name = (v) => (typeof v === 'string' && v.trim() && v.length <= 100 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(v.trim()) && !isReservedKey(v) && !guard.inspect(v).secrets.length ? v.trim() : null);
  const stamp = new Date().toISOString();

  // Guard on one text: secrets are replaced, injection-like text is marked.
  const safe = (value, where, max, findings) => {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') { bad(where, 'must be text'); return ''; }
    if (value.length > max + guard.MARK.length) { bad(where, `is too long (max ${max})`); return ''; }
    const r = guard.inspect(value);
    if (r.secrets.length) ctx.guard.secretsRemoved += r.secrets.length;
    if (r.injection.length) ctx.guard.flagged += 1;
    if ((r.secrets.length || r.injection.length) && ctx.findings.length < 50) ctx.findings.push({ where: `import.${where}`, secrets: r.secrets, injection: r.injection });
    if (findings && r.injection.length) findings.push(...r.injection);
    return r.injection.length && !r.text.startsWith(guard.MARK) ? guard.MARK + r.text : r.text;
  };
  const list = (v, where, max) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { bad(where, 'must be a list'); return []; }
    return v.slice(0, max);
  };
  const strings = (v, where, max, each = 500) => list(v, where, max).filter((x) => typeof x === 'string' && x.trim() && x.length <= each).map((x) => x.trim());
  const amount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  // File names: one line each (a line break would draw a heading into WORKBOARD.md), read by Guard, in the board's form.
  const fileNames = (v, where, max) => [...new Set(strings(v, where, max).map((x) => {
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(x)) { bad(where, 'a file name cannot contain line breaks or control characters'); return ''; }
    return normFile(safe(x, where, 500));
  }).filter(Boolean))];

  if (raw.tasks.length > MAX.tasks) bad('tasks', `more than ${MAX.tasks} tasks`);
  if (raw.notes.length > MAX.notes) bad('notes', `more than ${MAX.notes} notes`);

  const tasks = [];
  const archived = [];
  const seen = new Set();
  const readTask = (t, at, into, inArchive) => {
    if (!isObj(t)) return bad(at, 'is not an object');
    if (typeof t.id !== 'string' || !TASK_ID.test(t.id)) return bad(at, 'has no valid id (task_ followed by letters, digits, _ or -)');
    const where = t.id;
    if (seen.has(t.id)) return bad(where, 'appears twice');
    seen.add(t.id);
    if (typeof t.title !== 'string' || !t.title.trim()) return bad(where, 'has no title');
    const status = t.status === undefined ? 'todo' : t.status;
    if (!STATUSES.includes(status)) bad(where, `status must be one of ${STATUSES.join(', ')}`);
    const priority = t.priority === undefined || t.priority === null ? 2 : t.priority;
    if (!Number.isInteger(priority) || priority < 0 || priority > 3) bad(where, 'priority must be 0 to 3');
    const metrics = {};
    if (isObj(t.metrics)) {
      for (const [key, points] of Object.entries(t.metrics).slice(0, MAX.metricKeys)) {
        if (!METRIC.test(key) || key === '__proto__' || !Array.isArray(points)) continue;
        metrics[key] = points.slice(-MAX.metricPoints).filter((p) => isObj(p) && typeof p.v === 'number' && Number.isFinite(p.v)).map((p) => ({ at: iso(p.at, stamp), v: p.v }));
      }
    }
    const task = {
      id: t.id,
      title: safe(t.title.trim(), `${where}.title`, 200),
      description: safe(t.description, `${where}.description`, 10000),
      status,
      priority,
      assignee: t.assignee === undefined || t.assignee === null || t.assignee === '' ? null : name(t.assignee),
      // A stale review task has its files set aside (`releasedFiles`); that state belongs to the board it came from.
      files: fileNames([...list(t.files, `${where}.files`, MAX.files), ...(Array.isArray(t.releasedFiles) ? t.releasedFiles : [])], `${where}.files`, MAX.files),
      dependsOn: [...new Set(strings(t.dependsOn, `${where}.dependsOn`, MAX.deps, 80))],
      skills: [...new Set(strings(t.skills, `${where}.skills`, MAX.skills, 60).map((s) => safe(s, `${where}.skills`, 60).toLowerCase()).filter(Boolean))],
      criteria: list(t.criteria, `${where}.criteria`, MAX.criteria).map((c, n) => {
        const text = typeof c === 'string' ? c : c?.text;
        if (typeof text !== 'string' || !text.trim()) { bad(`${where}.criteria[${n + 1}]`, 'has no text'); return null; }
        const done = isObj(c) && c.done === true;
        return { id: isObj(c) && typeof c.id === 'string' && /^c_[\w-]{1,40}$/.test(c.id) ? c.id : newId('c'), text: safe(text.trim(), `${where}.criteria[${n + 1}]`, 500), done,
          ...(done && name(c.by) ? { by: name(c.by), at: iso(c.at, stamp) } : {}),
          // A criterion that came from the Definition of Done stays marked: only a person takes it off the task.
          ...(isObj(c) && c.dod === true ? { dod: true } : {}) };
      }).filter(Boolean),
      review: t.review === true,
      progress: typeof t.progress === 'number' && t.progress >= 0 && t.progress <= 100 ? t.progress : null,
      usage: { tokens: amount(t.usage?.tokens), costUsd: amount(t.usage?.costUsd) },
      budget: isObj(t.budget) ? { ...(t.budget.costUsd !== undefined ? { costUsd: amount(t.budget.costUsd) } : {}), ...(t.budget.tokens !== undefined ? { tokens: amount(t.budget.tokens) } : {}) } : null,
      metrics,
      comments: list(t.comments, `${where}.comments`, MAX.comments).filter(isObj).map((c, n) => ({ id: typeof c.id === 'string' && /^cmt_[\w-]{1,40}$/.test(c.id) ? c.id : newId('cmt'), at: iso(c.at, stamp), actor: name(c.actor) || 'unknown',
        body: safe(c.body, `${where}.comments[${n + 1}]`, 5200), ...(typeof c.kind === 'string' && /^[a-z-]{1,30}$/.test(c.kind) ? { kind: c.kind } : {}) })).filter((c) => c.body),
      handoffs: list(t.handoffs, `${where}.handoffs`, MAX.handoffs).filter(isObj).map((h, n) => ({ at: iso(h.at, stamp), from: name(h.from) || 'unknown', to: name(h.to),
        summary: safe(h.summary, `${where}.handoffs[${n + 1}].summary`, 10000), nextSteps: safe(h.nextSteps, `${where}.handoffs[${n + 1}].nextSteps`, 10000), ...(h.auto === true ? { auto: true } : {}) })),
      questions: list(t.questions, `${where}.questions`, MAX.questions).filter(isObj).map((q, n) => {
        const answer = q.answer === undefined || q.answer === null || q.answer === '' ? null : safe(q.answer, `${where}.questions[${n + 1}].answer`, 5000);
        return { id: typeof q.id === 'string' && /^q_[\w-]{1,40}$/.test(q.id) ? q.id : newId('q'), at: iso(q.at, stamp), from: name(q.from) || 'unknown', to: name(q.to) || 'anyone',
          text: safe(q.text, `${where}.questions[${n + 1}]`, 3000), answer,
          ...(answer ? { answeredBy: name(q.answeredBy) || 'unknown', answeredAt: iso(q.answeredAt, stamp), ...(q.seenByAsker === true ? { seenByAsker: true } : {}) } : {}) };
      }).filter((q) => q.text),
      leaseUntil: iso(t.leaseUntil, null),
      blockedReason: t.blockedReason ? safe(t.blockedReason, `${where}.blockedReason`, 500) : null,
      parent: typeof t.parent === 'string' && t.parent ? t.parent : null,
      reviewer: name(t.reviewer),
      reviewsRequired: Number.isInteger(t.reviewsRequired) && t.reviewsRequired >= 1 && t.reviewsRequired <= 5 ? t.reviewsRequired : 1,
      approvals: [...new Set(strings(t.approvals, `${where}.approvals`, 5, 100))],
      verification: t.verification ? safe(t.verification, `${where}.verification`, 5000) : null,
      escalated: isObj(t.escalated) && typeof t.escalated.reason === 'string' ? { at: iso(t.escalated.at, stamp), reason: safe(t.escalated.reason, `${where}.escalated`, 1000) } : null,
      counters: { expiries: Math.trunc(amount(t.counters?.expiries)), rejections: Math.trunc(amount(t.counters?.rejections)), bounces: Math.trunc(amount(t.counters?.bounces)) },
      createdBy: name(t.createdBy) || 'import',
      createdAt: iso(t.createdAt, stamp),
      updatedAt: iso(t.updatedAt, stamp),
      version: Number.isInteger(t.version) && t.version >= 1 ? t.version : 1,
    };
    // Typed links: a known type and a task id. Whether the other task exists is checked against the board.
    const linked = list(t.links, `${where}.links`, links.MAX_LINKS).filter((l) => isObj(l) && links.TYPES.includes(l.type) && typeof l.to === 'string' && TASK_ID.test(l.to) && l.to !== t.id)
      .map((l) => ({ type: l.type, to: l.to, by: name(l.by) || 'import', at: iso(l.at, stamp) }));
    if (linked.length) task.links = linked.filter((l, n) => linked.findIndex((x) => x.type === l.type && x.to === l.to) === n);
    if (t.progressNote) task.progressNote = safe(t.progressNote, `${where}.progressNote`, 500);
    if (name(t.lastActor)) task.lastActor = name(t.lastActor);
    if (task.status === 'done' && name(t.reviewedBy)) task.reviewedBy = name(t.reviewedBy);
    if (ACTIVE.includes(task.status) && !task.assignee) { task.status = 'todo'; ctx.warnings.push(`${where} was ${status} without an assignee: back to todo`); }
    // What git and the checks proved about a task lives on the machine that proved it
    // (worktree, submitted commit, receipts, protected paths). It is not imported, so
    // a task in review has to be submitted again.
    if (task.status === 'review' && (t.worktree || t.submittedSha || t.receipts?.length || t.protectedTouched?.length)) {
      Object.assign(task, { status: 'doing', approvals: [], verification: null });
      ctx.warnings.push(`${where} was in review with checks or a worktree from another machine: back to doing, submit it again`);
    }
    if (task.status !== 'review') task.approvals = task.status === 'done' ? task.approvals : [];
    if (task.status !== 'doing') task.leaseUntil = null;
    if (task.status !== 'blocked') task.blockedReason = null;
    if (task.status === 'done') task.progress = 100;
    if (inArchive) {
      if (task.status !== 'done') return bad(where, `is in the archive but ${task.status}: only done tasks are archived`);
      Object.assign(task, { archivedAt: iso(t.archivedAt, stamp), archivedBy: name(t.archivedBy) || 'import' });
    }
    into.push(task);
    return undefined;
  };
  raw.tasks.slice(0, MAX.tasks).forEach((t, i) => readTask(t, `task ${i + 1}`, tasks, false));
  if ((raw.archive || []).length > MAX.tasks) bad('archive', `more than ${MAX.tasks} archived tasks`);
  (raw.archive || []).slice(0, MAX.tasks).forEach((t, i) => readTask(t, `archived task ${i + 1}`, archived, true));

  const notes = [];
  const noteIds = new Set();
  raw.notes.slice(0, MAX.notes).forEach((n, i) => {
    const at = `note ${i + 1}`;
    if (!isObj(n)) return bad(at, 'is not an object');
    if (typeof n.id !== 'string' || !NOTE_ID.test(n.id)) return bad(at, 'has no valid id (note_ followed by letters, digits, _ or -)');
    if (noteIds.has(n.id)) return bad(n.id, 'appears twice');
    noteIds.add(n.id);
    if (typeof n.title !== 'string' || !n.title.trim()) return bad(n.id, 'has no title');
    if (typeof n.body !== 'string' || !n.body.trim()) return bad(n.id, 'has no body');
    const reasons = [];
    const note = { id: n.id, title: safe(n.title.trim(), `${n.id}.title`, 200, reasons), body: safe(n.body, `${n.id}.body`, 50000, reasons),
      tags: strings(n.tags, `${n.id}.tags`, 20, 60), author: name(n.author) || 'import', createdAt: iso(n.createdAt, stamp) };
    if (isObj(n.scope)) {
      note.scope = { files: fileNames(n.scope.files, `${n.id}.scope.files`, 30), skills: strings(n.scope.skills, `${n.id}.scope.skills`, 20, 60).map((s) => s.toLowerCase()),
        ...(name(n.scope.agent) ? { agent: name(n.scope.agent) } : {}) };
    }
    if (Array.isArray(n.evidence)) note.evidence = strings(n.evidence, `${n.id}.evidence`, 50, 80);
    // A note that was quarantined stays quarantined: only a person releases it, on the board.
    const was = Array.isArray(n.quarantined) ? n.quarantined.filter((x) => typeof x === 'string').map((x) => x.slice(0, 200)).slice(0, 10) : n.quarantined ? ['quarantined in the export'] : [];
    const why = [...new Set([...was, ...reasons])];
    if (why.length) { note.quarantined = why; ctx.guard.quarantinedNotes += 1; }
    notes.push(note);
  });

  const settings = {};
  if (isObj(raw.settings.goal) && typeof raw.settings.goal.text === 'string' && raw.settings.goal.text.trim()) {
    settings.goal = { text: safe(raw.settings.goal.text.trim(), 'goal', 2000), doneWhen: safe(raw.settings.goal.doneWhen, 'goal.doneWhen', 2000), by: name(raw.settings.goal.by) || 'import', at: iso(raw.settings.goal.at, stamp) };
  }
  if (isObj(raw.settings.templates)) {
    const templates = {};
    for (const [key, t] of Object.entries(raw.settings.templates).slice(0, 50)) {
      if (!TEMPLATE_NAME.test(key) || isReservedKey(key) || !isObj(t)) { bad(`template ${String(key).slice(0, 40)}`, 'is not a valid template'); continue; }
      const out = {};
      if (typeof t.description === 'string' && t.description) out.description = safe(t.description, `template ${key}.description`, 10000);
      if (Number.isInteger(t.priority) && t.priority >= 0 && t.priority <= 3) out.priority = t.priority;
      const files = fileNames(t.files, `template ${key}.files`, MAX.files);
      if (files.length) out.files = files;
      const skills = strings(t.skills, `template ${key}.skills`, MAX.skills, 60).map((s) => safe(s, `template ${key}.skills`, 60).toLowerCase()).filter(Boolean);
      if (skills.length) out.skills = [...new Set(skills)];
      const criteria = strings(t.criteria, `template ${key}.criteria`, MAX.criteria).map((c, n) => safe(c, `template ${key}.criteria[${n + 1}]`, 500));
      if (criteria.length) out.criteria = criteria;
      if (typeof t.review === 'boolean') out.review = t.review;
      if (Number.isInteger(t.reviewsRequired) && t.reviewsRequired >= 1 && t.reviewsRequired <= 5) out.reviewsRequired = t.reviewsRequired;
      if (name(t.reviewer)) out.reviewer = name(t.reviewer);
      if (Object.keys(out).length) templates[key] = out;
    }
    if (Object.keys(templates).length) settings.templates = templates;
  }
  const dod = [...new Set(strings(raw.settings.dod, 'dod', 20).map((d, n) => safe(d, `dod[${n + 1}]`, 500)).filter(Boolean))];
  if (dod.length) settings.dod = dod;
  return { tasks, notes, archived, hasArchive: Boolean(raw.hasArchive), settings, ctx };
}

// Dependencies and parents must point at a task that will exist, without cycles.
// A task in the archive is done and still exists, so it counts as present.
function checkLinks(tasks, ctx, archivedIds = new Set()) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const id of archivedIds) if (!byId.has(id)) byId.set(id, { id, dependsOn: [] });
  const bad = (what) => { if (ctx.problems.length < MAX.problems) ctx.problems.push(what); else ctx.more = (ctx.more || 0) + 1; };
  for (const t of tasks) {
    for (const d of t.dependsOn) if (d === t.id || !byId.has(d)) bad(`${t.id}: depends on ${d === t.id ? 'itself' : `${d.slice(0, 80)}, which is not on the board or in the file`}`);
    if (t.parent && (t.parent === t.id || !byId.has(t.parent))) bad(`${t.id}: its parent ${t.parent.slice(0, 80)} is not on the board or in the file`);
  }
  // Cycle check without recursion: 0 = unseen, 1 = on the current path, 2 = finished.
  const state = new Map();
  for (const root of tasks) {
    if (state.get(root.id)) continue;
    const stack = [[root.id, 0]];
    state.set(root.id, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const deps = byId.get(top[0])?.dependsOn || [];
      if (top[1] >= deps.length) { state.set(top[0], 2); stack.pop(); continue; }
      const next = deps[top[1]];
      top[1] += 1;
      if (!byId.has(next)) continue;
      if (state.get(next) === 1) { bad(`${next}: its dependencies form a cycle`); continue; }
      if (!state.get(next)) { state.set(next, 1); stack.push([next, 0]); }
    }
  }
}

// ---- import: applying ----------------------------------------------------------------

// `merge` adds the tasks, notes and templates the board does not have yet (by id or
// name) and changes nothing that exists. `replace` puts the file's tasks and notes
// in place of the board's (a person only; the old file is kept as a backup).
// A task from a file imported by an agent, with every name of a person on this
// board replaced by "import", and approvals by people dropped.
function disown(data, t) {
  let renamed = 0;
  const as = (n) => { if (n && Store.isHumanName(data, n)) { renamed += 1; return 'import'; } return n; };
  const task = { ...t,
    assignee: t.assignee && Store.isHumanName(data, t.assignee) ? (renamed += 1, null) : t.assignee,
    createdBy: as(t.createdBy),
    reviewer: t.reviewer && Store.isHumanName(data, t.reviewer) ? (renamed += 1, null) : t.reviewer,
    approvals: (t.approvals || []).filter((a) => !Store.isHumanName(data, a) || (renamed += 1, false)),
    criteria: (t.criteria || []).map((c) => (c.by ? { ...c, by: as(c.by) } : c)),
    comments: (t.comments || []).map((c) => ({ ...c, actor: as(c.actor) })),
    handoffs: (t.handoffs || []).map((h) => ({ ...h, from: as(h.from), to: as(h.to) })),
    questions: (t.questions || []).map((q) => ({ ...q, from: as(q.from), to: as(q.to), ...(q.answeredBy ? { answeredBy: as(q.answeredBy) } : {}) })) };
  if (t.links) task.links = t.links.map((l) => ({ ...l, by: as(l.by) }));
  if (t.lastActor) task.lastActor = as(t.lastActor);
  if (t.archivedBy) task.archivedBy = as(t.archivedBy);
  if (t.reviewedBy) {
    const kept = t.reviewedBy.split(',').map((n) => n.trim()).filter((n) => n && (!Store.isHumanName(data, n) || (renamed += 1, false)));
    if (kept.length) task.reviewedBy = kept.join(', '); else delete task.reviewedBy;
  }
  if (!task.assignee && ACTIVE.includes(task.status)) Object.assign(task, { status: 'todo', leaseUntil: null, blockedReason: null });
  return { task, renamed };
}

// The Definition of Done in front of a task's own criteria, marked `dod` (as policy.js does on create).
function withDod(t, dod) {
  const own = t.criteria.filter((c) => !dod.includes(c.text));
  const have = new Map(t.criteria.filter((c) => dod.includes(c.text)).map((c) => [c.text, c]));
  return { ...t, criteria: [...dod.map((text) => ({ ...(have.get(text) || { id: newId('c'), text, done: false }), dod: true })), ...own].slice(0, MAX.criteria) };
}

function importBoard(store, { text, mode = 'merge', dryRun = false, actor = 'you' } = {}) {
  if (!MODES.includes(mode)) throw new ValidationError(`mode must be ${MODES.join(' or ')}`);
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  const { tasks, notes, archived, hasArchive, settings, ctx } = validate(parseExport(text));

  const plan = (data) => {
    if (mode === 'replace' ? !Store.isHuman(data, actor) : !Store.isAuthority(data, actor)) {
      throw new ConflictError(mode === 'replace' ? 'only a human replaces a board from a file' : 'only a human or the lead imports into a board');
    }
    const result = { mode, dryRun: Boolean(dryRun), tasks: { inFile: tasks.length, added: 0, skipped: 0, replaced: 0 }, notes: { inFile: notes.length, added: 0, skipped: 0, replaced: 0 },
      archived: { inFile: archived.length, added: 0, skipped: 0, replaced: 0 }, templates: { added: 0 }, dod: 0, goal: false, released: 0 };
    const human = Store.isHuman(data, actor);
    const warnings = [...ctx.warnings];
    // What is in this board's archive now. Replacing a board from a file with an archive section replaces the archive too.
    let inArchive = [];
    try { inArchive = archive.all(store).map((t) => t.id); } catch { /* an unreadable archive is refused when it has to be written */ }
    const swapArchive = mode === 'replace' && hasArchive;
    const archiveIds = new Set(swapArchive ? [] : inArchive);
    let nextTasks; let nextNotes;
    let archivedIn = archived;
    let goalIn = settings.goal;
    if (mode === 'replace') {
      nextTasks = tasks;
      nextNotes = notes;
      Object.assign(result.tasks, { added: tasks.length, replaced: data.tasks.length });
      Object.assign(result.notes, { added: notes.length, replaced: data.notes.length });
    } else {
      // A task that is on the board or in its archive already is left as it is.
      const have = new Set([...data.tasks.map((t) => t.id), ...archiveIds]);
      // A claim belongs to the board it was made on: merged tasks arrive unclaimed.
      const fresh = tasks.filter((t) => !have.has(t.id)).map((t) => {
        if (t.status === 'done' || (!ACTIVE.includes(t.status) && !t.assignee)) return t;
        result.released += 1;
        return { ...t, status: 'todo', assignee: null, leaseUntil: null, blockedReason: null, approvals: [], reviewer: null };
      });
      nextTasks = [...data.tasks, ...fresh];
      Object.assign(result.tasks, { added: fresh.length, skipped: tasks.length - fresh.length });
      const haveNotes = new Set(data.notes.map((n) => n.id));
      const freshNotes = notes.filter((n) => !haveNotes.has(n.id));
      nextNotes = [...data.notes, ...freshNotes];
      Object.assign(result.notes, { added: freshNotes.length, skipped: notes.length - freshNotes.length });
    }
    if (mode === 'merge') {
      const isNew = (i) => i >= data.tasks.length;
      // An agent (the lead) cannot bring in records signed by a person: an answer, comment or
      // approval "by you" would read as a person's decision. Those names become "import".
      let renamed = 0;
      if (!human) {
        const fix = (t) => { const r = disown(data, t); renamed += r.renamed; return r.task; };
        nextTasks = nextTasks.map((t, i) => (isNew(i) ? fix(t) : t));
        nextNotes = nextNotes.map((n, i) => {
          if (i < data.notes.length || !Store.isHumanName(data, n.author)) return n;
          renamed += 1;
          return { ...n, author: 'import' };
        });
        archivedIn = archived.map(fix);
        if (goalIn && Store.isHumanName(data, goalIn.by)) { goalIn = { ...goalIn, by: 'import' }; renamed += 1; }
        if (renamed) warnings.push(`${renamed} name(s) of people in the file were recorded as "import": only a person imports records signed by a person`);
      }
      // New open work gets this board's Definition of Done, as if it was created here.
      const dod = Array.isArray(data.settings.dod) ? data.settings.dod : [];
      if (dod.length) nextTasks = nextTasks.map((t, i) => (isNew(i) && t.status !== 'done' ? withDod(t, dod) : t));
    }
    // Archived tasks of the file go to the archive, unless the board or its archive has them.
    const onBoard = new Set(nextTasks.map((t) => t.id));
    const nextArchived = archivedIn.filter((t) => !onBoard.has(t.id) && !archiveIds.has(t.id));
    Object.assign(result.archived, { added: nextArchived.length, skipped: archived.length - nextArchived.length, replaced: swapArchive ? inArchive.length : 0 });
    for (const t of nextArchived) archiveIds.add(t.id);
    // Problems of the file itself plus those of this board with the file on it.
    const local = { problems: [...ctx.problems], more: ctx.more || 0 };
    if (nextTasks.length > MAX.tasks) local.problems.push(`the board would have more than ${MAX.tasks} tasks`);
    checkLinks(nextTasks, local, archiveIds);
    // Links are context, not order: one that points at a task this board will not have is dropped, the task is kept.
    let dropped = 0;
    nextTasks = nextTasks.map((t) => {
      if (!t.links?.length) return t;
      const kept = t.links.filter((l) => onBoard.has(l.to) || archiveIds.has(l.to));
      if (kept.length === t.links.length) return t;
      dropped += t.links.length - kept.length;
      return { ...t, links: kept };
    });
    if (dropped) warnings.push(`${dropped} link(s) to tasks that are not on the board or in the file were dropped`);
    if (local.problems.length) {
      throw new ValidationError(`the import was refused, nothing changed. ${local.problems.join('; ')}${local.more ? `; and ${local.more} more problem(s)` : ''}`);
    }
    const nextSettings = {};
    if (goalIn && (mode === 'replace' || !data.settings.goal)) { nextSettings.goal = goalIn; result.goal = true; }
    // Templates and the Definition of Done are a person's settings: the lead imports tasks and notes, not those.
    if (!human && (settings.templates || settings.dod)) warnings.push('the templates and the Definition of Done in the file were skipped: a person sets them (agenthaven import as yourself, or agenthaven templates / agenthaven dod)');
    if (human && settings.dod && (mode === 'replace' || !(Array.isArray(data.settings.dod) && data.settings.dod.length))) { nextSettings.dod = settings.dod; result.dod = settings.dod.length; }
    if (human && settings.templates) {
      const current = data.settings.templates && typeof data.settings.templates === 'object' ? data.settings.templates : {};
      const added = Object.keys(settings.templates).filter((k) => mode === 'replace' || !Object.hasOwn(current, k));
      if (added.length) {
        nextSettings.templates = mode === 'replace' ? settings.templates : { ...current, ...Object.fromEntries(added.map((k) => [k, settings.templates[k]])) };
        result.templates.added = added.length;
      }
    }
    result.guard = ctx.guard;
    result.warnings = warnings.slice(0, 20);
    return { result, nextTasks, nextNotes, nextSettings, nextArchived, swapArchive };
  };

  if (dryRun) return plan(store.fresh()).result;

  plan(store.fresh()); // refuse (who may import, what is wrong with the file) before anything is written
  let backup = null;
  if (mode === 'replace') {
    try { fs.copyFileSync(store.file, `${store.file}.before-import`); backup = `${store.file}.before-import`; } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  const result = store.withLock((data) => {
    const p = plan(data);
    data.tasks = p.nextTasks;
    data.notes = p.nextNotes;
    Object.assign(data.settings, p.nextSettings);
    // Inside the lock, and before the workspace file is written: an archive that cannot be written stops the whole import.
    if (p.nextArchived.length || mode === 'replace') archive.importTasks(store, data, p.nextArchived, { replace: p.swapArchive, actor });
    if (data.agents[actor] || actor !== 'you') Store.seen(data, actor);
    Store.log(data, actor, 'board.imported', store.workspace, { mode, tasks: p.result.tasks.added, notes: p.result.notes.added });
    return p.result;
  });
  if (ctx.findings.length) store.recordGuard(actor, ctx.findings, null);
  return { ...result, backup };
}

module.exports = { exportBoard, exportPage, importBoard, parseExport, toMarkdown, snapshot, FORMATS, MODES };
