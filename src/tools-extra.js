'use strict';
// MCP tools for reservations, stale work, the archive and links, and the
// `requestId` idempotency key on every write tool. Registered from mcp.js.
const idempotency = require('./idempotency');
const reservations = require('./reservations');
const stale = require('./stale');
const archive = require('./archive');
const links = require('./links');

const str = (description) => ({ type: 'string', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const id = { id: str('Task id, e.g. task_3f9a1c2b4d5e') };
const REQUEST_ID = str('Optional idempotency key (letters, digits, . _ : -). Repeat a call with the same requestId and you get the first answer back; nothing is written twice. Use a new one for each new write.');

const EXTRA = [
  { name: 'reserve_files', description: 'Reserve files, folders or globs for a while, e.g. before a refactor that touches more than your task lists. Other agents cannot claim work on them, edit them or commit them. Ends by itself: after ttlMinutes, or sooner when the task it belongs to is done or leaves your hands. Calling it again renews it.',
    inputSchema: { type: 'object', properties: { paths: list('Files or folders, relative to the repository'), globs: list('Globs: ** spans folders, * stays in one, ? is one character, e.g. "src/api/**" or "docs/*.md"'),
      ttlMinutes: { type: 'integer', minimum: 1, maximum: reservations.LIMITS.ttlMax, description: 'How long, in minutes (default 30)' }, task: str('A task you hold; the reservation ends with it') } },
    run: (s, a, actor) => reservations.reserve(s, { actor, paths: a.paths, globs: a.globs, ttlMinutes: a.ttlMinutes, task: a.task }) },
  { name: 'release_files', description: 'End your reservations early: one by id, those of a task, those naming a path or glob, or all of them. A human or the lead may release another agent\'s reservation by id.',
    inputSchema: { type: 'object', properties: { id: str('Reservation id, e.g. res_3f9a1c2b4d5e'), task: str('Release the reservations of this task'), paths: list('Release reservations that name these paths'), globs: list('Release reservations that name these globs'), all: { type: 'boolean', description: 'Release everything you reserved' } } },
    run: (s, a, actor) => reservations.release(s, { actor, id: a.id, task: a.task, paths: a.paths, globs: a.globs, all: a.all }) },
  { name: 'list_reservations', description: 'File reservations in force: who reserved which files or globs, for which task, and how many minutes are left.',
    inputSchema: { type: 'object', properties: { mine: { type: 'boolean', description: 'Only yours' }, agent: str('Only this agent\'s') } },
    run: (s, a, actor) => reservations.list(s, { actor, mine: Boolean(a.mine), agent: a.agent }) },
  { name: 'stale_tasks', description: 'Blocked and review tasks whose holder is gone: the ones already released and escalated (with a context pack: reason, open questions, last handoff, files freed) and the ones about to go stale. For the lead and humans to decide.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    run: (s, a) => stale.staleTasks(s, { limit: a.limit }) },
  { name: 'archive_task', description: 'Move a done task off the board into the archive, to keep the board small. It can be restored. For the agent who did or created it, the lead or a human.',
    inputSchema: { type: 'object', properties: id, required: ['id'] },
    run: (s, a, actor) => archive.archiveTask(s, a.id, { actor }) },
  { name: 'restore_task', description: 'Bring an archived task back to the board.',
    inputSchema: { type: 'object', properties: id, required: ['id'] },
    run: (s, a, actor) => archive.restoreTask(s, a.id, { actor }) },
  { name: 'list_archive', description: 'Archived (finished) tasks: a summary of all of them by area, agent and cost, and a page of them, newest first. Pass query to search, or id to read one in full.',
    inputSchema: { type: 'object', properties: { query: str('Text to look for in titles, descriptions, files, skills and agents'), id: str('Read this archived task in full'),
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size (default 20)' } } },
    run: (s, a) => archive.listArchive(s, a) },
  { name: 'link_tasks', description: 'Link a task to another: discovered-from (found while working on it), duplicates, supersedes or relates-to. Links are context for the next agent; they do not block a claim (use dependsOn for order).',
    inputSchema: { type: 'object', properties: { ...id, to: str('The other task id'), type: { type: 'string', enum: links.TYPES, description: 'Default relates-to' }, remove: { type: 'boolean', description: 'Remove the link instead' } }, required: ['id', 'to'] },
    run: (s, a, actor) => links.linkTasks(s, a.id, { actor, to: a.to, type: a.type || 'relates-to', remove: Boolean(a.remove) }) },
];

// Tools that write: each takes an optional requestId.
const WRITES = ['create_task', 'claim_task', 'next_task', 'update_task', 'report_progress', 'check_criterion', 'comment_task', 'send_message', 'add_note',
  'ask_question', 'answer_question', 'handoff_task', 'submit_for_review', 'review_task', 'split_task', 'delete_task',
  'reserve_files', 'release_files', 'archive_task', 'restore_task', 'link_tasks'];

function register({ TOOLS, PROFILES, READ_ONLY, IDEMPOTENT }) {
  if (TOOLS.some((t) => t.name === 'reserve_files')) return;
  TOOLS.push(...EXTRA);
  PROFILES.code.push('reserve_files', 'release_files', 'list_reservations');
  PROFILES.plan.push('link_tasks', 'archive_task', 'list_archive');
  PROFILES.team.push('list_reservations', 'stale_tasks');
  PROFILES.lead.push('stale_tasks', 'archive_task', 'restore_task', 'list_archive', 'release_files');
  for (const name of ['list_reservations', 'stale_tasks', 'list_archive']) READ_ONLY.add(name);
  for (const name of ['release_files', 'link_tasks']) IDEMPOTENT.add(name);

  const create = TOOLS.find((t) => t.name === 'create_task');
  // Several tools share one `properties` object in mcp.js, so a schema is copied before it gains a field.
  const extend = (tool, extra) => { tool.inputSchema = { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...extra } }; };
  extend(create, { discoveredFrom: str('Task id this one was discovered from (found while working on it); shown as a link on both tasks') });

  for (const tool of TOOLS) {
    if (!WRITES.includes(tool.name)) continue;
    extend(tool, { requestId: REQUEST_ID });
    const run = tool.run;
    tool.run = (s, a = {}, actor) => {
      const { requestId, ...args } = a;
      return idempotency.once(s, { actor, tool: tool.name, requestId, args }, () => run(s, args, actor));
    };
  }
  PROFILES.all = TOOLS.map((t) => t.name);
}

module.exports = { register, EXTRA, WRITES };
