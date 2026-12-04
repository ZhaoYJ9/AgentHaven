'use strict';
// Archive: done tasks leave the live board so it, and every answer built from
// it, stays small. They move in full to `<workspace>.archive.json` next to the
// workspace file and can be restored. A human sets `settings.archiveDays` to
// archive done tasks automatically that many days after they last changed.
//
// What the archive holds is summed up by fixed rules (no model): how much, by
// whom, in which areas, at what cost. The summary is kept as one shared note
// (tag "archive"), so agents and the dreamer still know what was done here
// without reading a thousand old tasks.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store, ConflictError, ValidationError, NotFoundError } = require('./store');
const { MARK } = require('./guard');

const DAY = 86400000;
const AUTO_BATCH = 50; // tasks per pass, so one write never stalls on a huge backlog
const NOTE_ID = 'note_archive_summary';
const fileOf = (store) => path.join(store.dataDir, `${store.workspace}.archive.json`);
const cut = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s || '');

function read(store) {
  let raw;
  try { raw = fs.readFileSync(fileOf(store), 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return { schema: 1, tasks: [] };
    throw err;
  }
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (err) { throw damaged(store, `it is not valid JSON: ${err.message}`); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks) || data.tasks.some((t) => !t || typeof t !== 'object' || typeof t.id !== 'string')) throw damaged(store, 'it does not hold a list of tasks');
  return data;
}

// The archive is not touched when it cannot be read: the board keeps working, archiving waits.
function damaged(store, why) {
  const file = fileOf(store);
  return Object.assign(new Error(`The archive file ${file} is damaged (${why}). AgentHaven did not change it. The board itself is not affected; repair the file or move it away to start an empty archive ("agenthaven doctor" checks it).`),
    { name: 'DamagedArchiveError', code: 'DAMAGED', file });
}

function write(store, data) {
  const file = fileOf(store);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function daysOf(data) {
  const d = Number(data.settings.archiveDays);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

// Why a task cannot leave the board yet, or null.
function keeps(data, task) {
  if (task.status !== 'done') return `task is ${task.status}; only done tasks are archived`;
  const waits = data.tasks.find((t) => t.status !== 'done' && t.dependsOn.includes(task.id));
  if (waits) return `"${waits.title}" (${waits.id}) depends on it and is not done; its context is still needed`;
  const parent = task.parent && data.tasks.find((t) => t.id === task.parent);
  if (parent && parent.status !== 'done') return `its parent "${parent.title}" (${parent.id}) is not done`;
  return null;
}

// ---- summary ---------------------------------------------------------------------

const areaOf = (files) => {
  if (!files?.length) return '(no files)';
  const dirs = files.map((f) => (f.includes('/') ? path.posix.dirname(f) : f));
  return dirs.sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
};
const top = (map, n) => [...map.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])).slice(0, n);

// The same tasks always give the same summary.
function summarize(tasks) {
  const areas = new Map(); const agents = new Map(); const skills = new Map();
  let tokens = 0; let costUsd = 0; let sentBack = 0; let expiries = 0; let reviewed = 0;
  let from = null; let to = null;
  const bump = (map, key, title) => {
    const e = map.get(key) || { count: 0, examples: [] };
    e.count += 1;
    if (title && e.examples.length < 3) e.examples.push(title);
    map.set(key, e);
  };
  for (const t of [...tasks].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    // Titles that Guard flagged are counted but never quoted.
    const title = typeof t.title === 'string' && !t.title.startsWith(MARK) ? cut(t.title, 80) : null;
    bump(areas, areaOf(t.files), title);
    bump(agents, t.assignee || t.lastActor || t.createdBy || 'unknown');
    for (const s of t.skills || []) bump(skills, s);
    tokens += t.usage?.tokens || 0; costUsd += t.usage?.costUsd || 0;
    sentBack += t.counters?.rejections || 0; expiries += t.counters?.expiries || 0;
    if (t.reviewedBy) reviewed += 1;
    if (t.createdAt && (!from || t.createdAt < from)) from = t.createdAt;
    if (t.updatedAt && (!to || t.updatedAt > to)) to = t.updatedAt;
  }
  return { count: tasks.length, from, to, usage: { tokens, costUsd: Math.round(costUsd * 100) / 100 }, reviewed, sentBack, expiries,
    areas: top(areas, 8).map(([area, e]) => ({ area, count: e.count, examples: e.examples })),
    agents: top(agents, 8).map(([agent, e]) => ({ agent, count: e.count })),
    skills: top(skills, 8).map(([skill, e]) => ({ skill, count: e.count })) };
}

function summaryText(s) {
  if (!s.count) return 'The archive is empty.';
  const lines = [`${s.count} finished task(s) are archived, from ${String(s.from).slice(0, 10)} to ${String(s.to).slice(0, 10)}.`,
    `Spent: ${s.usage.tokens} tokens, $${s.usage.costUsd.toFixed(2)}. Reviewed: ${s.reviewed}. Sent back in review: ${s.sentBack} time(s). Expired claims: ${s.expiries}.`];
  if (s.areas.length) lines.push('By area:', ...s.areas.map((a) => `- ${a.area}: ${a.count}${a.examples.length ? ` (${a.examples.join('; ')})` : ''}`));
  if (s.agents.length) lines.push(`By agent: ${s.agents.map((a) => `${a.agent} ${a.count}`).join(', ')}.`);
  if (s.skills.length) lines.push(`By skill: ${s.skills.map((a) => `${a.skill} ${a.count}`).join(', ')}.`);
  lines.push('Use list_archive to search them and restore_task to bring one back.');
  return lines.join('\n');
}

function saveSummary(data, arch) {
  const s = summarize(arch.tasks);
  const at = new Date().toISOString();
  const i = data.notes.findIndex((n) => n.id === NOTE_ID);
  if (!s.count) { if (i >= 0) data.notes.splice(i, 1); return s; }
  const note = { id: NOTE_ID, title: 'Archived work: summary', body: summaryText(s), tags: ['archive'], author: 'agenthaven', createdAt: i >= 0 ? data.notes[i].createdAt : at, updatedAt: at };
  if (i >= 0) data.notes[i] = note; else data.notes.push(note);
  return s;
}

// ---- archive and restore -----------------------------------------------------------

// Moves tasks out of `data` into the archive file. Runs inside the workspace lock;
// the archive is written first, so a crash leaves a task in both places, never in neither.
function move(store, data, tasks, by) {
  const arch = read(store);
  const at = new Date(store.now()).toISOString();
  const ids = new Set(tasks.map((t) => t.id));
  arch.tasks = arch.tasks.filter((t) => !ids.has(t.id));
  for (const t of tasks) arch.tasks.push({ ...t, archivedAt: at, archivedBy: by });
  write(store, arch);
  data.tasks = data.tasks.filter((t) => !ids.has(t.id));
  // A reservation tied to an archived task has nothing left to follow.
  if (data.reservations) data.reservations = data.reservations.filter((r) => !ids.has(r.task));
  return { arch, summary: saveSummary(data, arch) };
}

const mayMove = (data, task, actor) => Store.isAuthority(data, actor) || task.assignee === actor || task.createdBy === actor;

function archiveTask(store, id, { actor } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  return store.withLock((data) => {
    const task = Store.findTask(data, id);
    const why = keeps(data, task);
    if (why) throw new ConflictError(why, task);
    if (!mayMove(data, task, actor)) throw new ConflictError('only the agent who did or created this task, the lead or a human archives it', task);
    const { arch } = move(store, data, [task], actor);
    Store.seen(data, actor);
    Store.log(data, actor, 'task.archived', id, task.title);
    return { archived: id, title: task.title, inArchive: arch.tasks.length };
  });
}

function restoreTask(store, id, { actor } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  return store.withLock((data) => {
    const arch = read(store);
    const i = arch.tasks.findIndex((t) => t.id === id);
    if (i < 0) throw new NotFoundError(`task ${id} is not in the archive`);
    const { archivedAt, archivedBy, ...task } = arch.tasks[i];
    if (!mayMove(data, task, actor)) throw new ConflictError('only the agent who did or created this task, the lead or a human restores it');
    if (!data.tasks.some((t) => t.id === id)) data.tasks.push({ ...task, restoredAt: new Date(store.now()).toISOString() });
    arch.tasks.splice(i, 1);
    write(store, arch);
    saveSummary(data, arch);
    Store.seen(data, actor);
    Store.log(data, actor, 'task.restored', id, task.title);
    return { restored: id, title: task.title, status: task.status, inArchive: arch.tasks.length };
  });
}

function autoList(store, data) {
  const days = daysOf(data);
  if (!days) return [];
  const t0 = store.now();
  const out = [];
  for (const t of data.tasks) {
    if (t.status !== 'done' || t0 - Math.max(Date.parse(t.updatedAt) || 0, Date.parse(t.restoredAt || 0) || 0) <= days * DAY) continue;
    if (keeps(data, t)) continue;
    out.push(t);
    if (out.length >= AUTO_BATCH) break;
  }
  return out;
}

// Part of the reaper. An archive that cannot be read or written stops nothing: the tasks stay on the board.
function sweep(store, data) {
  const tasks = autoList(store, data);
  if (!tasks.length) return;
  try {
    move(store, data, tasks, 'agenthaven');
    Store.log(data, 'agenthaven', 'tasks.archived', store.workspace, { count: tasks.length, ids: tasks.slice(0, 20).map((t) => t.id), olderThanDays: daysOf(data) });
  } catch { failedAt.set(store, Date.now()); /* try again on a later write */ }
}

// After a failed pass, reads stop asking for another one for a minute (writes still try).
const failedAt = new WeakMap();
const due = (store, data) => Date.now() - (failedAt.get(store) || 0) > 60000 && autoList(store, data).length > 0;

// A page of the archive (newest first), one archived task in full, or just the summary.
function listArchive(store, { query, id, offset = 0, limit = 20 } = {}) {
  const arch = read(store);
  if (id) {
    const task = arch.tasks.find((t) => t.id === id);
    if (!task) throw new NotFoundError(`task ${id} is not in the archive`);
    return task;
  }
  const q = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null;
  const hits = arch.tasks.filter((t) => !q || `${t.title}\n${t.description || ''}\n${(t.files || []).join(' ')}\n${(t.skills || []).join(' ')}\n${t.assignee || ''}`.toLowerCase().includes(q))
    .sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)) || String(a.id).localeCompare(String(b.id)));
  const start = Math.max(0, Math.floor(Number(offset)) || 0);
  const n = Math.min(Math.max(1, Math.floor(Number(limit)) || 20), 100);
  const items = hits.slice(start, start + n).map((t) => ({ id: t.id, title: t.title, archivedAt: t.archivedAt, doneBy: t.assignee || t.lastActor || null, files: (t.files || []).slice(0, 10),
    skills: t.skills || [], usage: t.usage, outcome: cut(t.handoffs?.[t.handoffs.length - 1]?.summary || t.verification || '', 200) }));
  return { total: hits.length, offset: start, items, next: start + n < hits.length ? start + n : null, summary: summarize(arch.tasks),
    archiveDays: daysOf(store.read()) };
}

// For export: every archived task, as stored. For import (inside the workspace lock): puts validated
// tasks into the archive. `replace` swaps the whole archive (the old file is kept as
// `<workspace>.archive.json.before-import`); otherwise only tasks that are neither on the board nor
// in the archive are added. Returns how many were added.
function all(store) { return read(store).tasks; }

function importTasks(store, data, tasks, { replace = false, actor = 'import' } = {}) {
  if (!tasks.length && !replace) {
    // Nothing to add: only the summary note is brought in line with the archive (a replaced board lost it).
    try { const now = read(store); saveSummary(data, now); return { added: 0, replaced: 0, inArchive: now.tasks.length }; } catch { return { added: 0, replaced: 0, inArchive: null }; }
  }
  let arch = read(store);
  const before = arch.tasks.length;
  const at = new Date(store.now()).toISOString();
  const onBoard = new Set(data.tasks.map((t) => t.id));
  if (replace) {
    try { fs.copyFileSync(fileOf(store), `${fileOf(store)}.before-import`); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    arch = { schema: 1, tasks: [] };
  }
  const have = new Set(arch.tasks.map((t) => t.id));
  const fresh = tasks.filter((t) => !onBoard.has(t.id) && !have.has(t.id)).map((t) => ({ ...t, archivedAt: t.archivedAt || at, archivedBy: t.archivedBy || actor }));
  arch.tasks.push(...fresh);
  write(store, arch);
  saveSummary(data, arch);
  return { added: fresh.length, replaced: replace ? before : 0, inArchive: arch.tasks.length };
}

// For the dreamer: the size of the archive without reading it into a digest.
function brief(store) {
  try { const s = summarize(read(store).tasks); return { count: s.count, from: s.from, to: s.to, areas: s.areas.map((a) => ({ area: a.area, count: a.count })), sentBack: s.sentBack, expiries: s.expiries }; } catch { return null; }
}

module.exports = { archiveTask, restoreTask, listArchive, summarize, summaryText, brief, sweep, due, fileOf, NOTE_ID, all, importTasks };
