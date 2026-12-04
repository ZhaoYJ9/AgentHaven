'use strict';
// Board policy a person sets and agents cannot change:
//
//   dod          the project-wide Definition of Done: criteria every new task
//                gets on top of its own ("tests pass", "docs updated")
//   staleHours   when blocked and review tasks count as stale (src/stale.js)
//   archiveDays  when done tasks move to the archive (src/archive.js)
//
// The Definition of Done is merged into a task's acceptance criteria when the
// task is created. Those criteria are marked `dod`, and an agent that rewrites
// a task's criteria gets them back: only a person takes one off a task.
const { Store, ConflictError, ValidationError } = require('./store');
const { DEFAULT_HOURS } = require('./stale');
const guard = require('./guard');

const MAX_DOD = 20;
// Guard marks text that reads like an instruction when an agent creates the task; the criterion is still the same one.
const plain = (text) => (typeof text === 'string' && text.startsWith(guard.MARK) ? text.slice(guard.MARK.length) : text);

function getPolicy(store) {
  const s = store.getSettings();
  return { dod: Array.isArray(s.dod) ? s.dod : [], staleHours: s.staleHours ?? DEFAULT_HOURS, archiveDays: s.archiveDays ?? 0 };
}

function numberIn(value, field, max) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max) throw new ValidationError(`${field} must be a number from 0 (off) to ${max}`);
  return n;
}

function setPolicy(store, changes = {}, actor = 'you') {
  const next = {};
  const findings = [];
  if (changes.dod !== undefined) {
    if (!Array.isArray(changes.dod)) throw new ValidationError('dod must be a list of text');
    if (changes.dod.length > MAX_DOD) throw new ValidationError(`the Definition of Done has at most ${MAX_DOD} items`);
    next.dod = [...new Set(changes.dod.map((item) => {
      if (typeof item !== 'string' || !item.trim()) throw new ValidationError('each Definition of Done item must be text');
      if (item.length > 500) throw new ValidationError('a Definition of Done item is too long (max 500)');
      // Every new task carries these lines to every agent: a secret is taken out before it is stored.
      const seen = guard.inspect(item.trim());
      if (seen.secrets.length) findings.push({ where: 'policy.dod', secrets: seen.secrets, injection: [] });
      return seen.text;
    }))];
  }
  if (changes.staleHours !== undefined) next.staleHours = numberIn(changes.staleHours, 'staleHours', 8760);
  if (changes.archiveDays !== undefined) next.archiveDays = numberIn(changes.archiveDays, 'archiveDays', 3650);
  if (!Object.keys(next).length) throw new ValidationError('nothing to change: give dod, staleHours or archiveDays');
  if (!Store.isHuman(store.read(), actor)) throw new ConflictError('only a human changes the board policy (Definition of Done, staleHours, archiveDays)');
  store.setSettings(next, actor);
  if (findings.length) store.recordGuard(actor, findings, null);
  return getPolicy(store);
}

// The caller's criteria with the Definition of Done in front (so the 50-criteria cap never drops it).
function withDod(dod, criteria) {
  if (!dod.length) return criteria;
  if (criteria !== undefined && !Array.isArray(criteria)) return criteria; // the store refuses it with its own message
  const own = (criteria || []).filter((c) => !dod.map(plain).includes(plain(typeof c === 'string' ? c.trim() : c?.text)));
  return [...dod, ...own];
}

function mark(store, ids, dod) {
  return store.withLock((data) => {
    const tasks = ids.map((id) => data.tasks.find((t) => t.id === id)).filter(Boolean);
    for (const t of tasks) for (const c of t.criteria) if (dod.includes(c.text) || dod.includes(plain(c.text))) c.dod = true;
    return tasks;
  });
}

function install(StoreClass) {
  const createTask = StoreClass.prototype.createTask;
  StoreClass.prototype.createTask = function createTaskWithDod(opts = {}) {
    const dod = getPolicy(this).dod;
    if (!dod.length) return createTask.call(this, opts);
    const task = createTask.call(this, { ...opts, criteria: withDod(dod, opts.criteria) });
    return mark(this, [task.id], dod)[0] || task;
  };

  const splitTask = StoreClass.prototype.splitTask;
  StoreClass.prototype.splitTask = function splitTaskWithDod(id, opts = {}) {
    const dod = getPolicy(this).dod;
    if (!dod.length || !Array.isArray(opts.parts)) return splitTask.call(this, id, opts);
    const parts = opts.parts.map((p) => {
      const part = typeof p === 'string' ? { title: p } : p;
      return part && typeof part === 'object' ? { ...part, criteria: withDod(dod, part.criteria) } : part;
    });
    const res = splitTask.call(this, id, { ...opts, parts });
    return { ...res, subtasks: mark(this, res.subtasks.map((t) => t.id), dod) };
  };

  // An agent that replaces a task's criteria keeps the Definition of Done ones.
  const updateTask = StoreClass.prototype.updateTask;
  StoreClass.prototype.updateTask = function updateTaskKeepingDod(id, opts = {}) {
    if (!opts || !Array.isArray(opts.criteria)) return updateTask.call(this, id, opts);
    const data = this.read();
    const kept = (data.tasks.find((t) => t.id === id)?.criteria || []).filter((c) => c.dod).map((c) => c.text);
    if (!kept.length || Store.isHuman(data, opts.actor)) return updateTask.call(this, id, opts);
    return updateTask.call(this, id, { ...opts, criteria: withDod(kept, opts.criteria) });
  };
}

module.exports = { getPolicy, setPolicy, install, MAX_DOD };
