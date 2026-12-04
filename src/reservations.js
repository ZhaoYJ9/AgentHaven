'use strict';
// File reservations: "I am about to edit these files, keep off for a while",
// without making a task for it. A reservation names files, folders or globs,
// belongs to one agent and always ends: at its TTL, or earlier when the task
// it was made for is finished, handed on, released by the lease or archived.
// So there are no orphans to clean up by hand.
//
// A reservation blocks what a file claim blocks: another agent cannot claim a
// task on those files, the pre-tool-use hook refuses their edits, and the git
// pre-commit hook (src/precommit.js) refuses their commit.
const crypto = require('node:crypto');
const { Store, ConflictError, ValidationError, NotFoundError, ACTIVE, normFile } = require('./store');
const glob = require('./glob');

const LIMITS = { entries: 50, total: 200, globLength: 200, ttlMin: 1, ttlMax: 480, ttlDefault: 30 };
const newId = () => `res_${crypto.randomBytes(6).toString('hex')}`;
const iso = (ms) => new Date(ms).toISOString();

// Paths and globs arrive in either list; anything with a wildcard is a glob.
function entriesOf({ paths, globs }) {
  const raw = [];
  for (const [name, value] of [['paths', paths], ['globs', globs]]) {
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) throw new ValidationError(`${name} must be a list of text`);
    raw.push(...value);
  }
  const out = { paths: [], globs: [] };
  for (const item of raw) {
    if (typeof item !== 'string') throw new ValidationError('paths and globs must be text');
    // No control characters: these names are shown to other agents.
    if ([...item].some((ch) => ch.codePointAt(0) < 32 || ch.codePointAt(0) === 127)) throw new ValidationError('paths and globs cannot contain control characters');
    if (item.length > LIMITS.globLength) throw new ValidationError(`a path or glob is too long (max ${LIMITS.globLength})`);
    const n = normFile(item);
    if (!n || n === '..' || n.startsWith('../') || n.startsWith('/')) {
      if (n) throw new ValidationError(`${item} is outside the project; use paths relative to the repository`);
      continue;
    }
    const list = glob.isGlob(n) ? out.globs : out.paths;
    if (!list.includes(n)) list.push(n);
  }
  if (!out.paths.length && !out.globs.length) throw new ValidationError('give paths or globs to reserve, e.g. {"globs": ["src/api/**"]}');
  if (out.paths.length + out.globs.length > LIMITS.entries) throw new ValidationError(`at most ${LIMITS.entries} paths and globs per reservation`);
  return out;
}

const namesOf = (r) => [...r.paths, ...r.globs];
// The first name in reservation `r` that can be the same file as `file` (a path or a glob).
const hitIn = (r, file) => namesOf(r).find((name) => glob.meets(name, file));

// Why a reservation has ended, or null while it stands.
function ended(store, data, r) {
  if (Date.parse(r.expiresAt) <= store.now()) return 'expired';
  if (!r.task) return null;
  const task = data.tasks.find((t) => t.id === r.task);
  if (!task) return 'its task is gone';
  if (task.status === 'done') return 'its task is done';
  if (task.assignee !== r.agent) return `its task is no longer held by ${r.agent}`;
  return null;
}

// Part of the reaper: runs inside every locked write.
function sweep(store, data) {
  if (!data.reservations?.length) return;
  const kept = [];
  for (const r of data.reservations) {
    const why = ended(store, data, r);
    if (!why) { kept.push(r); continue; }
    Store.log(data, 'agenthaven', 'files.reservation_ended', r.task || r.id, { reservation: r.id, agent: r.agent, files: namesOf(r).slice(0, 20), reason: why });
  }
  data.reservations = kept;
}

const due = (store, data) => Boolean(data.reservations?.some((r) => ended(store, data, r)));

// The reservation of another agent that covers one of these files, as a refusal.
function assertFree(data, actor, files) {
  for (const r of data.reservations || []) {
    if (r.agent === actor) continue;
    for (const f of files) {
      const hit = hitIn(r, f);
      if (hit) throw new ConflictError(`${f} is reserved by ${r.agent} until ${r.expiresAt} (${hit}, reservation ${r.id})`, { reservation: r });
    }
  }
}

function reserve(store, { actor, paths, globs, ttlMinutes, task } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  const entries = entriesOf({ paths, globs });
  const ttl = ttlMinutes === undefined || ttlMinutes === null ? LIMITS.ttlDefault : ttlMinutes;
  if (!Number.isInteger(ttl) || ttl < LIMITS.ttlMin || ttl > LIMITS.ttlMax) throw new ValidationError(`ttlMinutes must be a whole number from ${LIMITS.ttlMin} to ${LIMITS.ttlMax}`);
  if (task !== undefined && task !== null && typeof task !== 'string') throw new ValidationError('task must be a task id');
  return store.withLock((data) => {
    const authority = Store.isAuthority(data, actor);
    // Reserving the whole project stops every other agent: that is a decision for a human or the lead.
    const broad = entries.globs.find((g) => !glob.prefixOf(g) && !glob.suffixOf(g));
    if (broad && !authority) throw new ConflictError(`${broad} reserves the whole project; name a folder or a file type, e.g. src/api/** or **/*.md`);
    let held = null;
    if (task) {
      held = Store.findTask(data, task);
      if (held.assignee !== actor || !ACTIVE.includes(held.status)) throw new ConflictError(held.assignee && held.assignee !== actor ? `${held.assignee} holds this task` : 'claim the task first: a reservation follows a task you hold', held);
    }
    const all = namesOf(entries);
    // Files another agent is working on in a task.
    for (const other of data.tasks) {
      if (!ACTIVE.includes(other.status) || !other.assignee || other.assignee === actor) continue;
      for (const name of all) {
        const hit = other.files.find((f) => glob.meets(name, f));
        if (hit) throw new ConflictError(`${hit} is being worked on by ${other.assignee} in "${other.title}" (${other.id})`, other);
      }
    }
    // Files another agent reserved.
    for (const r of data.reservations || []) {
      if (r.agent === actor) continue;
      for (const name of all) {
        const hit = hitIn(r, name);
        if (hit) throw new ConflictError(`${hit} is reserved by ${r.agent} until ${r.expiresAt} (reservation ${r.id})`, { reservation: r });
      }
    }
    const list = data.reservations ||= [];
    // Asking again for the same files renews the reservation instead of stacking a second one.
    const same = (r) => r.agent === actor && (r.task || null) === (task || null) && namesOf(r).join('\n') === all.join('\n');
    let r = list.find(same);
    const expiresAt = iso(store.now() + ttl * 60000);
    if (r) r.expiresAt = expiresAt;
    else {
      if (list.length >= LIMITS.total) throw new ConflictError(`this board already has ${LIMITS.total} reservations; release some first`);
      r = { id: newId(), agent: actor, paths: entries.paths, globs: entries.globs, task: task || null, createdAt: iso(store.now()), expiresAt };
      list.push(r);
    }
    Store.seen(data, actor);
    Store.log(data, actor, 'files.reserved', r.task || r.id, { reservation: r.id, files: all.slice(0, 20), until: expiresAt });
    return { ...r, ttlMinutes: ttl, ends: held ? `at ${expiresAt}, or sooner when "${held.title}" is done or leaves your hands` : `at ${expiresAt}` };
  });
}

// Release by reservation id, by task, by path or glob, or everything you hold.
// A human or the lead may release another agent's reservation by its id.
function release(store, { actor, id, task, paths, globs, all } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  const names = paths !== undefined || globs !== undefined ? namesOf(entriesOf({ paths, globs })) : null;
  if (!id && !task && !names && all !== true) throw new ValidationError('say what to release: id, task, paths, globs or all: true');
  return store.withLock((data) => {
    const list = data.reservations || [];
    const authority = Store.isAuthority(data, actor);
    if (id) {
      const r = list.find((x) => x.id === id);
      if (!r) throw new NotFoundError(`reservation ${id} not found (it may have ended already)`);
      if (r.agent !== actor && !authority) throw new ConflictError(`${r.agent} holds reservation ${id}; ask them, a human or the lead to release it`);
    }
    const gone = list.filter((r) => (id ? r.id === id : r.agent === actor
      && (!task || r.task === task) && (!names || names.some((n) => namesOf(r).includes(n)))));
    data.reservations = list.filter((r) => !gone.includes(r));
    for (const r of gone) Store.log(data, actor, 'files.released', r.task || r.id, { reservation: r.id, agent: r.agent, files: namesOf(r).slice(0, 20) });
    Store.seen(data, actor);
    return { released: gone.map((r) => r.id), files: gone.flatMap(namesOf), left: data.reservations.filter((r) => r.agent === actor).length };
  });
}

function list(store, { agent, mine, actor } = {}) {
  const data = store.fresh();
  const who = mine ? actor : agent;
  const t0 = store.now();
  return (data.reservations || []).filter((r) => !who || r.agent === who)
    .map((r) => ({ ...r, minutesLeft: Math.max(0, Math.round((Date.parse(r.expiresAt) - t0) / 60000)) }));
}

// Who holds `file` (a board path) besides the names in `me`: a reservation or null.
function holderOf(store, file, me = new Set()) {
  for (const r of store.fresh().reservations || []) {
    if (me.has(r.agent)) continue;
    const hit = hitIn(r, file);
    if (hit) return { ...r, hit };
  }
  return null;
}

function install(StoreClass) {
  const assertFilesFree = StoreClass.assertFilesFree;
  StoreClass.assertFilesFree = function assertFilesFreeAndUnreserved(data, taskId, actor, files) {
    assertFilesFree.call(this, data, taskId, actor, files);
    assertFree(data, actor, files);
  };
  const getContext = StoreClass.prototype.getContext;
  StoreClass.prototype.getContext = function getContextWithReservations(id, opts = {}) {
    const c = getContext.call(this, id, opts);
    const near = (this.read().reservations || []).filter((r) => r.agent !== opts.actor && c.task.files.some((f) => hitIn(r, f)))
      .map((r) => ({ id: r.id, agent: r.agent, files: namesOf(r), until: r.expiresAt }));
    return near.length ? { ...c, reservationsNearby: near } : c;
  };
}

module.exports = { reserve, release, list, holderOf, sweep, due, install, LIMITS };
