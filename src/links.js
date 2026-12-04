'use strict';
// Typed links between tasks: where a task came from and what it replaces.
//
//   discovered-from  found while working on the other task
//   duplicates       the same work as the other task
//   supersedes       replaces the other task
//   relates-to       worth reading together
//
// Links are context, not scheduling: they never block a claim (dependsOn does
// that). get_task and get_context show them in both directions, and the
// dreamer reads them as evidence (work that keeps uncovering more work, tasks
// that keep being created twice).
const { Store, ConflictError, ValidationError } = require('./store');

const TYPES = ['discovered-from', 'duplicates', 'supersedes', 'relates-to'];
const MAX_LINKS = 20;
const ID_RE = /^[\w-]{1,80}$/;
const INVERSE = { 'discovered-from': 'led-to', duplicates: 'duplicated-by', supersedes: 'superseded-by', 'relates-to': 'relates-to' };

// Adds a link inside a lock. Returns false when it was there already.
function add(data, task, { to, type, actor }) {
  task.links ||= [];
  if (task.links.some((l) => l.to === to && l.type === type)) return false;
  if (task.links.length >= MAX_LINKS) throw new ValidationError(`a task has at most ${MAX_LINKS} links`);
  task.links.push({ type, to, by: actor, at: new Date().toISOString() });
  Store.log(data, actor, 'task.linked', task.id, { to, type });
  return true;
}

function linkTasks(store, id, { actor, to, type = 'relates-to', remove = false } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  if (!TYPES.includes(type)) throw new ValidationError(`type must be one of ${TYPES.join(', ')}`);
  if (typeof to !== 'string' || !to.trim()) throw new ValidationError('to is required: the id of the other task');
  // A link target is a task id and nothing else: free text never lands in a link, a log line or an error.
  if (!ID_RE.test(to)) throw new ValidationError('to must be a task id, e.g. task_3f9a1c2b4d5e');
  if (to === id) throw new ValidationError('a task cannot link to itself');
  return store.withLock((data) => {
    const task = Store.findTask(data, id);
    task.links ||= [];
    if (remove) {
      const i = task.links.findIndex((l) => l.to === to && l.type === type);
      if (i < 0) throw new ConflictError(`"${task.title}" has no ${type} link to ${to}`);
      if (task.links[i].by !== actor && task.assignee !== actor && !Store.isAuthority(data, actor)) throw new ConflictError(`${task.links[i].by} made this link; they, the task's holder, the lead or a human removes it`);
      task.links.splice(i, 1);
      Store.log(data, actor, 'task.unlinked', id, { to, type });
    } else {
      Store.findTask(data, to);
      add(data, task, { to, type, actor });
    }
    Store.seen(data, actor);
    return { id, links: resolve(data, task) };
  });
}

// A task's links with the other side's title and state, in both directions.
function resolve(data, task) {
  const brief = (tid) => {
    const t = data.tasks.find((x) => x.id === tid);
    return t ? { title: t.title, status: t.status, assignee: t.assignee } : { missing: true };
  };
  const out = (task.links || []).map((l) => ({ type: l.type, task: l.to, ...brief(l.to), by: l.by }));
  const back = [];
  for (const other of data.tasks) {
    for (const l of other.links || []) if (l.to === task.id) back.push({ type: INVERSE[l.type], task: other.id, title: other.title, status: other.status, assignee: other.assignee, by: l.by });
  }
  return [...out, ...back.slice(0, MAX_LINKS * 2)];
}

function install(StoreClass) {
  // create_task {discoveredFrom}: the new task was found while working on that one.
  const createTask = StoreClass.prototype.createTask;
  StoreClass.prototype.createTask = function createTaskWithLink(opts = {}) {
    const { discoveredFrom, ...rest } = opts || {};
    if (discoveredFrom === undefined || discoveredFrom === null || discoveredFrom === '') return createTask.call(this, rest);
    if (typeof discoveredFrom !== 'string' || !ID_RE.test(discoveredFrom)) throw new ValidationError('discoveredFrom must be a task id, e.g. task_3f9a1c2b4d5e');
    Store.findTask(this.read(), discoveredFrom); // refuse before anything is created
    const task = createTask.call(this, rest);
    return this.withLock((data) => {
      const made = Store.findTask(data, task.id);
      if (data.tasks.some((t) => t.id === discoveredFrom)) add(data, made, { to: discoveredFrom, type: 'discovered-from', actor: made.createdBy });
      return made;
    });
  };
  const getTask = StoreClass.prototype.getTask;
  StoreClass.prototype.getTask = function getTaskWithLinks(id) {
    const t = getTask.call(this, id);
    return { ...t, links: resolve(this.read(), t) };
  };
  const getContext = StoreClass.prototype.getContext;
  StoreClass.prototype.getContext = function getContextWithLinks(id, opts) {
    const c = getContext.call(this, id, opts);
    const links = resolve(this.read(), c.task);
    return links.length ? { ...c, links } : c;
  };
}

module.exports = { linkTasks, resolve, install, TYPES, MAX_LINKS, ID_RE };
