'use strict';
// Stale-work recovery. The lease only covers tasks in "doing". A task that is
// blocked or in review has no lease, so when its holder never comes back it
// used to keep its files claimed forever: weeks later an overlapping claim was
// still refused.
//
// With `settings.staleHours` (default 72, 0 = off) the reaper also looks at
// blocked and review tasks. When the task has not changed for that long and its
// holder has not been seen for that long either:
//   - blocked: the task is released (no holder). It stays blocked, with its
//     reason, so nobody is handed half-understood work by next_task.
//   - review: the author stays (the work is theirs and still needs a verdict),
//     but the files are set aside in `releasedFiles` and no longer claimed.
//     They come back when the task is done or goes back to work.
// Both are logged (`task.stale`, `task.files_released`), noted on the task and
// escalated to the lead and humans with a context pack.
const crypto = require('node:crypto');
const { Store, ACTIVE } = require('./store');

const DEFAULT_HOURS = 72;
const HOUR = 3600000;
const WAITING = ['blocked', 'review'];
const cut = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s || '');

function hoursOf(data) {
  const h = data.settings.staleHours;
  if (h === undefined || h === null) return DEFAULT_HOURS;
  return Number.isFinite(Number(h)) && Number(h) > 0 ? Number(h) : 0;
}

// When the task and its holder last showed any sign of life.
function lastSign(data, task) {
  const seen = Date.parse(data.agents[task.assignee]?.lastSeen || 0) || 0;
  return Math.max(Date.parse(task.updatedAt) || 0, seen);
}

function candidates(store, data) {
  const hours = hoursOf(data);
  if (!hours) return [];
  const t0 = store.now();
  return data.tasks.filter((t) => WAITING.includes(t.status) && t.assignee && !t.stale && t0 - lastSign(data, t) > hours * HOUR);
}

// What the lead needs to decide without opening five other things.
function pack(data, task) {
  const last = task.handoffs[task.handoffs.length - 1];
  return {
    status: task.status,
    blockedReason: task.blockedReason || null,
    holder: task.stale?.holder || task.assignee,
    holderLastSeen: data.agents[task.stale?.holder || task.assignee]?.lastSeen || null,
    reviewer: task.reviewer || null,
    approvals: task.approvals,
    verification: cut(task.verification, 500) || null,
    openQuestions: task.questions.filter((q) => !q.answer).slice(-5).map((q) => ({ id: q.id, from: q.from, to: q.to, text: cut(q.text, 300) })),
    openCriteria: task.criteria.filter((c) => !c.done).map((c) => cut(c.text, 200)).slice(0, 10),
    waitingOn: Store.depsOpen(data, task).map((d) => ({ id: d.id, title: d.title, status: d.status })),
    lastHandoff: last ? { at: last.at, from: last.from, to: last.to, summary: cut(last.summary, 300), auto: Boolean(last.auto) } : null,
    lastComments: task.comments.filter((c) => c.kind !== 'stale').slice(-3).map((c) => ({ at: c.at, actor: c.actor, body: cut(c.body, 300) })),
    progress: task.progress,
    branch: task.worktree?.branch || null,
    files: task.stale?.files || task.files,
  };
}

function restoreFiles(data, task) {
  if (!task.releasedFiles) return true;
  const files = [...new Set([...task.files, ...task.releasedFiles])];
  if (ACTIVE.includes(task.status) && task.assignee) {
    try { Store.assertFilesFree(data, task.id, task.assignee, files); } catch { return false; } // someone else works there now
  }
  task.files = files;
  delete task.releasedFiles;
  Store.log(data, 'agenthaven', 'task.files_restored', task.id, { files });
  return true;
}

function sweep(store, data) {
  const t0 = store.now();
  const at = new Date(t0).toISOString();
  // Tasks that moved on after being stale get their files back and lose the mark.
  for (const task of data.tasks) {
    if (!task.stale) continue;
    const back = task.status === 'review' && Date.parse(data.agents[task.assignee]?.lastSeen || 0) > Date.parse(task.stale.at);
    if (WAITING.includes(task.status) && !back && !(task.status === 'blocked' && task.assignee)) continue;
    if (restoreFiles(data, task)) delete task.stale;
  }
  for (const task of candidates(store, data)) {
    const holder = task.assignee;
    const idleHours = Math.round((t0 - lastSign(data, task)) / HOUR);
    const files = task.files.slice();
    const wasBlocked = task.status === 'blocked';
    const seen = data.agents[holder]?.lastSeen || 'never';
    task.stale = { at, holder, status: task.status, idleHours, files };
    const p = pack(data, task);
    let what;
    if (wasBlocked) {
      what = `Released from ${holder}: blocked for ${idleHours} h and ${holder} was last seen ${seen}. The task stays blocked${task.blockedReason ? ` (${cut(task.blockedReason, 200)})` : ''}.`;
      task.handoffs.push({ at, from: holder, to: null, summary: what, nextSteps: 'Remove the blocker, then claim it.', auto: true });
      Object.assign(task, { assignee: null, leaseUntil: null });
    } else {
      what = `In review for ${idleHours} h and its author ${holder} was last seen ${seen}. ${files.length ? 'Its files are no longer claimed.' : ''} It still needs a verdict${task.reviewer ? ` from ${task.reviewer}` : ''}.`;
      if (files.length) { task.releasedFiles = files; task.files = []; }
    }
    task.comments.push({ id: `cmt_${crypto.randomBytes(6).toString('hex')}`, at, actor: 'agenthaven', body: `Stale: ${what}`, kind: 'stale' });
    Object.assign(task, { updatedAt: at, lastActor: 'agenthaven', version: task.version + 1 });
    Store.log(data, 'agenthaven', 'task.stale', task.id, { holder, status: p.status, idleHours });
    if (files.length) Store.log(data, 'agenthaven', 'task.files_released', task.id, { files, from: holder, reason: 'stale' });
    const brief = [
      what,
      files.length ? `Files freed: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}.` : '',
      p.openQuestions.length ? `Open question: ${p.openQuestions[p.openQuestions.length - 1].text}` : '',
      p.lastHandoff && !p.lastHandoff.auto ? `Last handoff: ${p.lastHandoff.summary}` : '',
      p.openCriteria.length ? `${p.openCriteria.length} criteria open.` : '',
      wasBlocked ? 'Decide: answer or remove the blocker, reassign it, or drop it.' : 'Decide: review it, name another reviewer, or send it back.',
      'Full context: stale_tasks.',
    ].filter(Boolean).join(' ');
    if (task.escalated) Store.message(data, { from: 'agenthaven', to: 'humans', body: `"${task.title}" went stale: ${brief}`, task: task.id, kind: 'escalation' });
    else Store.escalate(data, task, brief);
  }
}

function due(store, data) {
  return candidates(store, data).length > 0 || data.tasks.some((t) => t.stale && !WAITING.includes(t.status) && !(ACTIVE.includes(t.status) && t.releasedFiles));
}

// Stale tasks that still wait for a decision, and the ones about to go stale.
function staleTasks(store, { limit = 20 } = {}) {
  const data = store.fresh();
  const hours = hoursOf(data);
  const n = Math.min(Math.max(1, Number(limit) || 20), 50);
  const t0 = store.now();
  const all = data.tasks.filter((t) => t.stale && t.status !== 'done');
  const stale = all.slice(0, n).map((t) => ({ id: t.id, title: t.title, status: t.status, holder: t.stale.holder, since: t.stale.at, idleHours: t.stale.idleHours,
    filesFreed: t.stale.files, escalated: Boolean(t.escalated), context: pack(data, t) }));
  const risk = hours ? data.tasks.filter((t) => WAITING.includes(t.status) && t.assignee && !t.stale && t0 - lastSign(data, t) > (hours * HOUR) / 2) : [];
  const atRisk = risk.slice(0, n).map((t) => {
    const idle = (t0 - lastSign(data, t)) / HOUR;
    return { id: t.id, title: t.title, status: t.status, holder: t.assignee, idleHours: Math.round(idle), staleInHours: Math.max(0, Math.round(hours - idle)), files: t.files };
  });
  return { staleHours: hours, stale, atRisk, more: Math.max(0, all.length - stale.length) + Math.max(0, risk.length - atRisk.length),
    hint: !hours ? 'Stale-work recovery is off (staleHours is 0).' : stale.length ? 'Decide each stale task: unblock or review it, reassign it, or drop it. resolve_escalation closes the escalation.' : 'Nothing is stale.' };
}

module.exports = { sweep, due, staleTasks, hoursOf, DEFAULT_HOURS };
