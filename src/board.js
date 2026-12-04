'use strict';
// Read models on top of the Store for agents that must keep their context small:
// - `pageTasks`: paged, field-selected task lists and the ready queue, with the
//   reason each open task cannot start yet,
// - `searchTasks`: ranked search over tasks (title, description, comments,
//   handoffs, questions) and notes, with snippets,
// - `brief`: what changed since this agent's last session (a per-agent cursor on
//   the log `seq`), what it holds, what is ready for its skills, questions for it,
// - task templates (`settings.templates`, set by a human) for `createTask`.
// Every answer is capped; nothing here sends a description unless it is asked for.
const { Store, ValidationError, ConflictError, NotFoundError, STATUSES, ACTIVE, overlaps, normFile, isReservedKey, assertPlainPath } = require('./store');
const guard = require('./guard');
const reservations = require('./reservations');

const PAGE = { limit: 50, max: 200 };
const SEARCH = { limit: 10, max: 50, terms: 8, snippet: 160 };
const BRIEF = { events: 20, ready: 5, held: 20, questions: 10, title: 120, text: 300 };
const TEMPLATES = { max: 50, name: /^[a-z0-9][a-z0-9_-]{0,39}$/ };

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const actorOf = (actor) => {
  if (typeof actor !== 'string' || !actor.trim()) throw new ValidationError('actor is required');
  if (actor.length > 100) throw new ValidationError('actor is too long (max 100)');
  return actor.trim();
};
const queueOrder = (a, b) => a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt);

// ---- readiness ---------------------------------------------------------------

// Why `actor` cannot start an open task now: one entry per cause, each with a
// sentence (`text`) and the ids or names a program needs. Empty means ready.
function whyNotReady(data, task, actor, skills) {
  const why = [];
  const kids = data.tasks.filter((t) => t.parent === task.id && t.status !== 'done');
  if (kids.length) why.push({ reason: 'split', text: `split into ${kids.length} open subtask(s): work on those`, subtasks: kids.slice(0, 10).map((k) => k.id) });
  const deps = Store.depsOpen(data, task);
  if (deps.length) {
    why.push({ reason: 'dependency', text: `waits on ${deps.slice(0, 5).map((d) => `${d.id} (${d.status}${d.assignee ? `, ${d.assignee}` : ''})`).join(', ')}${deps.length > 5 ? ` and ${deps.length - 5} more` : ''}`,
      tasks: deps.slice(0, 10).map((d) => ({ id: d.id, title: clip(d.title, 80), status: d.status, assignee: d.assignee })) });
  }
  const missing = task.skills.filter((s) => !skills.includes(s));
  if (missing.length) why.push({ reason: 'skill', text: `needs skill(s) you do not have: ${missing.join(', ')}`, missing });
  let held = 0;
  for (const other of data.tasks) {
    if (other.id === task.id || !ACTIVE.includes(other.status) || !other.assignee || other.assignee === actor) continue;
    const file = task.files.find((f) => other.files.some((g) => overlaps(f, g)));
    if (!file) continue;
    held += 1;
    if (held <= 5) why.push({ reason: 'file', text: `${file} is held by ${other.assignee} in ${other.id} (${other.status})`, file, heldBy: other.assignee, task: other.id });
  }
  // A reservation refuses the claim just like a held task (reservations.js).
  for (const { file, reservation: r } of reservations.blocking(data, actor, task.files)) {
    held += 1;
    if (held <= 5) why.push({ reason: 'file', text: `${file} is reserved by ${r.agent} until ${r.expiresAt} (reservation ${r.id})`, file, heldBy: r.agent, reservation: r.id });
  }
  return why;
}

const isOpen = (t) => t.status === 'todo' && !t.assignee;
const skillsOf = (data, actor) => data.agents[actor]?.skills || [];

// ---- paged, field-selected lists ----------------------------------------------

// The fields of a list row. `description` and the other long ones are there
// when asked for; the default row is short.
const DEFAULT_FIELDS = ['id', 'title', 'status', 'priority', 'assignee', 'files', 'skills', 'dependsOn', 'waitingOn', 'parent', 'children',
  'progress', 'review', 'blockedReason', 'leaseUntil', 'openQuestions', 'version', 'updatedAt', 'ready', 'notReady'];
const MORE_FIELDS = ['description', 'criteria', 'usage', 'budget', 'metrics', 'comments', 'lastHandoff', 'lastReceipt', 'questions', 'reviewer', 'reviewsRequired',
  'approvals', 'verification', 'escalated', 'counters', 'createdBy', 'createdAt', 'lastActor', 'progressNote', 'reviewedBy', 'worktree', 'links'];
const FIELDS = new Set([...DEFAULT_FIELDS, ...MORE_FIELDS]);

function fieldsOf(fields) {
  if (fields === undefined || fields === null || fields === '') return DEFAULT_FIELDS;
  const list = (Array.isArray(fields) ? fields : String(fields).split(',')).map((f) => String(f).trim()).filter(Boolean);
  if (!list.length) return DEFAULT_FIELDS;
  if (list.includes('all')) return [...FIELDS];
  const unknown = list.filter((f) => !FIELDS.has(f));
  if (unknown.length) throw new ValidationError(`unknown field(s): ${unknown.slice(0, 5).join(', ')}. Use ${[...FIELDS].join(', ')} or all.`);
  return [...new Set(['id', ...list])];
}

function limitOf(limit, { fallback, max }) {
  if (limit === undefined || limit === null || limit === '') return fallback;
  const n = typeof limit === 'string' && /^\d{1,6}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(n) || n < 1) throw new ValidationError(`limit must be a whole number from 1 to ${max}`);
  return Math.min(n, max);
}

// A cursor names the last row of the page before it: its position, its id and its
// place in the queue order (priority, creation time). The id wins while that task
// still matches, so new tasks do not shift the pages; when it is gone (claimed,
// deleted, changed) the next page starts at the first row that sorts after it.
const encodeCursor = (offset, t) => Buffer.from(`${offset}:${t.id}:${t.priority}:${Date.parse(t.createdAt) || 0}`).toString('base64url');
function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 200) throw new ValidationError('cursor is not valid; start again without one');
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const [first, id, priority, created] = text.split(':');
  const offset = Number(first);
  if (!first || !id || !Number.isInteger(offset) || offset < 0) throw new ValidationError('cursor is not valid; start again without one');
  const key = priority !== undefined && created !== undefined && /^\d+$/.test(priority) && /^\d+$/.test(created) ? { priority: Number(priority), created: Number(created) } : null;
  return { offset, id, key };
}

function boolOf(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new ValidationError(`${field} must be true or false`);
}

// One page of tasks. `ready: true` is the queue an agent can start from, most
// important first; `ready: false` is the open work that cannot start, with why.
function pageTasks(store, { status, assignee, ready, limit, cursor, fields, actor = 'you' } = {}) {
  if (status !== undefined && status !== null && status !== '' && !STATUSES.includes(status)) {
    throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
  }
  if (assignee !== undefined && assignee !== null && typeof assignee !== 'string') throw new ValidationError('assignee must be text');
  const want = boolOf(ready, 'ready');
  const take = limitOf(limit, { fallback: PAGE.limit, max: PAGE.max });
  const picked = fieldsOf(fields);
  const data = store.fresh();
  const skills = skillsOf(data, actor);
  const why = new Map();
  const reasons = (t) => { if (!why.has(t.id)) why.set(t.id, whyNotReady(data, t, actor, skills)); return why.get(t.id); };

  let rows = data.tasks.filter((t) => (!status || t.status === status) && (!assignee || t.assignee === assignee));
  if (want !== undefined) rows = rows.filter((t) => isOpen(t) && (reasons(t).length === 0) === want).sort(queueOrder);

  let start = 0;
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    const c = decodeCursor(cursor);
    const at = rows.findIndex((t) => t.id === c.id);
    if (at >= 0) start = at + 1;
    else {
      // The row is gone (deleted, claimed, no longer matching): continue after the place
      // it had in the order. Rows before it on the page may be gone too (an agent claims
      // the page it just read), so the old position is only the last resort. Showing a
      // row twice is better than skipping one.
      const live = data.tasks.find((t) => t.id === c.id);
      const key = live ? { priority: live.priority, created: Date.parse(live.createdAt) || 0 } : c.key;
      let next = -1;
      if (want !== undefined && key) {
        next = rows.findIndex((t) => t.priority > key.priority || (t.priority === key.priority && (Date.parse(t.createdAt) || 0) >= key.created));
      } else if (want === undefined && live) {
        const order = new Map(data.tasks.map((t, i) => [t, i]));
        const where = order.get(live);
        next = rows.findIndex((t) => order.get(t) > where);
      } else next = Math.min(Math.max(0, c.offset - 1), rows.length);
      start = next < 0 ? rows.length : next;
    }
  }
  const page = rows.slice(start, start + take);
  const end = start + page.length;
  const tasks = page.map((t) => {
    const full = { ...Store.summary(t), waitingOn: Store.depsOpen(data, t).map((d) => d.id), children: Store.children(data, t), openQuestions: t.questions.filter((q) => !q.answer).length };
    if (isOpen(t)) {
      const r = reasons(t);
      full.ready = r.length === 0;
      if (r.length) full.notReady = r;
    }
    const row = {};
    for (const f of picked) if (full[f] !== undefined) row[f] = full[f];
    return row;
  });
  return { tasks, total: rows.length, limit: take, nextCursor: end < rows.length && page.length ? encodeCursor(end, page[page.length - 1]) : null, readyFor: actor };
}

// ---- search --------------------------------------------------------------------

const termsOf = (query) => [...new Set(String(query).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length > 1))].slice(0, SEARCH.terms);

function countOf(text, term) {
  let n = 0;
  for (let i = text.indexOf(term); i >= 0 && n < 3; i = text.indexOf(term, i + term.length)) n += 1;
  return n;
}

function snippetOf(text, terms) {
  const lower = text.toLowerCase();
  // Lowercasing can change the length of a text (Turkish İ becomes two characters), so an
  // index in `lower` is only an index in `text` when the lengths agree.
  const find = lower.length === text.length ? (term) => lower.indexOf(term)
    : (term) => { const m = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(text); return m ? m.index : -1; };
  let at = -1;
  for (const term of terms) { const i = find(term); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return clip(text.replace(/\s+/g, ' '), SEARCH.snippet);
  const from = Math.max(0, at - 50);
  const piece = text.slice(from, from + SEARCH.snippet).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${piece}${from + SEARCH.snippet < text.length ? '…' : ''}`;
}

// Scores one document: `parts` is a list of [where, weight, text]. A hit in the
// title counts more than one in a comment; every extra distinct term counts most.
function scoreOf(parts, terms) {
  const matched = new Set();
  let score = 0;
  let best = null;
  for (const [where, weight, text] of parts) {
    if (!text) continue;
    const lower = text.toLowerCase();
    let here = 0;
    for (const term of terms) {
      const n = countOf(lower, term);
      if (n) { matched.add(term); here += weight * n; }
    }
    score += here;
    if (here && (!best || here > best.score)) best = { where, text, score: here };
  }
  if (!best) return null;
  return { score: matched.size * 100 + score, matched: matched.size, where: best.where, snippet: snippetOf(best.text, terms) };
}

function searchTasks(store, { query, limit, status, notes = true } = {}) {
  if (typeof query !== 'string' || !query.trim()) throw new ValidationError('query is required');
  if (query.length > 500) throw new ValidationError('query is too long (max 500)');
  if (status !== undefined && status !== null && status !== '' && !STATUSES.includes(status)) throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
  const take = limitOf(limit, { fallback: SEARCH.limit, max: SEARCH.max });
  const terms = termsOf(query);
  if (!terms.length) throw new ValidationError('query needs a word of at least 2 letters or digits');
  // Every id starts with "task_": the id is searched only for a term that looks like one
  // ("task_3f9a", or 4+ hex digits with a digit in them), so the word "task" does not match every task.
  const idTerms = terms.some((t) => /^task_[0-9a-f]+$/.test(t) || (/^[0-9a-f]{4,}$/.test(t) && /\d/.test(t)));
  const data = store.fresh();
  const hits = [];
  for (const t of data.tasks) {
    if (status && t.status !== status) continue;
    const parts = [['title', 5, t.title], ['id', 5, idTerms ? t.id : null], ['description', 2, t.description], ['blockedReason', 1, t.blockedReason],
      ...t.criteria.map((c) => ['criterion', 1, c.text]),
      ...t.comments.map((c) => ['comment', 1, c.body]),
      ...t.handoffs.flatMap((h) => [['handoff', 1, h.summary], ['handoff', 1, h.nextSteps]]),
      ...t.questions.flatMap((q) => [['question', 1, q.text], ['answer', 1, q.answer]])];
    const s = scoreOf(parts, terms);
    if (s) hits.push({ kind: 'task', id: t.id, title: clip(t.title, 120), status: t.status, assignee: t.assignee, priority: t.priority, score: s.score, where: s.where, snippet: s.snippet, at: t.updatedAt });
  }
  if (boolOf(notes, 'notes') !== false && !status) {
    for (const n of data.notes) {
      if (n.quarantined) continue;
      const s = scoreOf([['note title', 3, n.title], ['note', 1, n.body], ['note tags', 1, (n.tags || []).join(' ')]], terms);
      if (s) hits.push({ kind: 'note', id: n.id, title: clip(n.title, 120), tags: (n.tags || []).slice(0, 5), score: s.score, where: s.where, snippet: s.snippet, at: n.createdAt });
    }
  }
  hits.sort((a, b) => b.score - a.score || String(b.at).localeCompare(String(a.at)));
  const results = hits.slice(0, take).map(({ at, ...rest }) => rest);
  return { query: clip(query.trim(), 200), terms, total: hits.length, results, truncated: hits.length > results.length };
}

// ---- brief -----------------------------------------------------------------------

// Log lines that say nothing to a starting agent.
const QUIET = new Set(['task.progress', 'settings.updated', 'criterion.checked', 'criterion.unchecked']);

// The board in one small answer for an agent that starts (or resumes) a session.
// `markSeen` moves this agent's cursor, so the next brief starts where this one ended.
function brief(store, { actor, markSeen = true } = {}) {
  actor = actorOf(actor);
  const data = store.fresh();
  const agent = data.agents[actor];
  const since = Number.isInteger(agent?.briefSeq) ? agent.briefSeq : null;
  const skills = agent?.skills || [];
  const titles = new Map(data.tasks.map((t) => [t.id, t.title]));

  const news = data.log.filter((e) => e.seq > (since ?? 0) && e.actor !== actor && !QUIET.has(e.action));
  const tally = new Map();
  for (const e of news) tally.set(e.action, (tally.get(e.action) || 0) + 1);
  const byAction = Object.fromEntries(tally);
  // A first session gets the last few lines, not the whole history.
  const recent = news.slice(since === null ? -10 : -BRIEF.events).map((e) => {
    const row = { seq: e.seq, at: e.at, actor: e.actor, action: e.action };
    if (e.ref && titles.has(e.ref)) { row.task = e.ref; row.title = clip(titles.get(e.ref), 80); }
    else if (typeof e.detail === 'string' && e.detail) row.note = clip(e.detail, 80);
    return row;
  });

  const held = data.tasks.filter((t) => t.assignee === actor && t.status !== 'done');
  const open = data.tasks.filter(isOpen).sort(queueOrder);
  const waiting = { dependency: 0, skill: 0, file: 0, split: 0 };
  const ready = [];
  for (const t of open) {
    const why = whyNotReady(data, t, actor, skills);
    if (!why.length) ready.push(t);
    for (const reason of new Set(why.map((w) => w.reason))) waiting[reason] += 1;
  }
  const authority = Store.isAuthority(data, actor);
  const toMe = (to) => to === actor || to === 'anyone' || to === 'everyone' || (to === 'humans' && authority) || (typeof to === 'string' && to.startsWith('skill:') && skills.includes(to.slice(6)));
  const questions = data.tasks.flatMap((t) => t.questions.filter((q) => !q.answer && q.from !== actor && toMe(q.to))
    .map((q) => ({ task: t.id, title: clip(t.title, 80), id: q.id, from: q.from, to: q.to, text: clip(q.text, BRIEF.text) })));
  const answers = data.tasks.flatMap((t) => t.questions.filter((q) => q.from === actor && q.answer && !q.seenByAsker)
    .map((q) => ({ task: t.id, title: clip(t.title, 80), id: q.id, by: q.answeredBy, answer: clip(q.answer, BRIEF.text) })));
  const reviews = data.tasks.filter((t) => t.status === 'review' && t.assignee !== actor && !t.approvals.includes(actor)
    && (t.reviewer === actor || (!t.reviewer && (skills.includes('review') || authority))));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const t of data.tasks) counts[t.status] += 1;
  const goal = data.settings.goal;

  const result = {
    agent: actor,
    firstSession: since === null,
    goal: goal ? { text: clip(goal.text, 500), doneWhen: clip(goal.doneWhen, BRIEF.text) } : null,
    counts,
    changes: { since: since ?? 0, latest: data.seq, total: news.length, byAction, recent },
    holding: held.slice(0, BRIEF.held).map((t) => ({ id: t.id, title: clip(t.title, BRIEF.title), status: t.status, progress: t.progress, leaseUntil: t.leaseUntil,
      openCriteria: t.criteria.filter((c) => !c.done).length, blockedReason: t.blockedReason ? clip(t.blockedReason, BRIEF.text) : undefined })),
    ready: ready.slice(0, BRIEF.ready).map((t) => ({ id: t.id, title: clip(t.title, BRIEF.title), priority: t.priority, skills: t.skills, files: t.files.slice(0, 5) })),
    readyTotal: ready.length,
    waiting,
    questions: questions.slice(0, BRIEF.questions),
    answers: answers.slice(0, BRIEF.questions),
    reviews: reviews.slice(0, BRIEF.ready).map((t) => ({ id: t.id, title: clip(t.title, BRIEF.title), by: t.assignee })),
    unread: Store.unread(data, actor),
    more: { holding: Math.max(0, held.length - BRIEF.held), questions: Math.max(0, questions.length - BRIEF.questions), answers: Math.max(0, answers.length - BRIEF.questions), reviews: Math.max(0, reviews.length - BRIEF.ready) },
    next: held.some((t) => t.status === 'doing') ? 'Continue the task you hold (get_context), or hand it off.'
      : ready.length ? 'Take the first task in "ready" (next_task with claim=true).'
        : data.tasks.length && counts.done === data.tasks.length ? 'Every task is done. If the goal is reached, stop.'
          : 'Nothing is ready for you: answer a question, review, or wait for a dependency.',
  };
  if (markSeen !== false) {
    // A person who only reads the brief is not thereby "on the board" (that would end agents-only mode).
    store.withLock((d) => { if (d.agents[actor] || actor !== 'you') Store.seen(d, actor).briefSeq = result.changes.latest; });
  }
  return result;
}

// ---- task templates ---------------------------------------------------------------

const words = (list, field, max, each) => {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) throw new ValidationError(`${field} must be a list of text`);
  if (list.some((x) => x.length > each)) throw new ValidationError(`an entry in ${field} is too long (max ${each})`);
  return [...new Set(list.map((x) => x.trim()).filter(Boolean))].slice(0, max);
};
const noSecrets = (text) => guard.inspect(text).text;

function cleanTemplate(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new ValidationError('a template is an object like {"criteria": ["tests pass"], "skills": ["python"], "priority": 1}');
  const known = ['description', 'priority', 'files', 'skills', 'criteria', 'review', 'reviewsRequired', 'reviewer'];
  const unknown = Object.keys(t).filter((k) => !known.includes(k));
  if (unknown.length) throw new ValidationError(`unknown template field(s): ${unknown.join(', ')}. Use ${known.join(', ')}.`);
  const out = {};
  if (t.description !== undefined && t.description !== null) {
    if (typeof t.description !== 'string' || t.description.length > 10000) throw new ValidationError('description must be text of at most 10000 characters');
    out.description = noSecrets(t.description);
  }
  if (t.priority !== undefined && t.priority !== null) {
    if (!Number.isInteger(t.priority) || t.priority < 0 || t.priority > 3) throw new ValidationError('priority must be 0 (urgent) to 3 (low)');
    out.priority = t.priority;
  }
  const files = words(t.files, 'files', 100, 500);
  if (files) out.files = [...new Set(files.map((x) => normFile(noSecrets(assertPlainPath(x)))).filter(Boolean))];
  const skills = words(t.skills, 'skills', 20, 60);
  if (skills) out.skills = [...new Set(skills.map((s) => noSecrets(s).toLowerCase()))];
  const criteria = words(t.criteria, 'criteria', 50, 500);
  if (criteria) out.criteria = criteria.map(noSecrets);
  if (t.review !== undefined && t.review !== null) {
    if (typeof t.review !== 'boolean') throw new ValidationError('review must be true or false');
    out.review = t.review;
  }
  if (t.reviewsRequired !== undefined && t.reviewsRequired !== null) {
    if (!Number.isInteger(t.reviewsRequired) || t.reviewsRequired < 1 || t.reviewsRequired > 5) throw new ValidationError('reviewsRequired must be 1 to 5');
    out.reviewsRequired = t.reviewsRequired;
  }
  if (t.reviewer !== undefined && t.reviewer !== null) {
    if (typeof t.reviewer !== 'string' || !t.reviewer.trim() || t.reviewer.length > 100) throw new ValidationError('reviewer must be a name of at most 100 characters');
    out.reviewer = noSecrets(t.reviewer.trim());
  }
  if (!Object.keys(out).length) throw new ValidationError('the template is empty: give it criteria, skills, files, priority, description or review');
  return out;
}

const templatesOf = (settings) => (settings.templates && typeof settings.templates === 'object' && !Array.isArray(settings.templates) ? settings.templates : {});

function listTemplates(store) {
  const all = templatesOf(store.getSettings());
  return { templates: Object.keys(all).sort().map((name) => ({ name, ...all[name] })) };
}

// A person decides what a "bug" or a "release" must contain; agents only use it.
// `template: null` removes the template.
function setTemplate(store, { actor, name, template } = {}) {
  actor = actorOf(actor);
  if (typeof name !== 'string' || !TEMPLATES.name.test(name)) throw new ValidationError('a template name is 1 to 40 lowercase letters, digits, - or _ (for example "bug")');
  if (isReservedKey(name)) throw new ValidationError(`"${name}" is a reserved word; pick another template name`);
  const cleaned = template === null || template === undefined ? null : cleanTemplate(template);
  return store.withLock((data) => {
    if (!Store.isHuman(data, actor)) throw new ConflictError('only a human sets task templates');
    const all = { ...templatesOf(data.settings) };
    if (cleaned === null) {
      if (!Object.hasOwn(all, name)) throw new NotFoundError(`template "${name}" not found`);
      delete all[name];
    } else {
      if (!Object.hasOwn(all, name) && Object.keys(all).length >= TEMPLATES.max) throw new ValidationError(`at most ${TEMPLATES.max} templates`);
      all[name] = cleaned;
    }
    data.settings.templates = all;
    Store.log(data, actor, cleaned === null ? 'template.removed' : 'template.set', name, cleaned ? Object.keys(cleaned).join(', ') : '');
    return { templates: Object.keys(all).sort().map((n) => ({ name: n, ...all[n] })) };
  });
}

const union = (a = [], b = []) => [...new Set([...a, ...(Array.isArray(b) ? b : [])])];

// `createTask` with an optional template: the template fills what the caller left
// out; criteria, skills and files of both are combined.
function createTask(store, { template, ...args } = {}) {
  if (template === undefined || template === null || template === '') return store.createTask(args);
  if (typeof template !== 'string') throw new ValidationError('template must be a template name');
  const all = templatesOf(store.getSettings());
  if (!Object.hasOwn(all, template)) {
    const names = Object.keys(all).sort();
    throw new NotFoundError(`template "${clip(template, 40)}" not found; ${names.length ? `templates: ${names.join(', ')}` : 'no templates are set (a human adds them: agenthaven templates set <name> ...)'}`);
  }
  const t = all[template];
  for (const list of ['criteria', 'skills', 'files']) {
    if (args[list] !== undefined && !Array.isArray(args[list])) throw new ValidationError(`${list} must be a list of text`);
  }
  const merged = { ...args };
  if (!args.description && t.description) merged.description = t.description;
  if (args.priority === undefined && t.priority !== undefined) merged.priority = t.priority;
  if (args.review === undefined && t.review !== undefined) merged.review = t.review;
  if (args.reviewsRequired === undefined && t.reviewsRequired !== undefined) merged.reviewsRequired = t.reviewsRequired;
  if (!args.reviewer && t.reviewer) merged.reviewer = t.reviewer;
  if (t.criteria || args.criteria) merged.criteria = union(t.criteria, args.criteria);
  if (t.skills || args.skills) merged.skills = union(t.skills, args.skills);
  if (t.files || args.files) merged.files = union(t.files, args.files);
  const task = store.createTask(merged);
  return { ...task, template };
}

module.exports = { pageTasks, searchTasks, brief, whyNotReady, listTemplates, setTemplate, createTask, fieldsOf, DEFAULT_FIELDS, FIELDS, PAGE, SEARCH };
