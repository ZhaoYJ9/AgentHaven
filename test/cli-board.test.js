'use strict';
// The board commands for shell-only agents, run through the real CLI in a
// temporary AGENTHAVEN_HOME: output, --json and exit codes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Store } = require('../src/store');

const CLI = path.join(__dirname, '..', 'bin', 'agenthaven.js');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cli-board-'));
  const env = { ...process.env, AGENTHAVEN_HOME: home, AGENTHAVEN_WORKSPACE: 'default', HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), XDG_CONFIG_HOME: path.join(home, '.config') };
  delete env.AGENTHAVEN_AGENT;
  delete env.AGENTHAVEN_DEBUG;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: home, encoding: 'utf8', env });
  const json = (...args) => {
    const r = run(...args, '--json');
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  return { home, run, json, store: () => new Store({ dataDir: home }) };
}

test('a shell-only agent works a task from create to done, with the same rules as MCP', () => {
  const { run, json, store } = fixture();
  const first = json('task', 'create', 'Write', 'the', 'parser', '--agent', 'claude', '--files', 'src/parser.js,docs/', '--criteria', 'tests pass; docs updated', '--priority', 'p1');
  assert.deepEqual([first.title, first.priority, first.files, first.criteria.map((c) => c.text)], ['Write the parser', 1, ['src/parser.js', 'docs'], ['tests pass', 'docs updated']]);
  const second = json('task', 'create', 'Use the parser', '--agent=claude', '--depends-on', first.id.slice(5, 11), '--files', 'src/parser.js');

  const ready = json('task', 'ready', '--agent', 'codex');
  assert.deepEqual(ready.tasks.map((t) => t.id), [first.id]);
  const list = json('task', 'list', '--agent', 'codex', '--fields', 'title,notReady');
  assert.equal(list.total, 2);
  assert.equal(list.tasks[1].notReady[0].reason, 'dependency');
  assert.match(run('task', 'list').stdout, /Use the parser {2}\[not ready: waits on task_/);
  assert.equal(json('task', 'list', '--not-ready', '--limit', '1').tasks[0].id, second.id);

  const short = first.id.slice(5, 10);
  const claimed = json('task', 'claim', short, '--agent', 'claude');
  assert.deepEqual([claimed.status, claimed.assignee], ['doing', 'claude']);
  assert.ok(claimed.leaseUntil);

  // Refusals of the board are exit 4, with the reason.
  const taken = run('task', 'claim', short, '--agent', 'codex');
  assert.equal(taken.status, 4);
  assert.match(taken.stderr, /already claimed by claude/);
  const waiting = run('task', 'claim', second.id, '--agent', 'codex', '--json');
  assert.equal(waiting.status, 4);
  assert.deepEqual(Object.keys(JSON.parse(waiting.stderr)), ['error', 'code', 'exitCode']);
  assert.equal(JSON.parse(waiting.stderr).code, 'CONFLICT');
  assert.equal(waiting.stdout, '');
  assert.equal(run('task', 'progress', short, '50', '--agent', 'codex').status, 4, 'only the holder reports progress');

  const progress = json('task', 'progress', short, '40%', 'half', 'way', '--agent', 'claude', '--tokens', '1200', '--cost', '0.02');
  assert.deepEqual([progress.progress, progress.usage], [40, { tokens: 1200, costUsd: 0.02 }]);
  assert.equal(store().getTask(first.id).progressNote, 'half way');
  assert.equal(json('task', 'progress', short, '--percent', '60', '--message', 'nearly', '--agent', 'claude').progress, 60);
  assert.equal(json('task', 'comment', short, 'Which', 'grammar?', '--agent', 'codex').body, 'Which grammar?');

  const early = run('task', 'done', short, '--agent', 'claude');
  assert.equal(early.status, 4);
  assert.match(early.stderr, /2 acceptance criteria still open/);
  assert.equal(store().getTask(first.id).comments.length, 1, 'a refused done leaves no note behind');
  json('task', 'check', short, '1', '--agent', 'claude');
  json('task', 'check', short, 'docs updated', '--agent', 'claude');
  assert.equal(json('task', 'uncheck', short, '2', '--agent', 'claude').criteria[1].done, false);
  json('task', 'check', short, '2', '--agent', 'claude');
  const done = json('task', 'done', short, '--agent', 'claude', '--summary', 'Parser written');
  assert.deepEqual([done.result, done.task.status], ['done', 'done']);
  assert.match(store().getTask(first.id).comments[1].body, /^Done: Parser written/);

  const next = json('task', 'next', '--claim', '--agent', 'codex');
  assert.equal(next.task.id, second.id);
  const released = json('task', 'release', second.id, '--agent', 'codex', '--summary', 'No time left');
  assert.deepEqual([released.result, released.task.status, released.task.assignee], ['released', 'todo', null]);
  assert.equal(store().getTask(second.id).handoffs[0].summary, 'No time left');

  const shown = run('task', 'show', short);
  assert.match(shown.stdout, /Write the parser/);
  assert.match(shown.stdout, /1\. \[x\] tests pass/);
  assert.equal(json('task', 'show', short).comments.length, 2);
});

test('a task that needs review is submitted by done; a person may close it', () => {
  const { run, json, store } = fixture();
  const t = json('task', 'create', 'Reviewed work', '--agent', 'claude', '--review');
  json('task', 'claim', t.id, '--agent', 'claude');
  const bare = run('task', 'done', t.id, '--agent', 'claude');
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /needs review by someone else: pass --summary/);
  const sent = json('task', 'done', t.id, '--agent', 'claude', '--summary', 'Did it', '--verification', 'npm test: 12 passed');
  assert.deepEqual([sent.result, sent.task.status], ['submitted', 'review']);
  assert.equal(store().getTask(t.id).verification, 'npm test: 12 passed');
  assert.equal(json('task', 'done', t.id, '--agent', 'you').task.status, 'done');
});

test('usage mistakes are exit 2, unknown tasks and workspaces exit 3, and writing needs a name', () => {
  const { home, run } = fixture();
  const cases = [
    [['task'], 2, /usage: agenthaven task </],
    [['task', 'frobnicate'], 2, /unknown task command "frobnicate"/],
    [['task', 'create'], 2, /usage: agenthaven task create <title>/],
    [['task', 'create', 'No name'], 2, /say who you are: add --agent <name>/],
    [['task', 'create', 'X', '--agent', 'bad name'], 2, /--agent may use letters/],
    [['task', 'create', 'X', '--agent', 'a', '--priority', '9'], 2, /--priority must be 0/],
    [['task', 'list', '--bogus'], 2, /unknown option --bogus/],
    [['task', 'list', '--limit'], 2, /--limit needs a value/],
    [['task', 'list', '--limit', 'many'], 2, /limit must be a whole number/],
    [['task', 'list', '--status', 'open'], 2, /status must be one of/],
    [['task', 'list', '--ready', '--not-ready'], 2, /not both/],
    [['task', 'show', 'task_missing'], 3, /task task_missing not found/],
    [['task', 'claim', 'abc', '--agent', 'a'], 3, /a short id needs at least 4 characters/],
    [['task', 'list', '--workspace', 'typo'], 3, /no workspace named "typo"; existing workspaces: default/],
    [['task', 'search'], 2, /usage: agenthaven task search <words>/],
    [['import'], 2, /usage: agenthaven import <file>/],
    [['import', 'no-such-file.json'], 3, /no such file/],
    [['export', '--format', 'csv'], 2, /format must be one of json, jsonl, markdown/],
    [['templates', 'set', 'Bad Name', '--criteria', 'x'], 2, /template name/],
  ];
  for (const [args, status, message] of cases) {
    const r = run(...args);
    assert.equal(r.status, status, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.equal(r.stderr.trim().split('\n').length, 1, 'one line, no stack trace');
  }
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.endsWith('.json')), [], 'no mistake created a workspace file');
  const help = run('task', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /agenthaven task ready/);
  assert.match(help.stdout, /Exit codes: 0 done/);
  assert.match(run('--help').stdout, /agenthaven doctor\s+\[--fix\] \[--json\]/);
  assert.match(run('taks').stderr, /Did you mean "task"\?/);
});

test('templates, search and the brief from the shell', () => {
  const { run, json } = fixture();
  assert.equal(run('templates').stdout.trim(), 'No templates.');
  const refused = run('templates', 'set', 'bug', '--criteria', 'x', '--agent', 'claude');
  assert.equal(refused.status, 4);
  assert.match(refused.stderr, /only a human sets task templates/);
  const set = json('templates', 'set', 'bug', '--criteria', 'regression test added; changelog updated', '--skills', 'debugging', '--priority', '1', '--review');
  assert.deepEqual(set.templates, [{ name: 'bug', priority: 1, skills: ['debugging'], criteria: ['regression test added', 'changelog updated'], review: true }]);
  assert.match(run('templates').stdout, /^bug: priority=1 \| skills=debugging \| criteria=regression test added; changelog updated \| review=true/);

  const t = json('task', 'create', 'Crash on empty input', '--agent', 'claude', '--template', 'bug', '--criteria', 'empty input handled');
  assert.deepEqual([t.priority, t.review, t.skills, t.criteria.length, t.template], [1, true, ['debugging'], 3, 'bug']);
  const unknown = run('task', 'create', 'X', '--agent', 'claude', '--template', 'feature');
  assert.equal(unknown.status, 3);
  assert.match(unknown.stderr, /template "feature" not found; templates: bug/);

  json('task', 'comment', t.id, 'It', 'also', 'crashes', 'on', 'whitespace', '--agent', 'codex');
  const found = json('task', 'search', 'whitespace');
  assert.deepEqual([found.results[0].id, found.results[0].where], [t.id, 'comment']);
  assert.match(run('task', 'search', 'crash').stdout, /Crash on empty input\n {4}title: Crash on empty input/);
  assert.equal(run('task', 'search', 'zebra').stdout.trim(), 'Nothing found.');

  const first = json('brief', '--agent', 'codex');
  assert.deepEqual([first.firstSession, first.waiting.skill, first.readyTotal], [true, 1, 0]);
  assert.equal(json('brief', '--agent', 'codex').changes.total, 0);
  json('task', 'create', 'Docs', '--agent', 'claude');
  assert.equal(json('brief', '--agent', 'codex', '--peek').changes.total, 1);
  const text = run('brief', '--agent', 'codex').stdout;
  assert.match(text, /Brief for codex/);
  assert.match(text, /Since your last session: 1 change\(s\)/);
  assert.match(text, /Ready for you \(1\):\n {2}task_\w+ {2}P2 {2}Docs/);
  assert.equal(json('templates', 'remove', 'bug').templates.length, 0);
});

test('doctor: exit 0 when healthy, 1 with problems, and --fix repairs what is safe', () => {
  const { home, run, json } = fixture();
  json('task', 'create', 'Something', '--agent', 'claude');
  const healthy = run('doctor');
  assert.equal(healthy.status, 0, healthy.stdout);
  assert.match(healthy.stdout, /✓ workspace: The workspace file is valid JSON/);
  assert.match(healthy.stdout, /Healthy\.$/m);

  const file = path.join(home, 'default.json');
  const old = new Date(Date.now() - 120000);
  fs.mkdirSync(`${file}.lock`);
  fs.utimesSync(`${file}.lock`, old, old);
  const sick = run('doctor', '--json');
  assert.equal(sick.status, 1);
  const report = JSON.parse(sick.stdout);
  assert.equal(report.healthy, false);
  const lock = report.findings.find((f) => f.check === 'lock');
  assert.deepEqual([lock.level, lock.fixable], ['warn', true]);
  assert.match(run('doctor').stdout, /! lock: A stale lock[^\n]*\n {4}fix: /);

  const fixed = run('doctor', '--fix');
  assert.equal(fixed.status, 0, fixed.stdout);
  assert.match(fixed.stdout, /✓ lock: A stale lock[^\n]* \(fixed\)/);
  assert.ok(!fs.existsSync(`${file}.lock`));

  fs.copyFileSync(file, `${file}.bak`);
  fs.writeFileSync(file, 'not json at all');
  const broken = run('doctor');
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /✗ workspace: The workspace file is not valid JSON/);
  assert.equal(run('doctor', '--fix').status, 0);
  assert.equal(json('task', 'list').total, 1);
});

test('export writes a backup file; import reads it back, with a dry run first', () => {
  const { home, run, json, store } = fixture();
  const a = json('task', 'create', 'Design', '--agent', 'claude', '--description', 'The grammar');
  json('task', 'create', 'Build', '--agent', 'claude', '--depends-on', a.id);
  json('task', 'claim', a.id, '--agent', 'claude');

  const printed = run('export');
  assert.equal(printed.status, 0);
  assert.equal(JSON.parse(printed.stdout).tasks.length, 2);
  assert.match(run('export', '--format', 'markdown').stdout, /^# Board: default\n/);
  assert.equal(run('export', '--format=jsonl').stdout.trim().split('\n').length, 5);

  const backup = path.join(home, 'backups', 'board.jsonl');
  fs.mkdirSync(path.dirname(backup));
  const saved = json('export', '--format', 'jsonl', '--out', backup);
  assert.deepEqual([saved.file, saved.tasks, saved.format], [backup, 2, 'jsonl']);
  assert.equal(fs.readFileSync(backup, 'utf8').length, saved.bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(backup)), ['board.jsonl'], 'no temporary file is left');

  // Into a new workspace: a dry run first, then for real.
  const dry = json('import', backup, '--workspace', 'copy', '--dry-run');
  assert.deepEqual([dry.dryRun, dry.tasks.added, dry.released], [true, 2, 1]);
  assert.ok(!fs.existsSync(path.join(home, 'copy.json')));
  const merged = run('import', backup, '--workspace', 'copy');
  assert.equal(merged.status, 0, merged.stderr);
  assert.match(merged.stdout, /Imported \(merge\): 2 task\(s\); 0 note\(s\)\.\n1 claimed task\(s\) arrive unclaimed/);
  assert.equal(json('task', 'list', '--workspace', 'copy').total, 2);
  assert.equal(json('import', backup, '--workspace', 'copy').tasks.skipped, 2);

  // Restore over a board that went wrong.
  store().deleteTask(a.id, { version: store().getTask(a.id).version, actor: 'you' });
  assert.equal(run('import', backup, '--replace', '--agent', 'claude').status, 4, 'an agent does not replace the board');
  const restored = json('import', backup, '--replace');
  assert.deepEqual([restored.tasks.added, restored.tasks.replaced], [2, 1]);
  assert.ok(fs.existsSync(restored.backup));
  assert.deepEqual([store().getTask(a.id).assignee, store().getTask(a.id).description], ['claude', 'The grammar']);

  const bad = path.join(home, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ tasks: [{ id: 'task_x1', title: 'A', dependsOn: ['task_nope'] }] }));
  const refused = run('import', bad);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /the import was refused, nothing changed\. task_x1: depends on task_nope/);
  assert.equal(run('import', bad, '--merge', '--replace').status, 2);
});
