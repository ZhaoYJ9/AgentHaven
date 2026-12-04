'use strict';
// The commands a shell-only agent (or a person) uses instead of MCP:
//   agenthaven task list|ready|show|search|create|claim|next|progress|check|uncheck|comment|done|release
//   agenthaven brief | doctor | export | import | templates
// They call the same Store methods as the MCP tools, so ownership, leases,
// dependencies, file claims, review rules and Guard apply unchanged. `--json`
// prints one JSON value on stdout (errors: one JSON object on stderr).
//
// Exit codes: 0 done, 1 unexpected error (and `doctor` with problems left),
// 2 wrong usage or invalid input, 3 not found, 4 refused by a board rule
// (held by someone else, dependency open, criteria open, version conflict).
const fs = require('node:fs');
const path = require('node:path');
const { Store, defaultDataDir, ValidationError, NotFoundError } = require('./store');
const board = require('./board');

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, NOT_FOUND: 3, REFUSED: 4 };
const CODES = { INVALID: EXIT.USAGE, NOT_FOUND: EXIT.NOT_FOUND, CONFLICT: EXIT.REFUSED };
const COMMANDS = ['task', 'brief', 'doctor', 'export', 'import', 'templates'];
const AGENT_RE = /^[\w.@#-]{1,100}$/;

const VALUE_FLAGS = new Set(['workspace', 'agent', 'status', 'assignee', 'limit', 'cursor', 'fields', 'description', 'priority', 'files', 'skills', 'criteria',
  'depends-on', 'parent', 'template', 'reviewer', 'percent', 'message', 'tokens', 'cost', 'summary', 'verification', 'format', 'out']);
const SWITCH_FLAGS = new Set(['json', 'help', 'ready', 'not-ready', 'review', 'claim', 'fix', 'merge', 'replace', 'dry-run', 'peek', 'remove']);

const HELP = `Work on the board from a shell (no MCP needed). The same rules, leases and Guard apply.

  agenthaven task list    [--status s] [--assignee name] [--ready | --not-ready] [--limit n] [--cursor c] [--fields a,b]
  agenthaven task ready                                      the tasks you can start now, most important first
  agenthaven task show <task>                                one task in full, with the lessons that apply
  agenthaven task search <words> [--status s] [--limit n]    search titles, descriptions, comments, handoffs and notes
  agenthaven task create <title> [--template name] [--description text] [--priority 0-3] [--files a,b] [--skills a,b]
                          [--criteria "x; y"] [--depends-on id,id] [--parent id] [--review] [--reviewer name]
  agenthaven task claim <task>                               claim it (30 minutes, renewed by every progress report)
  agenthaven task next [--claim]                             the most important task you can start; --claim takes it
  agenthaven task progress <task> [--percent n] [--message text] [--tokens n] [--cost usd]
  agenthaven task check <task> <criterion>                   tick a criterion (its number, id or text); uncheck undoes it
  agenthaven task comment <task> <text>
  agenthaven task done <task> [--summary text] [--verification text] [--reviewer name]
                                                             close it; a task that needs review is submitted for review
  agenthaven task release <task> [--summary text]            put your task back on the board
  agenthaven brief        [--peek]                           what changed since your last session, what you hold, what is ready
  agenthaven doctor       [--fix]                            check the workspace and the install; --fix repairs what is safe
  agenthaven export       [--format json|jsonl|markdown] [--out file]
  agenthaven import <file> [--merge | --replace] [--dry-run]  read a json or jsonl export back (validated, Guard applied)
  agenthaven templates    [set <name> [--description ..] [--priority n] [--files ..] [--skills ..] [--criteria ..] [--review]]
                          [remove <name>]                    task templates (a person sets them; agents use --template)

Every command takes --agent <name> (who you are; or AGENTHAVEN_AGENT), --workspace <name> and --json.
<task> is a task id; the first 4 or more characters after "task_" are enough.
Exit codes: 0 done, 1 error (doctor: problems left), 2 wrong usage, 3 not found, 4 refused by a board rule.`;

class UsageError extends ValidationError {}

function parse(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (!a.startsWith('--') || a === '--') { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (SWITCH_FLAGS.has(name)) {
      if (eq > 0) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      let value;
      if (eq > 0) value = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { value = argv[i + 1]; i += 1; }
      else throw new UsageError(`--${name} needs a value`);
      (flags[name] ||= []).push(value);
    } else throw new UsageError(`unknown option --${name}; run "agenthaven task --help" for the options`);
  }
  return { flags, positional };
}

function run(cmd, argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, dataDir } = {}) {
  let json = argv.includes('--json');
  const print = (value, text) => stdout.write(`${json ? JSON.stringify(value) : text(value)}\n`);
  try {
    const { flags, positional } = parse(argv);
    json = Boolean(flags.json);
    if (flags.help) { stdout.write(`${HELP}\n`); return EXIT.OK; }
    const one = (name) => (flags[name] ? flags[name][flags[name].length - 1] : undefined);
    const many = (name, sep) => (flags[name] ? flags[name].flatMap((v) => v.split(sep)).map((v) => v.trim()).filter(Boolean) : undefined);
    const number = (name) => {
      const v = one(name);
      if (v === undefined) return undefined;
      if (!/^\d+(\.\d+)?$/.test(v)) throw new UsageError(`--${name} must be a number, got "${v}"`);
      return Number(v);
    };
    const workspace = one('workspace') ?? env.AGENTHAVEN_WORKSPACE ?? 'default';
    const dir = dataDir || defaultDataDir();
    const named = one('agent') ?? (env.AGENTHAVEN_AGENT || undefined);
    if (named !== undefined && !AGENT_RE.test(named)) throw new UsageError('--agent may use letters, digits, . _ - @ #');
    // Reading needs no name. Changing the board does: a claim belongs to someone.
    const reader = named || 'you';
    const writer = () => named || (() => { throw new UsageError('say who you are: add --agent <name> (or set AGENTHAVEN_AGENT). People use --agent you.'); })();
    const store = new Store({ dataDir: dir, workspace });
    // A misspelled workspace must not look like an empty board (same answer as `status` and `board`).
    const known = () => {
      const all = Store.listWorkspaces(dir);
      if (!all.includes(workspace)) throw new NotFoundError(`no workspace named "${workspace}"; existing workspaces: ${all.join(', ')}`);
      return store;
    };
    const ctx = { flags, positional, one, many, number, reader, writer, store, known, print, json, stdout };
    if (cmd === 'task') return task(ctx);
    if (cmd === 'brief') return brief(ctx);
    if (cmd === 'doctor') return doctor(ctx);
    if (cmd === 'export') return exportCmd(ctx);
    if (cmd === 'import') return importCmd(ctx);
    if (cmd === 'templates') return templates(ctx);
    throw new UsageError(`unknown command "${cmd}"`);
  } catch (err) {
    const code = err instanceof Error && CODES[err.code] !== undefined ? CODES[err.code] : EXIT.ERROR;
    if (code === EXIT.ERROR && env.AGENTHAVEN_DEBUG === '1') throw err;
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`${json ? JSON.stringify({ error: message, code: err?.code || 'ERROR', exitCode: code }) : message}\n`);
    return code;
  }
}

// ---- task verbs ------------------------------------------------------------------

// A full id, or the first 4+ characters after "task_" when only one task starts with them.
function resolveId(store, ref) {
  if (typeof ref !== 'string' || !ref) throw new UsageError('give a task id');
  const ids = store.read().tasks.map((t) => t.id);
  if (ids.includes(ref)) return ref;
  const short = ref.startsWith('task_') ? ref.slice(5) : ref;
  if (short.length < 4) throw new NotFoundError(`task ${ref} not found (a short id needs at least 4 characters)`);
  const hits = ids.filter((id) => id.slice(5).startsWith(short));
  if (!hits.length) throw new NotFoundError(`task ${ref} not found`);
  if (hits.length > 1) throw new UsageError(`"${ref}" matches ${hits.length} tasks: ${hits.slice(0, 5).join(', ')}; use more characters`);
  return hits[0];
}

const rowText = (t) => {
  const parts = [t.id, `P${t.priority ?? '?'}`, (t.status || '').padEnd(7), (t.assignee || '-').padEnd(12), t.title || ''];
  if (t.ready) parts.push('[ready]');
  if (t.notReady) parts.push(`[not ready: ${t.notReady.map((r) => r.text).join('; ')}]`);
  else if (t.blockedReason) parts.push(`[blocked: ${t.blockedReason}]`);
  return parts.join('  ');
};
const pageText = (r) => [...r.tasks.map(rowText), r.tasks.length ? `${r.tasks.length} of ${r.total} task(s)${r.nextCursor ? `; next page: --cursor ${r.nextCursor}` : ''}` : 'No tasks.'].join('\n');

function taskText(t) {
  const lines = [`${t.id}  P${t.priority}  ${t.status}  ${t.assignee || 'unclaimed'}  v${t.version}`, t.title];
  if (t.description) lines.push('', t.description);
  if (t.blockedReason) lines.push(`Blocked: ${t.blockedReason}`);
  if (t.files?.length) lines.push(`Files: ${t.files.join(', ')}`);
  if (t.skills?.length) lines.push(`Skills: ${t.skills.join(', ')}`);
  if (t.waitingOn?.length) lines.push(`Waits on: ${t.waitingOn.map((d) => `${d.id} (${d.status})`).join(', ')}`);
  if (t.leaseUntil) lines.push(`Claim until: ${t.leaseUntil}`);
  if (t.criteria?.length) lines.push('Criteria:', ...t.criteria.map((c, i) => `  ${i + 1}. [${c.done ? 'x' : ' '}] ${c.text}`));
  const open = (t.questions || []).filter((q) => !q.answer);
  if (open.length) lines.push('Open questions:', ...open.map((q) => `  ${q.from} to ${q.to}: ${q.text}`));
  const last = t.handoffs?.[t.handoffs.length - 1];
  if (last) lines.push(`Last handoff (${last.from}): ${last.summary}${last.nextSteps ? ` Next: ${last.nextSteps}` : ''}`);
  if (t.comments?.length) lines.push('Comments:', ...t.comments.slice(-5).map((c) => `  ${c.actor}: ${c.body}`));
  if (t.lessons?.length) lines.push('Lessons:', ...t.lessons.map((l) => `  - ${l.title}`));
  return lines.join('\n');
}

function task(ctx) {
  const { positional, flags, one, many, number, print } = ctx;
  const [verb, ...rest] = positional;
  const dreams = require('./dream');
  const withLessons = (s, t, actor) => ({ ...t, lessons: dreams.lessonsFor(s, t, { agent: actor }) });
  switch (verb) {
    case 'list': case 'ready': {
      if (flags.ready && flags['not-ready']) throw new UsageError('use --ready or --not-ready, not both');
      const ready = verb === 'ready' || flags.ready ? true : flags['not-ready'] ? false : undefined;
      print(board.pageTasks(ctx.known(), { status: one('status'), assignee: one('assignee'), ready, limit: one('limit'), cursor: one('cursor'), fields: many('fields', ','), actor: ctx.reader }), pageText);
      return EXIT.OK;
    }
    case 'show': {
      const s = ctx.known();
      print(withLessons(s, s.getTask(resolveId(s, rest[0])), ctx.reader), taskText);
      return EXIT.OK;
    }
    case 'search': {
      if (!rest.length) throw new UsageError('usage: agenthaven task search <words>');
      print(board.searchTasks(ctx.known(), { query: rest.join(' '), limit: one('limit'), status: one('status') }),
        (r) => (r.results.length ? [...r.results.map((x) => `${x.id}  ${x.kind === 'task' ? x.status.padEnd(7) : 'note   '}  ${x.title}\n    ${x.where}: ${x.snippet}`), `${r.results.length} of ${r.total} result(s)`].join('\n') : 'Nothing found.'));
      return EXIT.OK;
    }
    case 'create': {
      const title = rest.join(' ');
      if (!title.trim()) throw new UsageError('usage: agenthaven task create <title> [--template name] [--description text] ...');
      const priority = one('priority');
      if (priority !== undefined && !/^[pP]?[0-3]$/.test(priority)) throw new UsageError('--priority must be 0 (urgent) to 3 (low)');
      const args = { title, actor: ctx.writer(), template: one('template'), description: one('description'), files: many('files', ','), skills: many('skills', ','),
        criteria: many('criteria', ';'), dependsOn: many('depends-on', ','), parent: one('parent'), reviewer: one('reviewer'),
        priority: priority === undefined ? undefined : Number(priority.replace(/^p/i, '')), review: flags.review ? true : undefined };
      if (args.dependsOn) args.dependsOn = args.dependsOn.map((d) => resolveId(ctx.store, d));
      if (args.parent) args.parent = resolveId(ctx.store, args.parent);
      for (const k of Object.keys(args)) if (args[k] === undefined) delete args[k];
      print(board.createTask(ctx.store, args), (t) => `created ${t.id}  P${t.priority}  ${t.title}`);
      return EXIT.OK;
    }
    case 'claim': {
      const actor = ctx.writer();
      const s = ctx.known();
      print(withLessons(s, s.claimTask(resolveId(s, rest[0]), { actor }), actor), (t) => `claimed ${t.id} "${t.title}" until ${t.leaseUntil}${t.lessons.length ? `\nLessons:\n${t.lessons.map((l) => `  - ${l.title}`).join('\n')}` : ''}`);
      return EXIT.OK;
    }
    case 'next': {
      const actor = flags.claim ? ctx.writer() : ctx.reader;
      const s = ctx.known();
      const r = s.nextTask({ actor, claim: Boolean(flags.claim) });
      if (r.task) r.task = withLessons(s, r.task, actor);
      print(r, (x) => (x.task ? `${flags.claim ? 'claimed' : 'next'} ${x.task.id}  P${x.task.priority}  ${x.task.title}` : `${x.hint}${x.skipped.length ? `\n${x.skipped.join('\n')}` : ''}`));
      return EXIT.OK;
    }
    case 'progress': {
      const actor = ctx.writer();
      const s = ctx.known();
      const id = resolveId(s, rest[0]);
      // `task progress <task> 40 tests pass` works too: a number, then the message.
      let percent = number('percent');
      let message = one('message');
      const words = rest.slice(1);
      if (percent === undefined && words.length && /^\d+(\.\d+)?%?$/.test(words[0])) percent = Number(words.shift().replace('%', ''));
      if (message === undefined && words.length) message = words.join(' ');
      const usage = {};
      if (one('tokens') !== undefined) usage.tokens = number('tokens');
      if (one('cost') !== undefined) usage.costUsd = number('cost');
      print(s.reportProgress(id, { actor, progress: percent, message, usage: Object.keys(usage).length ? usage : undefined }),
        (r) => `${r.id}  ${r.progress ?? '-'}%  ${r.status}${r.blockedReason ? `  BLOCKED: ${r.blockedReason}` : ''}${r.leaseUntil ? `  claim until ${r.leaseUntil}` : ''}`);
      return EXIT.OK;
    }
    case 'check': case 'uncheck': {
      const actor = ctx.writer();
      const s = ctx.known();
      const criterion = rest.slice(1).join(' ');
      if (!criterion) throw new UsageError(`usage: agenthaven task ${verb} <task> <criterion number, id or text>`);
      print(s.setCriterion(resolveId(s, rest[0]), { actor, criterion, done: verb === 'check' }), (t) => t.criteria.map((c, i) => `${i + 1}. [${c.done ? 'x' : ' '}] ${c.text}`).join('\n'));
      return EXIT.OK;
    }
    case 'comment': {
      const actor = ctx.writer();
      const s = ctx.known();
      const body = one('message') ?? rest.slice(1).join(' ');
      if (!body.trim()) throw new UsageError('usage: agenthaven task comment <task> <text>');
      print(s.comment(resolveId(s, rest[0]), { actor, body }), (c) => `commented (${c.id})`);
      return EXIT.OK;
    }
    case 'done': {
      const actor = ctx.writer();
      const s = ctx.known();
      const id = resolveId(s, rest[0]);
      const summary = one('summary') ?? (rest.length > 1 ? rest.slice(1).join(' ') : undefined);
      const verification = one('verification');
      const current = s.getTask(id);
      const authority = Store.isAuthority(s.read(), actor);
      if (current.review && !authority) {
        if (!summary || !verification) throw new UsageError('this task needs review by someone else: pass --summary "<what you did>" and --verification "<the commands or tests you ran and their results>" to submit it');
        const t = require('./checks').submit(s, id, { actor, summary, verification, reviewer: one('reviewer') });
        print({ result: 'submitted', task: t }, () => `submitted ${id} for review${t.reviewer ? ` by ${t.reviewer}` : ''}`);
        return EXIT.OK;
      }
      const t = s.updateTask(id, { version: current.version, status: 'done', actor });
      const note = [summary && `Done: ${summary}`, verification && `Verified: ${verification}`].filter(Boolean).join('\n');
      if (note) s.comment(id, { actor, body: note });
      print({ result: 'done', task: t }, () => `done ${id} "${t.title}"`);
      return EXIT.OK;
    }
    case 'release': {
      const actor = ctx.writer();
      const s = ctx.known();
      const id = resolveId(s, rest[0]);
      const summary = one('summary') ?? (rest.length > 1 ? rest.slice(1).join(' ') : 'Released without a summary.');
      const t = s.handoff(id, { actor, summary });
      print({ result: 'released', task: t }, () => `released ${id} "${t.title}": back on the board`);
      return EXIT.OK;
    }
    default:
      throw new UsageError(verb ? `unknown task command "${verb}"; use list, ready, show, search, create, claim, next, progress, check, uncheck, comment, done or release`
        : 'usage: agenthaven task <list|ready|show|search|create|claim|next|progress|check|uncheck|comment|done|release> (see agenthaven task --help)');
  }
}

// ---- brief, doctor, export, import, templates ------------------------------------------

function briefText(b) {
  const c = b.counts;
  const lines = [`Brief for ${b.agent}${b.firstSession ? ' (first session)' : ''}`];
  if (b.goal) lines.push(`Goal: ${b.goal.text}${b.goal.doneWhen ? ` (done when: ${b.goal.doneWhen})` : ''}`);
  lines.push(`Board: ${c.todo} to do, ${c.doing} doing, ${c.blocked} blocked, ${c.review} in review, ${c.done} done.`);
  lines.push(b.firstSession ? `Latest on the board (${b.changes.total} change(s) so far):` : b.changes.total ? `Since your last session: ${b.changes.total} change(s)` : 'Nothing changed since your last session.');
  for (const e of b.changes.recent) lines.push(`  ${e.at}  ${e.actor}  ${e.action}${e.task ? `  ${e.task} "${e.title}"` : e.note ? `  ${e.note}` : ''}`);
  lines.push(b.holding.length ? `You hold:\n${b.holding.map((t) => `  ${t.id}  ${t.status}  ${t.title}${t.openCriteria ? `  (${t.openCriteria} criteria open)` : ''}`).join('\n')}` : 'You hold no task.');
  lines.push(b.ready.length ? `Ready for you (${b.readyTotal}):\n${b.ready.map((t) => `  ${t.id}  P${t.priority}  ${t.title}`).join('\n')}` : 'Nothing is ready for you.');
  if (b.questions.length) lines.push(`Questions for you:\n${b.questions.map((q) => `  ${q.task}  ${q.from}: ${q.text}`).join('\n')}`);
  if (b.answers.length) lines.push(`Answers to your questions:\n${b.answers.map((q) => `  ${q.task}  ${q.by}: ${q.answer}`).join('\n')}`);
  if (b.reviews.length) lines.push(`Waiting for your review:\n${b.reviews.map((t) => `  ${t.id}  ${t.title} (by ${t.by})`).join('\n')}`);
  if (b.unread) lines.push(`${b.unread} unread message(s): see the inbox.`);
  lines.push(b.next);
  return lines.join('\n');
}

function brief(ctx) {
  // The cursor only moves for someone who said who they are.
  const named = ctx.reader !== 'you' || ctx.flags.agent;
  ctx.print(board.brief(ctx.known(), { actor: ctx.reader, markSeen: Boolean(named) && !ctx.flags.peek }), briefText);
  return EXIT.OK;
}

function doctor(ctx) {
  const r = require('./doctor').diagnose(ctx.known(), { fix: Boolean(ctx.flags.fix), actor: ctx.reader });
  const mark = { ok: '✓', info: '·', warn: '!', error: '✗' };
  ctx.print(r, () => [`AgentHaven doctor: workspace "${r.workspace}" in ${r.dataDir}`,
    ...r.findings.map((f) => `${mark[f.level]} ${f.check}: ${f.title}${f.fixed ? ' (fixed)' : ''}${f.fixError ? `\n    could not fix: ${f.fixError}` : ''}${f.fix && !f.fixed ? `\n    fix: ${f.fix}` : ''}`),
    r.healthy ? 'Healthy.' : `${r.summary.error} error(s), ${r.summary.warn} warning(s).${r.findings.some((f) => f.fixable && !f.fixed) ? ' Run "agenthaven doctor --fix" for the ones that can be repaired safely.' : ''}`].join('\n'));
  return r.healthy ? EXIT.OK : EXIT.ERROR;
}

function exportCmd(ctx) {
  const transfer = require('./transfer');
  const r = transfer.exportBoard(ctx.known(), { format: ctx.one('format') ?? 'json' });
  const out = ctx.one('out');
  if (!out) { ctx.stdout.write(r.text); return EXIT.OK; }
  const file = path.resolve(out);
  // Write next to the target, then rename: a reader never sees half an export.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, r.text);
  fs.renameSync(tmp, file);
  ctx.print({ file, format: r.format, tasks: r.tasks, notes: r.notes, archived: r.archived, bytes: r.bytes }, (x) => `Exported ${x.tasks} task(s)${x.archived ? `, ${x.archived} archived task(s)` : ''} and ${x.notes} note(s) as ${x.format} to ${x.file}`);
  return EXIT.OK;
}

function importCmd(ctx) {
  const transfer = require('./transfer');
  const [file] = ctx.positional;
  if (!file) throw new UsageError('usage: agenthaven import <file> [--merge | --replace] [--dry-run]   (use - to read from standard input)');
  if (ctx.flags.merge && ctx.flags.replace) throw new UsageError('use --merge or --replace, not both');
  let text;
  try { text = fs.readFileSync(file === '-' ? 0 : path.resolve(file), 'utf8'); } catch (err) {
    throw err.code === 'ENOENT' ? new NotFoundError(`no such file: ${path.resolve(file)}`) : new UsageError(`cannot read ${file}: ${err.message}`);
  }
  const r = transfer.importBoard(ctx.store, { text, mode: ctx.flags.replace ? 'replace' : 'merge', dryRun: Boolean(ctx.flags['dry-run']), actor: ctx.reader });
  ctx.print(r, () => [`${r.dryRun ? 'Dry run, nothing changed. Would import' : 'Imported'} (${r.mode}): ${r.tasks.added} task(s)${r.tasks.skipped ? `, ${r.tasks.skipped} already on the board` : ''}${r.mode === 'replace' ? ` in place of ${r.tasks.replaced}` : ''}; ${r.notes.added} note(s)${r.notes.skipped ? `, ${r.notes.skipped} already there` : ''}.`,
    r.archived.added || r.archived.replaced ? `${r.archived.added} archived task(s)${r.dryRun ? ' would go' : ' went'} to the archive${r.archived.replaced ? ` in place of ${r.archived.replaced}` : ''}.` : null,
    r.released ? `${r.released} claimed task(s) arrive unclaimed: a claim belongs to the board it was made on.` : null,
    r.guard.secretsRemoved || r.guard.flagged ? `Guard: removed ${r.guard.secretsRemoved} secret(s), flagged ${r.guard.flagged} text(s), quarantined ${r.guard.quarantinedNotes} note(s).` : null,
    ...r.warnings, r.backup ? `The board as it was: ${r.backup}` : null].filter(Boolean).join('\n'));
  return EXIT.OK;
}

function templates(ctx) {
  const { positional, one, many, flags } = ctx;
  const [verb, name] = positional;
  const show = (r) => (r.templates.length ? r.templates.map(({ name: n, ...t }) => `${n}: ${Object.entries(t).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('; ') : v}`).join(' | ')}`).join('\n') : 'No templates.');
  if (!verb || verb === 'list') { ctx.print(board.listTemplates(ctx.known()), show); return EXIT.OK; }
  if (verb === 'remove' || (verb === 'set' && flags.remove)) {
    ctx.print(board.setTemplate(ctx.store, { actor: ctx.reader, name, template: null }), show);
    return EXIT.OK;
  }
  if (verb !== 'set') throw new UsageError('usage: agenthaven templates [list | set <name> [--criteria "x; y"] [--skills a,b] [--files a,b] [--priority n] [--description text] [--review] | remove <name>]');
  const priority = one('priority');
  if (priority !== undefined && !/^[0-3]$/.test(priority)) throw new UsageError('--priority must be 0 (urgent) to 3 (low)');
  const template = { description: one('description'), priority: priority === undefined ? undefined : Number(priority), files: many('files', ','), skills: many('skills', ','), criteria: many('criteria', ';'),
    review: flags.review ? true : undefined, reviewer: one('reviewer') };
  for (const k of Object.keys(template)) if (template[k] === undefined) delete template[k];
  ctx.print(board.setTemplate(ctx.store, { actor: ctx.reader, name, template }), show);
  return EXIT.OK;
}

module.exports = { run, COMMANDS, HELP, EXIT, resolveId };
