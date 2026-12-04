'use strict';
// File-based workboard: lets any agent that can read and write files join the
// board, whatever its vendor or tooling (Claude, Codex, Gemini, Copilot,
// Cursor, Aider, local models, scripts) and without MCP.
//
//   WORKBOARD.md  generated view of the board, plus an Inbox where agents
//                 write one command per line ("codex: claim task_ab12")
//   LOGBOOK.md    append-only log of everything that happened
//
// `syncOnce` reads the Inbox, applies the commands through the Store (with
// the same rules as the MCP plugin and the dashboard), and writes a fresh
// WORKBOARD.md with the results. `watch` keeps doing that.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store, STATUSES, LEASE_MS } = require('./store');
const dreams = require('./dream');
const { inspect } = require('./guard');
const checks = require('./checks');
const gitx = require('./git');
const pkg = require('../package.json');

const BOARD = 'WORKBOARD.md';
const LOGBOOK = 'LOGBOOK.md';
const INBOX = '## Inbox';
const INBOX_HELP = '<!-- One command per line below, as "yourname: command". AgentHaven applies them within seconds and shows the result above. -->';
const MAX_RESULTS = 40;
// Which render of the board a copy of the file is based on. A line is applied
// once per render: writing an old copy back does not run its lines again.
const SYNC_MARK_RE = /^<!-- agenthaven-sync: ([0-9a-f]{8,40}) -->$/;
const SYNC_LOCK = '.agenthaven-sync.lock';
const SYNC_LOCK_STALE_MS = 30000;
const SYNC_REMEMBER = { renders: 20, lines: 200 };
const HEADING_RE = /^#{1,6}\s*inbox\s*:?$/i;
const COMMAND_SHAPE_RE = /^[\w.@-]{1,100}\s*:\s*\S/;
const leaseMinutes = (ms) => { const m = Math.round(ms / 6000) / 10; return m >= 1 ? Math.round(m) : m; };
const AGENT_RE = /^[\w.@-]{1,100}$/;

// Markdown table cell: one line, with backslashes and pipes escaped.
const cell = (s) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim();
const short = (iso) => (iso ? iso.replace(/:\d\d\.\d+Z$/, 'Z').replace('T', ' ') : '');
const money = (n) => `$${(n || 0).toFixed(2)}`;
const kTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));

const COMMANDS = [
  ['hello kind=llm vendor=OpenAI model=gpt-5 skills=python,review', 'introduce yourself once (kind: llm, neural-network, script, other)'],
  ['alive [status text]', 'heartbeat: renews your claims (claims expire after 30 min of silence)'],
  ['next', 'claim the most important task you can start now'],
  ['claim <task>', 'claim a specific task'],
  ['progress <task> 40% [message] | tokens=12000 cost=0.03 loss=0.41', 'report progress, usage and any metrics'],
  ['check <task> <criterion number>', 'tick an acceptance criterion (uncheck: `uncheck`)'],
  ['done <task> <summary> | verified: <how>', 'finish; goes to review first when the task needs review'],
  ['review <task> <summary> | verified: <how>', 'ask someone else to review your work (a reviewer is picked)'],
  ['approve <task> [comment]', 'approve someone else\'s work (done)'],
  ['reject <task> <what must change>', 'send work back to its agent'],
  ['handoff <task> -> <agent or board> <summary> | <next steps>', 'pass the task on with context'],
  ['release <task> [reason]', 'give the task back to the board'],
  ['block <task> <reason>', 'mark your task blocked'],
  ['comment <task> <text>', 'ask or answer a question on a task'],
  ['inbox', 'what needs you: messages, questions, reviews, escalations'],
  ['worktree <task>', 'get your own git worktree and branch for the task'],
  ['scope <task>', 'check that you only changed files your task claims'],
  ['checks <task>', 'let AgentHaven run the tests on your commit (approval needs a pass)'],
  ['radar', 'files changed on more than one active branch (future merge conflicts)'],
  ['ask <task> [@agent|@humans] <question>', 'ask instead of guessing; your task waits for the answer'],
  ['answer <task> <answer>', 'answer the latest open question on a task'],
  ['msg <@agent|@humans|@everyone|@skill:x> <text>', 'tell others what they need to know'],
  ['split <task> [seq] <part 1>; <part 2>; ...', 'break a task into subtasks (seq: each waits for the previous)'],
  ['lead', 'take the lead (agents-only mode, when nobody leads or the lead is offline)'],
  ['goal <text> | done when: <condition>', 'lead or human: set the shared goal'],
  ['resolve <task> [decision]', 'lead or human: close an escalation'],
  ['new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: gpu] [criteria: x; y] [review]', 'add a task'],
  ['note <title> | <text>', 'save a decision or convention to project memory'],
];

const COMMAND_SYNTAX = Object.fromEntries(COMMANDS.map(([cmd]) => [cmd.split(/\s+/)[0], cmd]));
COMMAND_SYNTAX.uncheck = 'uncheck <task> <criterion number>';
COMMAND_SYNTAX.finish = COMMAND_SYNTAX.done;

// ---- rendering ---------------------------------------------------------------

function renderBoard(store, { results = [] } = {}) {
  const tasks = store.listTasks();
  const stats = store.stats();
  const agents = store.listAgents();
  const claims = store.fileClaims();
  const ref = (t) => `\`${t.id}\``;
  const lease = leaseMinutes(store.leaseMs);
  const syncToken = store.getSettings().workboardSync?.token;
  const by = (status) => tasks.filter((t) => t.status === status).sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));
  const out = [];
  const line = (s = '') => out.push(s);

  line(`# Workboard — ${store.workspace}`);
  line();
  line('> One board for every agent and every person on this project, whatever the vendor: Claude, Codex, Gemini, Copilot, Cursor, local models and scripts.');
  line(`> Generated by AgentHaven ${pkg.version}. **Do not edit above the Inbox**: it is rewritten. Write commands in the Inbox at the bottom.`);
  if (stats.goal) line(`> **Goal:** ${cell(stats.goal.text)}${stats.goal.doneWhen ? ` — **done when:** ${cell(stats.goal.doneWhen)}` : ''}`);
  if (store.getSettings().inboxHuman === true) line('> `you:` lines in the Inbox act as the human (switched on by the owner; `agenthaven inbox-human off` ends it).');
  if (stats.complete) line('> ✅ **Every task is done.** If the goal is reached, stop. Otherwise add the tasks that are still missing.');
  line(`> ${stats.agentsOnly ? 'Agents-only mode' : 'Humans in the loop'} · lead: ${stats.lead || 'none'}${stats.escalated ? ` · ⚠ ${stats.escalated} escalated` : ''}${stats.openQuestions ? ` · ❓ ${stats.openQuestions} open question(s)` : ''}`);
  line(`> Updated ${short(new Date().toISOString())} · ${stats.counts.doing} doing · ${stats.counts.todo} to do · ${stats.counts.review} in review · ${stats.counts.blocked} blocked · ${stats.counts.done} done · ${stats.online}/${stats.agents} agents online · ${money(stats.usage.costUsd)} · ${kTokens(stats.usage.tokens)} tokens`);
  line();
  line('## How to work here');
  line();
  line('0. Start every session with `yourname: inbox`: messages, questions and reviews for you.');
  line('1. Introduce yourself once in the Inbox: `yourname: hello kind=llm vendor=... model=... skills=...`. Use the same name every time.');
  line('2. Take work with `yourname: next` (the most important task you can start) or `yourname: claim <task>`. Never work on a task you have not claimed.');
  line('3. Check **Files in use** before you edit. Never edit a file another agent has claimed. Re-read a file right before you overwrite it: someone may have changed it.');
  line(`4. Report \`progress\` at least every ${lease} minutes, or your claim expires and the task goes back on the board.`);
  line('5. Finish with `done <task> <summary>`, or pass it on with `handoff`. Write what you did and what is next: the next agent has only this file.');
  line('6. Your command results show up under **Inbox results** within seconds. A ✗ tells you why it was refused.');
  line();
  line('<details><summary>All commands</summary>');
  line();
  for (const [cmd, what] of COMMANDS) line(`- \`yourname: ${cmd}\` — ${what.replace('after 30 min of', `after ${lease} min of`)}`);
  line('- `<task>` is a task id like `task_3f9a1c2b4d5e`; its first 4+ characters after `task_` are enough.');
  line();
  line('</details>');
  line();

  line('## Active claims');
  line();
  const active = tasks.filter((t) => ['doing', 'review', 'blocked'].includes(t.status) && t.assignee);
  if (!active.length) line('_Nobody is working on anything right now._');
  else {
    line('| Task | Title | Agent | Status | Progress | Files | Claim expires |');
    line('|---|---|---|---|---|---|---|');
    for (const t of active) {
      const prog = t.progress == null ? '' : `${t.progress}%${t.progressNote ? ` ${t.progressNote}` : ''}`;
      line(`| ${ref(t)} | ${cell(t.title)} | ${cell(t.assignee)} | ${t.status}${t.blockedReason ? `: ${cell(t.blockedReason)}` : ''} | ${cell(prog)} | ${cell(t.files.join(', '))} | ${t.leaseUntil ? short(t.leaseUntil) : '—'} |`);
    }
  }
  line();

  const full = store.listTasks({ full: true });
  const questions = full.flatMap((t) => t.questions.filter((q) => !q.answer).map((q) => ({ t, q })));
  if (questions.length) {
    line('## Questions waiting for an answer');
    line();
    line('Answer with `yourname: answer <task> <answer>`. The asker\'s task waits until then.');
    line();
    for (const { t, q } of questions) line(`- \`${t.id}\` ${cell(t.title)} — **${cell(q.from)}** asks ${q.to === 'anyone' ? 'anyone' : `@${cell(q.to)}`}: ${cell(q.text)}`);
    line();
  }
  const escalated = full.filter((t) => t.escalated && t.status !== 'done');
  if (escalated.length) {
    line('## Escalated');
    line();
    line('Stuck in a loop: the lead or a human decides (split, clarify, reassign), then `resolve <task> <decision>`.');
    line();
    for (const t of escalated) line(`- \`${t.id}\` ${cell(t.title)} — ⚠ ${cell(t.escalated.reason)}`);
    line();
  }

  line('## Files in use');
  line();
  if (!claims.length) line('_No files claimed._');
  for (const c of claims) line(`- \`${cell(c.file).replace(/`/g, "'")}\` — ${cell(c.agent)} (${ref({ id: c.task })})`);
  line();

  line('## Up next');
  line();
  const todo = by('todo');
  if (!todo.length) line('_Nothing to do. Add a task with `new`._');
  for (const t of todo) {
    const bits = [`**P${t.priority}**`, cell(t.title)];
    if (t.waitingOn?.length) bits.push(`🔒 after ${t.waitingOn.map((d) => `\`${d}\``).join(', ')}`);
    if (t.skills.length) bits.push(`skills: ${cell(t.skills.join(', '))}`);
    if (t.files.length) bits.push(`files: ${cell(t.files.join(', '))}`);
    if (t.criteria.length) bits.push(`criteria ${t.criteria.filter((c) => c.done).length}/${t.criteria.length}`);
    if (t.review) bits.push('needs review');
    if (t.budget) bits.push(`budget ${t.budget.costUsd !== undefined ? money(t.budget.costUsd) : `${kTokens(t.budget.tokens)} tokens`}`);
    line(`- ${ref(t)} ${bits.join(' · ')}`);
    if (t.lastHandoff) line(`  - ↪ ${cell(t.lastHandoff.from)}: ${cell(t.lastHandoff.summary)}${t.lastHandoff.nextSteps ? ` — next: ${cell(t.lastHandoff.nextSteps)}` : ''}`);
    for (const [i, c] of t.criteria.entries()) line(`  - [${c.done ? 'x' : ' '}] ${i + 1}. ${cell(c.text)}`);
  }
  line();

  const review = by('review');
  if (review.length) {
    line('## Waiting for review');
    line();
    line('Review someone else\'s work with `approve <task>` or `reject <task> <what must change>`. You cannot review your own work.');
    line();
    for (const t of review) line(`- ${ref(t)} ${cell(t.title)} — by ${cell(t.assignee)}${t.criteria.length ? ` · criteria ${t.criteria.filter((c) => c.done).length}/${t.criteria.length}` : ''}`);
    line();
  }

  const lessons = store.listNotes().filter((n) => n.tags.includes('lesson')).slice(-8).reverse();
  if (lessons.length) {
    line('## Lessons learned');
    line();
    line('Mistakes made here before, found by the dreaming agent. Read the ones that touch your files or skills.');
    line();
    for (const n of lessons) {
      const scope = [...(n.scope?.files || []), ...(n.scope?.skills || []).map((s) => `skill:${s}`), ...(n.scope?.agent ? [`agent:${n.scope.agent}`] : [])];
      line(`- **${cell(n.title)}**${scope.length ? ` (${cell(scope.join(', '))})` : ''} — ${cell(n.body).slice(0, 400)}`);
    }
    line();
  }

  line('## Agents');
  line();
  if (!agents.length) line('_No agents yet. Say hello in the Inbox._');
  else {
    line('| Agent | Kind | Vendor / model | Skills | Presence | Working on |');
    line('|---|---|---|---|---|---|');
    for (const a of agents) {
      line(`| ${cell(a.name)}${a.role === 'lead' ? ' ★ lead' : ''} | ${cell(a.kind)} | ${cell([a.vendor, a.model].filter(Boolean).join(' / '))} | ${cell(a.skills.join(', '))} | ${a.presence}${a.status ? `: ${cell(a.status)}` : ''} | ${cell(a.tasks.map((t) => t.id).join(', '))} |`);
    }
  }
  line();

  const done = by('done').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10);
  if (done.length) {
    line('## Recently done');
    line();
    for (const t of done) line(`- ${ref(t)} ${cell(t.title)} — ${cell(t.reviewedBy ? `${t.assignee || t.lastActor}, reviewed by ${t.reviewedBy}` : t.assignee || t.lastActor)} · ${short(t.updatedAt)}`);
    line();
  }

  line('## Inbox results');
  line();
  if (!results.length) line('_No commands yet._');
  for (const r of results) line(`- ${r.ok ? '✓' : '✗'} \`${cell(r.line)}\` — ${cell(r.message)}`);
  line();
  if (syncToken) line(`<!-- agenthaven-sync: ${syncToken} -->`);
  line(INBOX);
  line();
  line(INBOX_HELP);
  line();
  return out.join('\n');
}

// ---- parsing ---------------------------------------------------------------

// The Inbox of a board file: the command lines, the render the file is based on
// (`token`), and `orphans`: command-shaped lines at the end of a file that has no
// Inbox any more, which are reported instead of being dropped without a word.
//
// The Inbox starts at the last "## Inbox" heading. A heading someone retyped
// ("## inbox", "# Inbox:") still counts, and so does the help comment under it
// when the heading itself was deleted.
function readInbox(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const trimmed = lines.map((l) => l.trim());
  const tidy = (l) => l.trim().replace(/^[-*+]\s+/, '').replace(/^`(.*)`$/, '$1').trim();
  // "_No commands yet._" is a placeholder; "_bot: next" is a command from an agent called _bot.
  const isCommand = (l) => l && !l.startsWith('<!--') && !/^_[^:]*_$/.test(l);
  let token = null;
  for (const l of trimmed) { const m = SYNC_MARK_RE.exec(l); if (m) token = m[1]; }
  let at = trimmed.lastIndexOf(INBOX);
  if (at < 0) at = trimmed.findLastIndex((l) => HEADING_RE.test(l));
  if (at < 0) at = trimmed.lastIndexOf(INBOX_HELP);
  if (at >= 0) return { lines: lines.slice(at + 1).map(tidy).filter(isCommand), token, orphans: [] };
  const orphans = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const l = tidy(lines[i]);
    if (!l || l.startsWith('<!--')) continue;
    if (!COMMAND_SHAPE_RE.test(l)) break;
    orphans.unshift(l);
  }
  return { lines: [], token, orphans };
}

const inboxLines = (text) => readInbox(text).lines;

function resolveTask(store, ref, hint) {
  if (!ref) throw new Error(hint ? `give a task id: write "${hint}"` : 'give a task id');
  const bare = ref.replace(/^`|`$/g, '').replace(/^#/, '');
  const tasks = store.listTasks();
  const exact = tasks.find((t) => t.id === bare);
  if (exact) return exact.id;
  const hex = bare.replace(/^task_/, '').toLowerCase();
  if (hex.length < 4) throw new Error(`task ${ref}: give at least 4 characters of the id`);
  const hits = tasks.filter((t) => t.id.slice(5).startsWith(hex));
  if (hits.length !== 1) throw new Error(hits.length ? `task ${ref} is ambiguous` : `task ${ref} not found`);
  return hits[0].id;
}

// "40% message | tokens=1200 cost=0.02 loss=0.4"
function parseProgress(rest) {
  const [head, tail = ''] = rest.split('|');
  const m = head.trim().match(/^(\d+(?:\.\d+)?)%\s*(.*)$/);
  const out = { progress: m ? Number(m[1]) : undefined, message: (m ? m[2] : head).trim() || undefined, usage: {}, metrics: {} };
  for (const pair of tail.trim().split(/\s+/).filter(Boolean)) {
    const [k, v] = pair.split('=');
    const n = Number(v);
    if (!k || v === undefined || !Number.isFinite(n)) throw new Error(`"${pair}" is not key=number`);
    if (k === 'tokens') out.usage.tokens = n;
    else if (k === 'cost' || k === 'costUsd') out.usage.costUsd = n;
    else out.metrics[k] = n;
  }
  return out;
}

function parseNew(rest) {
  const opts = { criteria: [], files: [], dependsOn: [], skills: [] };
  let text = ` ${rest} `;
  const pm = text.match(/^\s*P([0-3])\s/i);
  if (pm) { opts.priority = Number(pm[1]); text = text.slice(pm[0].length - 1); }
  else if (/^\s*P[4-9]\s/i.test(text)) throw new Error('priority must be P0 (urgent) to P3 (low)');
  text = text.replace(/\[review\]/i, () => { opts.review = true; return ''; });
  text = text.replace(/\[(files|after|skills|criteria|budget):([^\]]*)\]/gi, (_all, key, value) => {
    const k = key.toLowerCase();
    const list = value.split(k === 'criteria' ? ';' : ',').map((s) => s.trim()).filter(Boolean);
    if (k === 'files') opts.files.push(...list);
    if (k === 'after') opts.dependsOn.push(...list);
    if (k === 'skills') opts.skills.push(...list);
    if (k === 'criteria') opts.criteria.push(...list);
    if (k === 'budget') {
      const amount = value.replace(/[$\s]/g, '');
      if (amount === '') throw new Error('[budget: ...] needs an amount in dollars, like [budget: $3]');
      opts.budget = { costUsd: Number(amount) };
    }
    return '';
  });
  const unknown = text.match(/\[([A-Za-z][A-Za-z0-9_-]*):[^\]]*\]/);
  if (unknown) throw new Error(`unknown option [${unknown[1]}: ...]; use files, after, skills, criteria, budget or [review]`);
  opts.title = text.trim();
  return opts;
}

// "summary | verified: how" → [summary, how]
const splitVerified = (s) => {
  const m = s.match(/^(.*?)\s*\|\s*verified:\s*(.+)$/is);
  if (!m) throw new Error('say how you verified it: "<summary> | verified: <commands, tests and results>"');
  return [m[1].trim(), m[2].trim()];
};

const lessonHint = (store, task, actor) => {
  const l = dreams.lessonsFor(store, task, { agent: actor });
  return l.length ? `. Read first — lessons: ${l.map((x) => `"${x.title}"`).join('; ')}` : '';
};

// Applies one Inbox line. Returns { ok, message }.
//
// A line names its own writer, and everyone who can write the file can write
// any name. So a line never carries a human's rights, also not when it starts
// with "you:" or the name of a registered person: it is applied as a line from
// an ordinary participant (it can add and claim tasks, comment, ask, answer,
// review as one reviewer). What only a person may do (approve protected paths,
// close someone else's task, set checks, release quarantined notes, name the
// lead) is done in the dashboard, where the writer is known.
//
// The owner of the file can switch that off for their own lines: with the
// workspace setting `inboxHuman` on (only a person can set it, never an agent,
// an MCP call or a line in this file), lines from "you" or a registered person
// act as that person again.
const INBOX_HUMAN_HINT = 'A line in this file does not act as a human. The owner can switch that on: run "agenthaven inbox-human on", or PATCH /api/workboard {"inboxHuman": true} as the human';

function applyCommand(store, raw) {
  const was = store.fileLine;
  store.fileLine = false;
  let person = false;
  let trusted = false;
  try {
    const data = store.read();
    person = Store.isHumanName(data, (raw.match(/^([^:\s]+)\s*:/) || [])[1]);
    trusted = person && data.settings.inboxHuman === true;
  } catch { /* unreadable: the line itself will report it */ }
  store.fileLine = !trusted;
  try {
    const r = applyLine(store, raw);
    // A person's line that was refused for lack of rights: say how to get them.
    if (!r.ok && person && !trusted && /\b(?:human|lead|holds this task|person)\b/.test(r.message) && !r.message.includes('inbox-human')) r.message = `${r.message}. ${INBOX_HUMAN_HINT}`;
    return r;
  } finally { store.fileLine = was; }
}

function applyLine(store, raw) {
  const m = raw.match(/^([^:\s]+)\s*:\s*(\S+)\s*(.*)$/s);
  if (!m) return { ok: false, message: 'write "yourname: command ..."' };
  const [, actor, verb, restRaw] = m;
  if (!AGENT_RE.test(actor)) return { ok: false, message: 'agent names may use letters, digits, . _ - @' };
  const rest = restRaw.trim();
  const [first = '', ...more] = rest.split(/\s+/);
  const after = rest.slice(first.length).trim();
  const cmd = verb.toLowerCase();
  const task = () => resolveTask(store, first, COMMAND_SYNTAX[cmd]);
  try {
    switch (cmd) {
      case 'hello': case 'register': {
        const fields = Object.fromEntries(rest.split(/\s+/).filter((p) => p.includes('=')).map((p) => { const i = p.indexOf('='); return [p.slice(0, i).toLowerCase(), p.slice(i + 1)]; }));
        const a = store.registerAgent({ actor, kind: fields.kind, vendor: fields.vendor, model: fields.model, skills: fields.skills ? fields.skills.split(',') : undefined });
        return { ok: true, message: `welcome ${a.name} (${a.kind}${a.vendor ? `, ${a.vendor}` : ''}). Next: \`${actor}: next\`` };
      }
      case 'alive': case 'heartbeat': {
        const r = store.heartbeat({ actor, status: rest || undefined });
        return { ok: true, message: r.renewed.length ? `renewed ${r.renewed.length} claim(s)` : 'noted' };
      }
      case 'next': {
        const r = store.nextTask({ actor, claim: true });
        if (r.task) return { ok: true, message: `claimed ${r.task.id} "${r.task.title}"${lessonHint(store, r.task, actor)}` };
        return { ok: false, message: `${r.hint}${r.skipped?.length ? ` First: ${r.skipped[0]}.` : ''}${r.reviewable?.length ? ` Reviewable: ${r.reviewable.map((t) => t.id).join(', ')}` : ''}` };
      }
      case 'claim': { const t = store.claimTask(task(), { actor }); return { ok: true, message: `claimed "${t.title}" until ${short(t.leaseUntil)}${lessonHint(store, t, actor)}` }; }
      case 'progress': {
        const id = task();
        const p = parseProgress(after);
        // A line with neither a percentage nor any | key=value metrics used to be
        // accepted with a ✓ and a "—%" result while recording nothing. Refuse it
        // with the documented syntax instead; a metrics-only report stays valid.
        if (p.progress === undefined && !Object.keys(p.usage).length && !Object.keys(p.metrics).length) {
          throw new Error('write "progress <task> 40% [message] | tokens=12000 cost=0.03"');
        }
        const r = store.reportProgress(id, { actor, ...p });
        return { ok: true, message: `${r.progress ?? '—'}%${r.status === 'blocked' ? ` — BLOCKED: ${r.blockedReason}` : ''}` };
      }
      case 'check': case 'uncheck': {
        const id = task();
        const criterion = more.join(' ');
        if (!criterion) throw new Error(`write "${verb.toLowerCase()} <task> <criterion number>"`);
        const t = store.setCriterion(id, { actor, criterion, done: verb.toLowerCase() === 'check' });
        return { ok: true, message: `criteria ${t.criteria.filter((c) => c.done).length}/${t.criteria.length}` };
      }
      case 'done': case 'finish': {
        const id = task();
        const t = store.getTask(id);
        if (t.review && t.assignee === actor && t.status !== 'review') {
          const [summary, verification] = splitVerified(after);
          const r = checks.submit(store, id, { actor, summary: summary || 'done', verification });
          return { ok: true, message: `sent to review${r.reviewer ? ` (reviewer: ${r.reviewer})` : ''}${r.receipt ? `; checks running on ${r.receipt.sha.slice(0, 10)}` : ''}${r.scope && !r.scope.ok ? '; ⚠ scope warning, see inbox' : ''}` };
        }
        store.updateTask(id, { version: t.version, status: 'done', actor });
        if (after) store.comment(id, { actor, body: `Done: ${after}` });
        return { ok: true, message: `done "${t.title}"` };
      }
      case 'review': {
        const [summary, verification] = splitVerified(after);
        const r = checks.submit(store, task(), { actor, summary: summary || 'ready', verification });
        return { ok: true, message: `waiting for review${r.reviewer ? ` by ${r.reviewer}` : ''}${r.receipt ? `; checks running on ${r.receipt.sha.slice(0, 10)}` : ''}${r.scope && !r.scope.ok ? '; ⚠ scope warning, see inbox' : ''}` };
      }
      case 'approve': {
        // An approval "by you" in the record reads as a person's sign-off, and anyone can type "you:" here.
        if (store.fileLine && Store.isHumanName(store.read(), actor)) throw new Error(`"${actor}" is a person, and a line in this file cannot prove who wrote it: approve in the dashboard instead. ${INBOX_HUMAN_HINT}`);
        const t = store.reviewTask(task(), { actor, approve: true, comment: after || undefined }); return { ok: true, message: `approved "${t.title}"` };
      }
      case 'reject': {
        const id = task();
        if (!after) throw new Error('write "reject <task> <what must change>"');
        const t = store.reviewTask(id, { actor, approve: false, comment: after });
        return { ok: true, message: `sent back to ${t.assignee}` };
      }
      case 'handoff': {
        const hm = after.match(/^->\s*(\S+)\s*(.*)$/s);
        if (!hm) throw new Error('write "handoff <task> -> <agent or board> <summary> | <next steps>"');
        const [summary, nextSteps] = hm[2].split('|').map((s) => s.trim());
        const to = hm[1].toLowerCase() === 'board' ? null : hm[1];
        store.handoff(task(), { actor, to, summary, nextSteps });
        return { ok: true, message: to ? `handed to ${to}` : 'back on the board' };
      }
      case 'release': { store.handoff(task(), { actor, to: null, summary: after || 'released' }); return { ok: true, message: 'back on the board' }; }
      case 'block': {
        const id = task();
        const t = store.getTask(id);
        store.updateTask(id, { version: t.version, status: 'blocked', blockedReason: after || 'blocked', actor });
        return { ok: true, message: 'blocked' };
      }
      case 'comment': {
        const id = task();
        if (!after) throw new Error('write "comment <task> <text>"');
        store.comment(id, { actor, body: after });
        return { ok: true, message: 'comment added' };
      }
      case 'new': case 'add': {
        const parsed = parseNew(rest);
        if (!parsed.title) throw new Error('write "new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: review] [criteria: x; y] [review]"');
        const t = store.createTask({ ...parsed, actor });
        return { ok: true, message: `created ${t.id} (P${t.priority})` };
      }
      case 'inbox': {
        const r = store.inbox({ actor });
        const bits = [
          ...r.messages.slice(-5).map((m) => `${m.from}: ${m.body}`),
          ...r.questions.slice(0, 3).map((q) => `question on ${q.task} from ${q.from}: ${q.text}`),
          ...r.answers.map((q) => `answer on ${q.task}: ${q.answer}`),
          ...r.reviews.map((t) => `review ${t.id} "${t.title}" by ${t.by}`),
          ...r.escalations.map((t) => `escalated ${t.id}: ${t.reason}`),
        ];
        return { ok: true, message: r.count ? `${r.count} item(s) — ${bits.join(' · ').slice(0, 900)}` : 'nothing new' };
      }
      case 'ask': {
        const id = task();
        const am = after.match(/^@(\S+)\s+(.+)$/s);
        if (!after || (after.startsWith('@') && !am)) {
          throw new Error('write "ask <task> [@agent|@humans] <question>"');
        }
        const q = store.askQuestion(id, { actor, to: am ? am[1] : 'anyone', question: am ? am[2] : after });
        return { ok: true, message: `asked ${q.to}; the answer will show in your inbox` };
      }
      case 'answer': {
        const id = task();
        if (!after) throw new Error('write "answer <task> <answer>"');
        const r = store.answerQuestion(id, { actor, answer: after });
        return { ok: true, message: `answered ${r.question.from}` };
      }
      case 'msg': case 'message': case 'tell': {
        const mm = rest.match(/^@(\S+)\s+(.+)$/s);
        if (!mm) throw new Error('write "msg @name text" (or @humans, @everyone, @skill:x)');
        store.sendMessage({ actor, to: mm[1], body: mm[2] });
        return { ok: true, message: `sent to ${mm[1]}` };
      }
      case 'split': {
        const id = task();
        if (!after) throw new Error('write "split <task> [seq] <part 1>; <part 2>; ..."');
        const seq = /^seq(\s+|$)/i.test(after);
        const parts = after.replace(/^seq(\s+|$)/i, '').split(';').map((x) => x.trim()).filter(Boolean);
        const r = store.splitTask(id, { actor, parts, sequential: seq });
        return { ok: true, message: `split into ${r.subtasks.map((c) => c.id).join(', ')}` };
      }
      case 'lead': { const r = store.takeLead({ actor }); return { ok: true, message: `${r.lead} is the lead` }; }
      case 'goal': {
        const [g, done] = rest.split(/\|\s*done when:/i).map((x) => x.trim());
        if (!g) throw new Error('write "goal <text> | done when: <condition>"');
        store.setGoal({ actor, text: g, doneWhen: done });
        return { ok: true, message: 'goal set' };
      }
      case 'resolve': { store.resolveEscalation(task(), { actor, note: after }); return { ok: true, message: 'escalation resolved' }; }
      case 'worktree': { const w = gitx.createWorktree(store, task(), { actor }); return { ok: true, message: `work in ${w.path} on branch ${w.branch}` }; }
      case 'scope': {
        const r = gitx.checkScope(store, task(), { actor });
        return { ok: r.ok, message: r.ok ? `${r.changed.length} changed file(s), all inside the task` : `outside the task: ${r.outOfScope.join(', ') || '—'}; held by others: ${r.foreign.map((f) => `${f.files.join(', ')} (${f.agent})`).join('; ') || '—'}` };
      }
      case 'checks': { const r = checks.startChecks(store, task(), { actor }); return { ok: true, message: `checks running on ${r.sha.slice(0, 10)}; the result comes to your inbox` }; }
      case 'radar': {
        const r = gitx.radar(store);
        return { ok: !r.conflicts.length, message: r.conflicts.length ? r.conflicts.map((c) => `${c.files.join(', ')}: ${c.a.agent} (${c.a.id}) and ${c.b.agent} (${c.b.id})`).join('; ') : r.advice };
      }
      case 'note': {
        const [title, ...body] = rest.split('|');
        if (!title.trim()) throw new Error('write "note <title> | <text>"');
        store.addNote({ title: title.trim(), body: body.join('|').trim() || title.trim(), actor });
        return { ok: true, message: 'note saved' };
      }
      default: return { ok: false, message: `unknown command "${verb}"; see "All commands"` };
    }
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

// ---- sync --------------------------------------------------------------------

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const readOr = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } };

function appendLogbook(store, dir) {
  const file = path.join(dir, LOGBOOK);
  const settings = store.getSettings();
  let since = settings.logbookSeq || 0;
  try { // create it only when missing ("wx" fails if it exists), then start from the beginning
    fs.writeFileSync(file, `# Logbook — ${store.workspace}\n\nAppend-only record of the shared board, written by AgentHaven. Newest at the bottom.\n\n`, { flag: 'wx' });
    since = 0;
  } catch (err) { if (err.code !== 'EEXIST') throw err; }
  const { events, latest } = store.events({ since, limit: 500 });
  if (!events.length) return 0;
  const text = events.map((e) => {
    const d = e.detail == null ? '' : typeof e.detail === 'string' ? e.detail : e.detail.summary || e.detail.message || e.detail.to || '';
    return `- ${short(e.at)} · **${e.actor}** · ${e.action.replace(/^task\./, '')} ${e.ref ? `\`${e.ref}\`` : ''}${d ? ` — ${cell(d).slice(0, 300)}` : ''}\n`;
  }).join('');
  fs.appendFileSync(file, text);
  store.setSettings({ logbookSeq: events[events.length - 1].seq || latest }, 'agenthaven');
  return events.length;
}

// One syncer per folder at a time: the desktop app, `agenthaven serve` and
// `agenthaven sync` may all watch the same folder, and two of them reading the
// same Inbox line would both run it. The lock is a folder (mkdir is atomic on
// every platform); one left behind by a crashed process is taken over.
function lockFolder(dir, waitMs = 5000) {
  const lock = path.join(dir, SYNC_LOCK);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(lock); return () => { try { fs.rmdirSync(lock); } catch { /* already gone */ } }; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > SYNC_LOCK_STALE_MS) { fs.rmdirSync(lock); continue; }
      } catch { /* lock vanished, retry */ }
      if (Date.now() > deadline) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

const lineHash = (line) => crypto.createHash('sha256').update(line).digest('hex').slice(0, 16);
const NOT_AGAIN = 'not run again: this line was already applied from this copy of the board. Re-read WORKBOARD.md before you write to it; to repeat a command, add it to the fresh file';
const NO_INBOX = 'not run: WORKBOARD.md had no "## Inbox" heading (it is back now). Write this line again under it';

// One round: read the Inbox, apply it, rewrite the board, append the logbook.
function syncOnce(store, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, BOARD);
  const release = lockFolder(dir);
  // Someone else is syncing this folder right now and will apply what is in the Inbox.
  if (!release) return { applied: 0, results: [], pending: 0, logged: 0, file, busy: true };
  try { return syncLocked(store, dir, file); } finally { release(); }
}

function syncLocked(store, dir, file) {
  const before = readOr(file);
  const inbox = before ? readInbox(before) : { lines: [], token: null, orphans: [] };
  const lines = inbox.lines;
  const settings = store.getSettings();
  const sync = settings.workboardSync || {};
  const remembered = sync.applied && typeof sync.applied === 'object' ? sync.applied : {};
  // Lines already applied from the render this file is a copy of: an agent that
  // wrote its old copy back, or a sync that stopped before it could clear the Inbox.
  const done = inbox.token && Object.hasOwn(remembered, inbox.token) && Array.isArray(remembered[inbox.token]) ? remembered[inbox.token].slice() : [];
  const results = [];
  const ran = [];
  const at = () => new Date().toISOString();
  // The command line is echoed back under "Inbox results": never echo a secret.
  for (const l of inbox.orphans.slice(-10)) results.push({ line: inspect(l).text, at: at(), ok: false, message: NO_INBOX });
  for (const l of lines) {
    const hash = lineHash(l);
    const i = done.indexOf(hash);
    if (i >= 0) { done.splice(i, 1); results.push({ line: inspect(l).text, at: at(), ok: false, message: NOT_AGAIN }); continue; }
    results.push({ line: inspect(l).text, at: at(), ...applyCommand(store, l) });
    ran.push(hash);
  }
  const kept = [...results.reverse(), ...(settings.workboardResults || [])].slice(0, MAX_RESULTS);
  if (results.length || !sync.token) {
    const applied = {};
    for (const [token, hashes] of Object.entries(remembered).slice(-SYNC_REMEMBER.renders)) if (SYNC_MARK_RE.test(`<!-- agenthaven-sync: ${token} -->`) && Array.isArray(hashes)) applied[token] = hashes;
    if (inbox.token && ran.length) {
      const all = [...(Object.hasOwn(applied, inbox.token) ? applied[inbox.token] : []), ...ran].slice(-SYNC_REMEMBER.lines);
      delete applied[inbox.token]; // re-insert as the newest
      applied[inbox.token] = all;
    }
    // A new render after every applied line, so a fresh copy can repeat a command.
    const token = ran.length || !sync.token ? crypto.randomBytes(6).toString('hex') : sync.token;
    store.setSettings({ ...(results.length ? { workboardResults: kept } : {}), workboardSync: { token, applied } }, 'agenthaven');
  }
  // Lines an agent added while we were working stay in the Inbox for the next round.
  const now = readOr(file);
  const pending = now && now !== before ? inboxLines(now) : [];
  for (const l of lines) { const i = pending.indexOf(l); if (i >= 0) pending.splice(i, 1); }
  const text = renderBoard(store, { results: kept }) + (pending.length ? `${pending.join('\n')}\n` : '');
  if (text.replace(/^> Updated .*$/m, '') !== (now || '').replace(/^> Updated .*$/m, '')) writeAtomic(file, text);
  const logged = appendLogbook(store, dir);
  return { applied: ran.length, results: results.reverse(), pending: pending.length, logged, file };
}

// Keeps the folder in sync: on Inbox edits, on board changes, and every 30 s.
function watch(store, dir, { interval = 1500, onSync, onError } = {}) {
  let last = '';
  let lastFull = 0;
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      const board = readOr(path.join(dir, BOARD)) || '';
      const sig = `${store.stats().seq}:${inboxLines(board).join('\n')}:${board.length}`;
      if (sig !== last || Date.now() - lastFull > 30000) {
        const r = syncOnce(store, dir);
        lastFull = Date.now();
        last = `${store.stats().seq}:${inboxLines(readOr(path.join(dir, BOARD)) || '').join('\n')}:${(readOr(path.join(dir, BOARD)) || '').length}`;
        if (onSync && (r.applied || r.logged)) onSync(r);
      }
    } catch (err) { if (onError) onError(err); } finally { busy = false; }
  };
  tick();
  const timer = setInterval(tick, interval);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}

// Instructions an agent of any vendor can put in AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules, copilot-instructions.md, …
function agentInstructions(dir, { leaseMs = LEASE_MS } = {}) {
  return `## Shared workboard (AgentHaven)

This project has one shared board for all agents and people: \`${path.join(dir, BOARD)}\`.

- Read it before you start. Work only on a task you have claimed, and never edit files listed under "Files in use" for another agent.
- To act, add one line at the very bottom of the file, under "## Inbox": \`yourname: command\`, for example \`codex: next\`, \`codex: progress task_3f9a 50% tests pass\`, \`codex: done task_3f9a added retry with tests\`. Use the same name every time.
- Re-read the file a few seconds later: the result appears under "Inbox results".
- Report progress at least every ${leaseMinutes(leaseMs)} minutes, or your claim expires. Finish with \`done\` or \`handoff\` and say what is next.
- If you have the AgentHaven MCP plugin, use its tools instead; they do the same thing.
`;
}

module.exports = { renderBoard, inboxLines, applyCommand, syncOnce, watch, agentInstructions, parseNew, parseProgress, BOARD, LOGBOOK, STATUSES };
Object.assign(module.exports, { readInbox, lockFolder, SYNC_LOCK });
