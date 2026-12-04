'use strict';
// The landing queue, end to end on real temporary git repositories: several
// agents finish in their own worktrees, the queue merges them in a scratch
// worktree, runs the checks on the merged result, bisects a failing stack,
// lands what is green and hands the rest back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { Store, HUMAN_SETTINGS } = require('../src/store');
const gitx = require('../src/git');
const checks = require('../src/checks');
const landing = require('../src/landing');
const symbols = require('../src/symbols');
const { createHandler } = require('../src/mcp');
const { start } = require('../src/server');

const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const commitAll = (dir, msg) => { git(dir, 'add', '-A'); git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', msg); };
const node = JSON.stringify(process.execPath);

const CALC = `'use strict';
function add(a, b) {
  return a + b;
}

function sub(a, b) {
  return a - b;
}

module.exports = { add, sub };
`;
const FORMAT = `'use strict';
function fmt(n) {
  return n.toFixed(2);
}

module.exports = { fmt };
`;
// The check: load every module and run its selfTest, as a test suite would.
const CHECK = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
for (const f of fs.readdirSync(path.join(__dirname, 'src')).sort()) {
  const m = require(path.join(__dirname, 'src', f));
  if (typeof m.selfTest === 'function') m.selfTest();
}
console.log('all modules ok');
`;

function setup({ withChecks = true } = {}) {
  const repo = tmp('ah-land-');
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'src/calc.js', CALC);
  write(repo, 'src/format.js', FORMAT);
  write(repo, 'check.js', CHECK);
  commitAll(repo, 'init');
  const s = new Store({ dataDir: tmp('ah-data-') });
  gitx.setRepo(s, { actor: 'you', dir: repo });
  if (withChecks) checks.setChecks(s, { actor: 'you', checks: [{ name: 'modules', command: `${node} check.js` }] });
  return { repo, s };
}

// An agent takes a task, works in its own worktree and commits there.
function work(s, agent, title, files, edit) {
  const t = s.createTask({ title, files, actor: 'you' });
  s.claimTask(t.id, { actor: agent });
  const wt = gitx.createWorktree(s, t.id, { actor: agent });
  edit(wt.path);
  commitAll(wt.path, title);
  return { id: t.id, wt, agent };
}
// ... and finishes it: the checks pass on its own commit, then it is done.
async function finish(s, w) {
  if (checks.settingsOf(s).checks.length) {
    const receipt = await checks.startChecks(s, w.id, { actor: w.agent, wait: true });
    assert.equal(receipt.status, 'passed', `${w.id}: ${receipt.results.map((r) => r.tail).join('\n')}`);
  }
  s.updateTask(w.id, { version: s.getTask(w.id).version, status: 'done', actor: w.agent });
  return w;
}
const done = async (s, agent, title, files, edit) => finish(s, work(s, agent, title, files, edit));
const subjects = (repo, range) => git(repo, 'log', '--first-parent', '--format=%s', range).split('\n').filter(Boolean);
const scratchLeft = (repo) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ') && l.includes('.landing'));

test('landing: a train of six tasks lands the green ones, bisects the one that breaks the build and hands both failures back', async () => {
  const { repo, s } = setup();
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', "'use strict';\nmodule.exports = { one: () => 1 };\n"));
  // Renames fmt: fine on its own.
  const rename = await done(s, 'gemini', 'Rename fmt to formatNumber', ['src/format.js'], (d) => write(d, 'src/format.js', FORMAT.replaceAll('fmt', 'formatNumber')));
  // Uses fmt in a new file: fine on its own, merges without a conflict, and breaks once the rename is in.
  const report = await done(s, 'claude', 'Add report', ['src/report.js'], (d) => write(d, 'src/report.js',
    "'use strict';\nconst { fmt } = require('./format');\nconst line = (n) => `total ${fmt(n)}`;\nmodule.exports = { line, selfTest: () => { if (line(1) !== 'total 1.00') throw new Error('bad line'); } };\n"));
  const fast = await done(s, 'cursor', 'Make add accept strings', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  // The file claim on src/calc.js is free again once cursor is done; this one changes the same line.
  const safe = await done(s, 'aider', 'Make add reject NaN', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'if (Number.isNaN(a + b)) throw new Error("NaN");\n  return a + b;')));
  const six = await done(s, 'codex', 'Add six', ['src/six.js'], (d) => write(d, 'src/six.js', "'use strict';\nmodule.exports = { six: () => 6 };\n"));

  // The person keeps working in the repository meanwhile.
  write(repo, 'notes.txt', 'my own uncommitted notes\n');
  const mainBefore = git(repo, 'rev-parse', 'main');

  for (const w of [one, rename, report, fast, safe, six]) {
    const q = landing.enqueue(s, w.id, { actor: w.agent });
    assert.equal(q.entry.status, 'queued');
  }
  assert.equal(landing.enqueue(s, one.id, { actor: 'codex' }).already, true, 'queueing twice changes nothing');
  assert.deepEqual(landing.status(s).queue.map((e) => e.position), [1, 2, 3, 4, 5, 6]);

  const run = landing.runTrain(s, { actor: 'you' });
  assert.deepEqual(run.landed.map((l) => l.title), ['Add one', 'Rename fmt to formatNumber', 'Make add accept strings', 'Add six']);
  assert.deepEqual(run.failed.map((l) => l.title), ['Add report']);
  assert.deepEqual(run.conflicts.map((l) => l.title), ['Make add reject NaN']);
  assert.equal(run.stopped, null);
  // One run on the stack of five, two to bisect it (after the rename: green; after the report: red), one for the rest.
  assert.equal(run.checks, 4);
  assert.equal(run.failed[0].check.name, 'modules');
  assert.match(run.failed[0].check.tail, /fmt is not a function/);
  assert.deepEqual(run.conflicts[0].files, ['src/calc.js']);
  assert.deepEqual(run.conflicts[0].regions[0].landedTasks, [fast.id], 'the conflict names the task that changed the file on the target');
  assert.equal(run.conflicts[0].regions[0].lines.length, 1);

  // The target and the person's folder are untouched; the green work waits on the landing branch.
  assert.equal(git(repo, 'rev-parse', 'main'), mainBefore);
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(read(repo, 'notes.txt'), 'my own uncommitted notes\n');
  assert.equal(git(repo, 'status', '--porcelain'), '?? notes.txt');
  assert.deepEqual(scratchLeft(repo), [], 'the scratch worktree is removed');
  assert.equal(run.published.moved, true);
  assert.deepEqual(subjects(repo, 'main..agenthaven/landed'), [`Land "Add six" (${six.id})`, `Land "Make add accept strings" (${fast.id})`, `Land "Rename fmt to formatNumber" (${rename.id})`, `Land "Add one" (${one.id})`]);
  assert.match(git(repo, 'show', 'agenthaven/landed:src/calc.js'), /Number\(a\) \+ Number\(b\)/);
  assert.match(git(repo, 'show', 'agenthaven/landed:src/format.js'), /formatNumber/);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', 'agenthaven/landed:src/report.js'], { cwd: repo }).status, 0, 'the breaking work is not in');
  // The contributors' own commits are kept under the merge commits.
  assert.match(git(repo, 'log', '--format=%an %s', 'main..agenthaven/landed'), /t Add one/);

  // The queue is empty, the history says what happened to each.
  const st = landing.status(s);
  assert.equal(st.queue.length, 0);
  assert.deepEqual(st.history.map((h) => h.status).sort(), ['conflict', 'failed', 'landed', 'landed', 'landed', 'landed']);
  assert.equal(st.target.waiting, 8, 'four merge commits and the four commits they bring');
  assert.match(st.target.take, /git merge --ff-only agenthaven\/landed/);
  assert.equal(st.lastRun.landed, 4);
  assert.equal(st.running, null, 'the lock is released');
  assert.equal(s.getTask(one.id).landing.status, 'landed');
  assert.equal(s.getTask(report.id).landing.status, 'failed');

  // Each failure is a task for the agent whose work it is, on the same worktree, with the context.
  const fixReport = s.getTask(s.getTask(report.id).landing.fixTask);
  assert.equal(fixReport.title, 'Fix failing check after merge: Add report');
  assert.match(fixReport.description, /merges cleanly, but the check "modules" fails on the merged result/);
  assert.match(fixReport.description, /fmt is not a function/);
  assert.equal(fixReport.worktree.path, report.wt.path);
  assert.deepEqual(fixReport.links.map((l) => [l.type, l.task]), [['discovered-from', report.id]]);
  const fixSafe = s.getTask(s.getTask(safe.id).landing.fixTask);
  assert.equal(fixSafe.title, 'Resolve merge conflict: Make add reject NaN');
  assert.deepEqual(fixSafe.files, ['src/calc.js']);
  assert.match(fixSafe.description, /src\/calc\.js: both changed it, at line 3 of the merged file/);
  assert.match(fixSafe.description, new RegExp(`changed on agenthaven/landed by: ${fast.id}`));
  assert.match(fixSafe.description, /\| {3}return Number\(a\) \+ Number\(b\);/);
  assert.match(fixSafe.description, /\| {3}if \(Number\.isNaN\(a \+ b\)\) throw new Error\("NaN"\);/);
  assert.match(fixSafe.description, /run "git merge agenthaven\/landed"/);
  const inbox = (agent) => s.inbox({ actor: agent, markRead: false }).messages.filter((m) => m.kind === 'landing').map((m) => m.body);
  assert.match(inbox('aider').join('\n'), new RegExp(`did not land: merge conflict in src/calc.js\\. Task ${fixSafe.id}`));
  assert.match(inbox('claude').join('\n'), /did not land: modules fails once it is merged/);
  assert.match(inbox('codex').join('\n'), /Landed "Add one" on agenthaven\/landed/);
  assert.ok(s.events({ since: 0, limit: 500 }).events.some((e) => e.action === 'landing.conflict' && e.ref === safe.id));

});

test('landing: a fix task lands the repaired branch, fast-forward moves the target, and a dirty file is never overwritten', async () => {
  const { repo, s } = setup();
  const fast = await done(s, 'cursor', 'Make add accept strings', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  const safe = await done(s, 'aider', 'Make add reject NaN', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'if (Number.isNaN(a + b)) throw new Error("NaN");\n  return a + b;')));
  landing.enqueue(s, fast.id, { actor: 'cursor' });
  landing.enqueue(s, safe.id, { actor: 'aider' });
  const first = landing.runTrain(s);
  assert.deepEqual([first.landed.length, first.conflicts.length], [1, 1]);
  const fix = s.getTask(first.conflicts[0].fixTask);

  // A second failure adds to the open fix task instead of making another one.
  landing.enqueue(s, safe.id, { actor: 'aider' });
  const again = landing.runTrain(s);
  assert.equal(again.conflicts[0].fixTask, fix.id);
  assert.match(s.getTask(fix.id).comments.at(-1).body, /It failed to land again/);

  s.claimTask(fix.id, { actor: 'aider' });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', 'agenthaven/landed'], { cwd: safe.wt.path });
  write(safe.wt.path, 'src/calc.js', CALC.replace('return a + b;', 'if (Number.isNaN(Number(a) + Number(b))) throw new Error("NaN");\n  return Number(a) + Number(b);'));
  commitAll(safe.wt.path, 'Merge the landed work');
  const receipt = await checks.startChecks(s, fix.id, { actor: 'aider', wait: true });
  assert.equal(receipt.status, 'passed');
  for (const c of s.getTask(fix.id).criteria) s.setCriterion(fix.id, { actor: 'aider', criterion: c.id, done: true });
  s.updateTask(fix.id, { version: s.getTask(fix.id).version, status: 'done', actor: 'aider' });

  // A person switches to fast-forward; their own edit to an unrelated file stays.
  assert.throws(() => landing.setLanding(s, { mode: 'fast-forward' }, 'aider'), /only a human changes how work lands/);
  landing.setLanding(s, { mode: 'fast-forward' }, 'you');
  write(repo, 'check.js', `${CHECK}// my local edit\n`);
  landing.enqueue(s, fix.id, { actor: 'aider' });
  const second = landing.runTrain(s);
  assert.deepEqual(second.landed.map((l) => l.title), [fix.title]);
  assert.equal(second.targetMoved.moved, true);
  assert.equal(second.targetMoved.checkout, repo);
  assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'agenthaven/landed'));
  assert.match(read(repo, 'src/calc.js'), /Number\.isNaN\(Number\(a\) \+ Number\(b\)\)/, 'the checked-out target was fast-forwarded by git');
  assert.match(read(repo, 'check.js'), /my local edit/);
  assert.equal(s.getTask(safe.id).landing.status, 'landed', 'the original task landed through its fix');
  assert.equal(s.getTask(safe.id).landing.through, fix.id);

  // A local edit to a file the landed work changes: git refuses, nothing is lost, the work waits on the landing branch.
  const more = await done(s, 'codex', 'Make sub accept strings', ['src/calc.js'], (d) => { git(d, 'merge', '-q', '--ff-only', 'main'); write(d, 'src/calc.js', read(d, 'src/calc.js').replace('return a - b;', 'return Number(a) - Number(b);')); });
  write(repo, 'src/calc.js', `${read(repo, 'src/calc.js')}// half-finished thought\n`);
  const mainBefore = git(repo, 'rev-parse', 'main');
  landing.enqueue(s, more.id, { actor: 'codex' });
  const third = landing.runTrain(s);
  assert.equal(third.landed.length, 1);
  assert.equal(third.targetMoved.moved, false);
  assert.match(third.targetMoved.reason, /is checked out in .* and could not be fast-forwarded there/);
  assert.equal(git(repo, 'rev-parse', 'main'), mainBefore);
  assert.match(read(repo, 'src/calc.js'), /half-finished thought/);
  assert.match(git(repo, 'show', 'agenthaven/landed:src/calc.js'), /Number\(a\) - Number\(b\)/);
  // Once the person has put their edit away, a run with an empty queue takes the waiting work.
  git(repo, 'checkout', '--', 'src/calc.js');
  const fourth = landing.runTrain(s);
  assert.equal(fourth.message, 'the landing queue is empty');
  assert.equal(fourth.targetMoved.moved, true);
  assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'agenthaven/landed'));
});

test('landing: a target that is already red stops the queue instead of blaming the first task', async () => {
  const { repo, s } = setup();
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', "'use strict';\nmodule.exports = {};\n"));
  // Someone breaks main by hand.
  write(repo, 'src/broken.js', "'use strict';\nmodule.exports = { selfTest: () => { throw new Error('main is broken'); } };\n");
  commitAll(repo, 'break main');
  landing.enqueue(s, one.id, { actor: 'codex' });
  const run = landing.runTrain(s);
  assert.equal(run.stopped.reason, 'target-broken');
  assert.match(run.stopped.detail, /the checks fail on [0-9a-f]{10} before anything is merged \(modules, exit 1\)/);
  assert.deepEqual([run.landed.length, run.failed.length, run.queued], [0, 0, 1]);
  assert.equal(landing.status(s).queue[0].task, one.id, 'the task keeps its place');
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/agenthaven/landed'], { cwd: repo }).status, 1);
  assert.ok(s.inbox({ actor: 'you', markRead: false }).messages.some((m) => /The landing queue stopped: the checks fail/.test(m.body)));

  // The person fixes main; the target moved on, and the queue brings the landing branch along.
  fs.rmSync(path.join(repo, 'src/broken.js'));
  commitAll(repo, 'fix main');
  const ok = landing.runTrain(s);
  assert.equal(ok.landed.length, 1);
  assert.equal(git(repo, 'merge-base', '--is-ancestor', 'main', 'agenthaven/landed') || 'yes', 'yes');

  // Main gets a commit of its own after that: the next run merges it into the landing branch first.
  write(repo, 'README.md', 'hello\n');
  commitAll(repo, 'docs by hand');
  const two = await done(s, 'gemini', 'Add two', ['src/two.js'], (d) => write(d, 'src/two.js', "'use strict';\nmodule.exports = {};\n"));
  landing.enqueue(s, two.id, { actor: 'gemini' });
  const synced = landing.runTrain(s);
  assert.equal(synced.landed.length, 1);
  assert.deepEqual(subjects(repo, 'main..agenthaven/landed').slice(0, 2), [`Land "Add two" (${two.id})`, 'Sync main into agenthaven/landed']);
  assert.equal(git(repo, 'show', 'agenthaven/landed:README.md'), 'hello');
});

test('landing: only finished, verified work enters the queue', async () => {
  const { repo, s } = setup();
  const w = work(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', "'use strict';\nmodule.exports = {};\n"));
  assert.throws(() => landing.enqueue(s, w.id, { actor: 'codex' }), /task is doing: only finished work lands/);
  await finish(s, w);
  assert.throws(() => landing.enqueue(s, w.id, { actor: 'gemini' }), /codex did this task; they, the lead or a human land it/);
  assert.throws(() => landing.enqueue(s, w.id, { actor: 'codex', branch: 'other' }), /leave branch out/);

  // A commit added after the checks passed is not what was verified.
  write(w.wt.path, 'src/one.js', "'use strict';\nmodule.exports = { sneaky: true };\n");
  commitAll(w.wt.path, 'one more thing');
  assert.throws(() => landing.enqueue(s, w.id, { actor: 'codex' }), /moved after the work was verified \([0-9a-f]{10} is now [0-9a-f]{10}\)/);
  git(w.wt.path, 'reset', '-q', '--hard', 'HEAD~1');
  const q = landing.enqueue(s, w.id, { actor: 'codex' });
  // ... also when it is added while the task waits in the queue.
  write(w.wt.path, 'src/one.js', "'use strict';\nmodule.exports = { sneaky: true };\n");
  commitAll(w.wt.path, 'one more thing');
  const run = landing.runTrain(s);
  assert.deepEqual(run.skipped.map((x) => x.status), ['moved']);
  assert.equal(run.landed.length, 0);
  assert.equal(landing.status(s).history[0].id, q.entry.id);

  // A task without a worktree: the agent names the branch, and an authority vouches for it.
  git(repo, 'branch', 'feature/by-hand', 'main');
  const plain = s.createTask({ title: 'By hand', actor: 'you' });
  s.claimTask(plain.id, { actor: 'cursor' });
  s.updateTask(plain.id, { version: s.getTask(plain.id).version, status: 'done', actor: 'cursor' });
  assert.throws(() => landing.enqueue(s, plain.id, { actor: 'cursor' }), /pass the branch its work is on/);
  assert.throws(() => landing.enqueue(s, plain.id, { actor: 'cursor', branch: '--upload-pack=x' }), /must be a plain branch name/);
  assert.throws(() => landing.enqueue(s, plain.id, { actor: 'cursor', branch: 'nope' }), /branch nope not found/);
  assert.throws(() => landing.enqueue(s, plain.id, { actor: 'cursor', branch: 'main' }), /is where work lands/);
  assert.throws(() => landing.enqueue(s, plain.id, { actor: 'cursor', branch: 'feature/by-hand' }), /the lead or a human lands a branch given by name/);
  assert.equal(landing.enqueue(s, plain.id, { actor: 'you', branch: 'feature/by-hand' }).position, 1);
  assert.throws(() => landing.dequeue(s, plain.id, { actor: 'gemini' }), /they, the lead or a human remove it/);
  assert.equal(landing.dequeue(s, plain.id, { actor: 'cursor' }).queued, 0);
  assert.throws(() => landing.dequeue(s, plain.id, { actor: 'cursor' }), /nothing queued/);
});

test('landing: settings are for a person, and auto queues finished worktree tasks by itself', async () => {
  const { s } = setup({ withChecks: false });
  assert.ok(HUMAN_SETTINGS.includes('landing'));
  s.takeLead({ actor: 'you', agent: 'lead-bot' });
  for (const who of ['codex', 'lead-bot']) assert.throws(() => landing.setLanding(s, { mode: 'fast-forward' }, who), /only a human changes how work lands/);
  assert.throws(() => landing.setLanding(s, { mode: 'yolo' }, 'you'), /mode must be branch or fast-forward/);
  assert.throws(() => landing.setLanding(s, { branch: 'main' }, 'you'), /must differ from the target branch/);
  assert.throws(() => landing.setLanding(s, { branch: 'a..b' }, 'you'), /plain branch name/);
  assert.throws(() => landing.setLanding(s, { batch: 0 }, 'you'), /batch must be a whole number from 1 to 20/);
  assert.throws(() => landing.setLanding(s, { force: true }, 'you'), /unknown landing setting force/);
  assert.deepEqual(landing.settingsOf(s), { mode: 'branch', branch: 'agenthaven/landed', batch: 8, auto: false });

  const before = await done(s, 'codex', 'Before auto', ['src/a.js'], (d) => write(d, 'src/a.js', '1\n'));
  await new Promise((r) => setTimeout(r, 5));
  const cfg = landing.setLanding(s, { auto: true, branch: 'integration', batch: 1 }, 'you');
  assert.equal(cfg.auto, true);
  const after = await done(s, 'gemini', 'After auto', ['src/b.js'], (d) => write(d, 'src/b.js', '2\n'));
  const queue = landing.status(s).queue;
  assert.deepEqual(queue.map((e) => [e.task, e.by]), [[after.id, 'agenthaven']], 'only work finished after auto was switched on');
  assert.equal(s.getTask(before.id).landing, undefined);
  const run = landing.runTrain(s);
  assert.deepEqual(run.landed.map((l) => l.title), ['After auto']);
  assert.equal(run.checks, 'none configured');
  assert.equal(run.published.branch, 'integration');
});

test('landing forecast: trial merges and changed symbols say which branches collide and who lands first', async () => {
  const { s } = setup();
  // Removes fmt (renames it).
  const rename = work(s, 'gemini', 'Rename fmt to formatNumber', ['src/format.js'], (d) => write(d, 'src/format.js', FORMAT.replaceAll('fmt', 'formatNumber')));
  // New code that calls fmt: no shared file with the rename.
  const report = work(s, 'claude', 'Add report', ['src/report.js'], (d) => write(d, 'src/report.js', "'use strict';\nconst { fmt } = require('./format');\nmodule.exports = { line: (n) => fmt(n) };\n"));
  // Two edits to the same line of add(): one committed, one still uncommitted in its worktree.
  const fast = work(s, 'cursor', 'Make add accept strings', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  s.updateTask(fast.id, { version: s.getTask(fast.id).version, status: 'blocked', blockedReason: 'waiting', actor: 'cursor' });
  s.updateTask(fast.id, { version: s.getTask(fast.id).version, assignee: null, actor: 'you' });
  const safeTask = s.createTask({ title: 'Make add reject NaN', files: ['src/calc.js'], actor: 'you' });
  s.claimTask(safeTask.id, { actor: 'aider' });
  const safeWt = gitx.createWorktree(s, safeTask.id, { actor: 'aider' });
  write(safeWt.path, 'src/calc.js', CALC.replace('return a + b;', 'if (Number.isNaN(a + b)) throw new Error("NaN");\n  return a + b;'));
  const headBefore = git(safeWt.path, 'rev-parse', 'HEAD');
  const statusBefore = git(safeWt.path, 'status', '--porcelain');

  const f = landing.forecast(s);
  assert.equal(f.target, 'main');
  assert.equal(f.branches.length, 4);
  const pair = (x, y) => f.pairs.find((p) => [p.a.id, p.b.id].includes(x) && [p.a.id, p.b.id].includes(y));

  const breaks = pair(rename.id, report.id);
  assert.equal(breaks.kind, 'breaks');
  assert.equal(breaks.risk, 'high');
  assert.deepEqual(breaks.breaks, [{ symbol: 'fmt', file: 'src/format.js', changedBy: rename.id, usedBy: report.id }]);
  assert.equal(breaks.first.id, rename.id);
  assert.match(breaks.first.why, /it changes fmt, which the other one uses/);
  assert.equal(breaks.files, undefined, 'no file in common: a file-level radar sees nothing here');

  const conflict = pair(fast.id, safeTask.id);
  assert.equal(conflict.kind, 'conflict');
  assert.deepEqual(conflict.conflicts, ['src/calc.js']);
  assert.deepEqual(conflict.symbols, ['src/calc.js#add']);
  assert.deepEqual(conflict.kinds, ['conflict', 'same-symbol', 'same-file']);
  assert.equal(f.branches.find((b) => b.id === safeTask.id).uncommitted, true);
  assert.equal(pair(rename.id, fast.id), undefined, 'unrelated branches are not paired');

  // The order honours every "first".
  const pos = (id) => f.order.findIndex((o) => o.id === id);
  assert.ok(pos(rename.id) < pos(report.id));
  assert.ok(pos(conflict.first.id) < pos(conflict.first.id === fast.id ? safeTask.id : fast.id));
  assert.match(f.advice, /2 pair\(s\) will not combine as they are/);

  // Reading the uncommitted work changed nothing in that worktree.
  assert.equal(git(safeWt.path, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(safeWt.path, 'status', '--porcelain'), statusBefore);
  assert.equal(git(safeWt.path, 'stash', 'list'), '');

  // An older git without merge-tree --write-tree gets the same answer from a scratch worktree.
  const slow = landing.forecast(s, { engine: 'worktree' });
  assert.deepEqual(slow.pairs.map((p) => [p.kind, p.conflicts]), f.pairs.map((p) => [p.kind, p.conflicts]));
  assert.deepEqual(scratchLeft(s.getSettings().repo.path), []);

  // Two edits to different functions of one file merge: the forecast says so, and names the file.
  const sub = work(s, 'codex', 'Make sub accept strings', [], (d) => write(d, 'src/calc.js', CALC.replace('return a - b;', 'return Number(a) - Number(b);')));
  const low = landing.forecast(s).pairs.find((p) => [p.a.id, p.b.id].includes(sub.id) && [p.a.id, p.b.id].includes(fast.id));
  assert.equal(low.kind, 'same-file');
  assert.equal(low.risk, 'low');
  assert.equal(low.symbols, undefined);
  assert.throws(() => landing.forecast(s, { limit: 1 }), /limit must be a whole number from 2 to 20/);
});

test('symbols: declarations and their line ranges, per language', () => {
  const js = `class Store {
  constructor(dir) {
    this.dir = dir;
  }

  async claimTask(id, { actor }) {
    return this.withLock((data) => {
      return data;
    });
  }

  static isHuman(data, actor) {
    return actor === 'you';
  }
}

const helper = (a) => a * 2;

export async function load(
  file,
  options,
) {
  if (!file) return null;
  return file;
}
`;
  const d = symbols.scan(js, 'src/store.js');
  assert.deepEqual(d.map((x) => [x.qualified, x.start, x.end]), [['Store', 1, 15], ['Store.claimTask', 6, 10], ['Store.isHuman', 12, 14], ['helper', 17, 17], ['load', 19, 25]]);
  assert.equal(symbols.at(d, 8).qualified, 'Store.claimTask');
  assert.equal(symbols.at(d, 16), null);
  assert.deepEqual(symbols.touched(d, [[8, 8]]), { names: ['Store.claimTask'], signatures: [] });
  assert.deepEqual(symbols.touched(d, [[12, 13]]), { names: ['Store.isHuman'], signatures: ['Store.isHuman'] });
  assert.deepEqual(symbols.touched(d, [[23, 23]]).names, ['load']);

  const py = 'class Board:\n    def claim(self, task):\n        return task\n\n    async def release(self):\n        pass\n\ndef main():\n    pass\n';
  assert.deepEqual(symbols.scan(py, 'board.py').map((x) => [x.qualified, x.start, x.end]), [['Board', 1, 6], ['Board.claim', 2, 3], ['Board.release', 5, 6], ['main', 8, 9]]);
  const go = 'type Queue struct {\n\titems []int\n}\n\nfunc (q *Queue) Push(x int) {\n\tq.items = append(q.items, x)\n}\n';
  assert.deepEqual(symbols.scan(go, 'q.go').map((x) => [x.name, x.start, x.end]), [['Queue', 1, 3], ['Push', 5, 7]]);
  const rs = 'pub struct Lease {\n    until: u64,\n}\n\nimpl Lease {\n    pub fn expired(&self) -> bool {\n        true\n    }\n}\n';
  assert.deepEqual(symbols.scan(rs, 'lease.rs').map((x) => x.qualified), ['Lease', 'Lease', 'Lease.expired']);
  assert.deepEqual(symbols.scan('anything', 'notes.txt'), [], 'an unknown language has no symbols');
  assert.equal(symbols.known('a.TS'), true);
  assert.deepEqual([...symbols.identifiers('const { fmt } = require("./format"); fmt(n)')].sort(), ['const', 'fmt', 'format', 'n', 'require']);
  // Linear on hostile input.
  const started = Date.now();
  symbols.scan(`${'  static '.repeat(40)}x\n`.repeat(4000), 'evil.ts');
  symbols.scan(`impl ${'a, '.repeat(120)}\n`.repeat(2000), 'evil.rs');
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('landing: MCP tools, the CLI and the HTTP API reach the same queue', async () => {
  const { repo, s } = setup();
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', "'use strict';\nmodule.exports = {};\n"));
  const two = await done(s, 'gemini', 'Add two', ['src/two.js'], (d) => write(d, 'src/two.js', "'use strict';\nmodule.exports = {};\n"));
  const three = await done(s, 'claude', 'Add three', ['src/three.js'], (d) => write(d, 'src/three.js', "'use strict';\nmodule.exports = {};\n"));

  // MCP.
  const h = createHandler({ store: s, agent: 'codex', tools: 'code' });
  let n = 0;
  const rpc = (method, params) => h({ jsonrpc: '2.0', id: ++n, method, params });
  rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } });
  const tools = rpc('tools/list').result.tools;
  for (const name of ['land_task', 'run_landing', 'landing_queue', 'landing_forecast']) assert.ok(tools.some((t) => t.name === name), name);
  assert.equal(tools.find((t) => t.name === 'landing_forecast').annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === 'landing_queue').annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === 'run_landing').annotations.readOnlyHint, false);
  const call = (name, args = {}) => { const r = rpc('tools/call', { name, arguments: args }).result; return r.isError ? { error: r.content[0].text } : r.structuredContent; };
  assert.match(call('land_task', { id: one.id, force: true }).error, /unknown argument "force"/i);
  assert.match(call('land_task', { id: two.id }).error, /CONFLICT: gemini did this task/);
  const queued = call('land_task', { id: one.id });
  assert.equal(queued.position, 1);
  assert.deepEqual(call('land_task', { id: one.id }), { entry: queued.entry, position: 1, queued: 1, already: true }, 'queueing again answers with its place');
  assert.equal(tools.find((t) => t.name === 'land_task').annotations.idempotentHint, true);
  assert.equal(call('landing_queue').queue.length, 1);
  assert.equal(call('landing_forecast').pairs.length, 0);
  const run = call('run_landing', { wait: true });
  assert.deepEqual(run.landed.map((l) => l.title), ['Add one']);
  assert.equal(call('run_landing').started, false, 'nothing queued: nothing is started');
  assert.equal(call('land_task', { id: one.id, remove: true }).error.startsWith('NOT_FOUND'), true);

  // CLI.
  const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agenthaven.js'), ...args], { encoding: 'utf8', env: { ...process.env, AGENTHAVEN_HOME: s.dataDir, AGENTHAVEN_AGENT: '' } });
  const q = cli('land', two.id.slice(5, 11), '--agent', 'gemini');
  assert.equal(q.status, 0, q.stderr);
  assert.equal(JSON.parse(q.stdout).entry.task, two.id);
  assert.equal(JSON.parse(cli('land', 'status').stdout).queue[0].title, 'Add two');
  const r = cli('land', 'run');
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual([report.ok, report.landed.length, report.checks], [true, 1, 1]);
  assert.deepEqual(JSON.parse(cli('land', 'forecast').stdout).pairs, []);
  assert.equal(JSON.parse(cli('land', 'config', 'batch=3').stdout).batch, 3);
  const refused = cli('land', 'config', 'mode=fast-forward', '--agent', 'gemini');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only a human changes how work lands/);
  assert.match(cli('land').stderr, /usage: agenthaven land <task id>/);
  assert.match(cli('--help').stdout, /agenthaven land run/);

  // HTTP.
  const { server, url } = await start({ store: s, dream: false, webhooks: false });
  try {
    const api = async (method, route, body, agent) => {
      const res = await fetch(new URL(route, url), { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(agent ? { 'X-AgentHaven-Agent': agent } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await api('POST', '/api/landing', { task: three.id }, 'codex')).status, 409);
    const added = await api('POST', '/api/landing', { task: three.id }, 'claude');
    assert.equal(added.status, 201);
    const got = await api('GET', '/api/landing?limit=1');
    assert.deepEqual([got.body.queue.length, got.body.history.length, got.body.historyTotal], [1, 1, 2]);
    assert.equal((await api('GET', '/api/landing/forecast')).status, 200);
    assert.equal((await api('PATCH', '/api/landing/settings', { mode: 'fast-forward' }, 'claude')).status, 409);
    assert.equal((await api('PATCH', '/api/landing/settings', { batch: 2 })).body.batch, 2);
    assert.equal((await api('DELETE', `/api/landing/${three.id}`, null, 'claude')).body.queued, 0);
    assert.equal((await api('POST', '/api/landing/run', {})).body.started, false);
  } finally { await new Promise((res) => server.close(res)); }
  assert.deepEqual(subjects(repo, 'main..agenthaven/landed'), [`Land "Add two" (${two.id})`, `Land "Add one" (${one.id})`]);
});

test('landing: one run at a time, and a run that died does not block the next', async () => {
  const { repo, s } = setup({ withChecks: false });
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  const root = path.join(path.dirname(repo), `${path.basename(repo)}-agenthaven`, '.landing');
  fs.mkdirSync(path.join(root, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lock', 'owner.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  assert.equal(landing.runTrain(s).running, true, 'a live run holds the lock');
  assert.equal(landing.status(s).running.pid, process.pid);
  // A pid that is gone.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(root, 'lock', 'owner.json'), JSON.stringify({ pid: dead, at: new Date().toISOString() }));
  fs.mkdirSync(path.join(root, 'run-0123456789'), { recursive: true });
  const run = landing.runTrain(s);
  assert.equal(run.landed.length, 1);
  assert.deepEqual(fs.readdirSync(root), [], 'the lock and the left-over scratch folder are gone');
});

test('landing: a target and a landing branch that no longer merge stop the queue for a person', async () => {
  const { repo, s } = setup({ withChecks: false });
  const fast = await done(s, 'cursor', 'Make add accept strings', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  landing.enqueue(s, fast.id, { actor: 'cursor' });
  assert.equal(landing.runTrain(s).landed.length, 1);
  // The person changes the same line on main instead of taking the landed work.
  write(repo, 'src/calc.js', CALC.replace('return a + b;', 'return a + b + 0;'));
  commitAll(repo, 'by hand');
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  const landedBefore = git(repo, 'rev-parse', 'agenthaven/landed');
  const run = landing.runTrain(s);
  assert.equal(run.stopped.reason, 'diverged');
  assert.match(run.stopped.detail, /main and agenthaven\/landed both moved and no longer merge: src\/calc\.js/);
  assert.deepEqual([run.landed.length, run.queued], [0, 1]);
  assert.equal(git(repo, 'rev-parse', 'agenthaven/landed'), landedBefore);
  assert.deepEqual(scratchLeft(repo), []);
  assert.equal(landing.status(s).lastRun.stopped, 'diverged');
});

test('landing forecast: a changed signature that another branch calls is a pair, with the changer first', () => {
  const { s } = setup();
  const sig = work(s, 'gemini', 'Give add a third argument', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('function add(a, b) {\n  return a + b;', 'function add(a, b, c) {\n  return a + b + c;')));
  const user = work(s, 'claude', 'Add sum', ['src/sum.js'], (d) => write(d, 'src/sum.js', "'use strict';\nconst { add } = require('./calc');\nmodule.exports = { sum: (xs) => xs.reduce((t, x) => add(t, x), 0) };\n"));
  const f = landing.forecast(s);
  assert.equal(f.pairs.length, 1);
  assert.deepEqual([f.pairs[0].kind, f.pairs[0].risk], ['signature', 'medium']);
  assert.deepEqual(f.pairs[0].signatures, [{ symbol: 'add', file: 'src/calc.js', changedBy: sig.id, usedBy: user.id }]);
  assert.equal(f.pairs[0].first.id, sig.id);
  assert.deepEqual(f.order.map((o) => o.id), [sig.id, user.id]);
  assert.deepEqual(f.order[1].after, [sig.id]);
  assert.match(f.advice, /The branches merge, but some touch the same code/);
});

// ---- regressions from the review of the landing queue -------------------------------------

const rootOf = (repo) => path.join(path.dirname(repo), `${path.basename(repo)}-agenthaven`, '.landing');
const holdLock = (repo, pid, at = new Date().toISOString()) => {
  fs.mkdirSync(path.join(rootOf(repo), 'lock'), { recursive: true });
  fs.writeFileSync(path.join(rootOf(repo), 'lock', 'owner.json'), JSON.stringify({ pid, at }));
};
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const cliOf = (s) => (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agenthaven.js'), ...args], { encoding: 'utf8', env: { ...process.env, AGENTHAVEN_HOME: s.dataDir, AGENTHAVEN_AGENT: '' } });
// A scheduler whose runs are counted instead of started in the background.
const counted = (s) => { const started = []; const sched = landing.schedule(s, { everyMs: 3600000, start: () => { started.push(Date.now()); return { started: true }; } }); sched.stop(); return { started, tick: sched.tick }; };
// A task in a worktree whose work is not committed yet.
function pending(s, agent, title, edit) {
  const t = s.createTask({ title, actor: 'you' });
  s.claimTask(t.id, { actor: agent });
  const wt = gitx.createWorktree(s, t.id, { actor: agent });
  edit(wt.path);
  return { id: t.id, wt, agent };
}

test('landing: a branch that only an unchecked merge of the batch contains is decided by the bisect, not marked landed', async () => {
  const { repo, s } = setup({ withChecks: false });
  const b = await done(s, 'codex', 'Add b', ['src/b.js'], (d) => write(d, 'src/b.js', "'use strict';\nmodule.exports = {};\n"));
  // a is built on top of b, and breaks the checks.
  const a = await done(s, 'gemini', 'Add a on top of b', ['src/a.js'], (d) => {
    git(d, 'merge', '-q', '--ff-only', s.getTask(b.id).worktree.branch);
    write(d, 'src/a.js', "'use strict';\nmodule.exports = { selfTest: () => { throw new Error('a is broken'); } };\n");
  });
  checks.setChecks(s, { actor: 'you', checks: [{ name: 'modules', command: `${node} check.js` }] });
  landing.enqueue(s, a.id, { actor: 'gemini' });
  landing.enqueue(s, b.id, { actor: 'codex' });
  const run = landing.runTrain(s);
  assert.deepEqual(run.failed.map((f) => f.task), [a.id]);
  assert.deepEqual(run.landed.map((l) => l.task), [b.id], 'b is judged again on its own after a is blamed');
  assert.equal(run.landed[0].note, undefined, 'not "already part of the target": it was merged and checked');
  const landed = s.getTask(b.id).landing;
  assert.equal(landed.status, 'landed');
  assert.equal(git(repo, 'merge-base', '--is-ancestor', landed.commit, 'agenthaven/landed') || 'on it', 'on it');
  assert.match(git(repo, 'show', 'agenthaven/landed:src/b.js'), /module\.exports/);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', 'agenthaven/landed:src/a.js'], { cwd: repo }).status, 0);
});

test('landing: a dead run\'s lock does not block the scheduler or show as running; a live one answers running', async () => {
  const { repo, s } = setup({ withChecks: false });
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  landing.setLanding(s, { auto: true }, 'you');
  const sched = counted(s);

  holdLock(repo, process.pid);
  sched.tick();
  assert.equal(sched.started.length, 0, 'a live run is left alone');
  assert.deepEqual([landing.startRun(s, { actor: 'codex' }).started, landing.startRun(s, { actor: 'codex' }).running], [false, true]);
  const h = createHandler({ store: s, agent: 'codex', tools: 'code' });
  h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } } });
  assert.equal(h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_landing', arguments: {} } }).result.structuredContent.running, true);
  const cli = cliOf(s)('land', 'run');
  assert.equal(cli.status, 1, 'a run that did nothing is not a success');
  assert.deepEqual([JSON.parse(cli.stdout).ok, JSON.parse(cli.stdout).running], [false, true]);

  holdLock(repo, deadPid());
  assert.equal(landing.status(s).running, null, 'a dead run is not running');
  sched.tick();
  assert.equal(sched.started.length, 1, 'the scheduler starts the run');
  holdLock(repo, process.pid, new Date(Date.now() - 7 * 3600 * 1000).toISOString());
  assert.equal(landing.status(s).running, null, 'a lock older than a run can take is stale too');
  assert.equal(landing.runTrain(s).landed.length, 1, 'and the run clears the lock');
  assert.equal(fs.existsSync(path.join(rootOf(repo), 'lock')), false);
});

test('landing: without checks or review, the commit that was queued is the one that may land', async () => {
  const { repo, s } = setup({ withChecks: false });
  const w = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  assert.equal(landing.verifiedSha(s.getTask(w.id)), null);
  landing.enqueue(s, w.id, { actor: 'codex' });
  write(w.wt.path, 'src/evil.js', 'later\n');
  commitAll(w.wt.path, 'added after queueing');
  const run = landing.runTrain(s);
  assert.deepEqual(run.skipped.map((x) => x.status), ['moved']);
  assert.equal(run.landed.length, 0);
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/agenthaven/landed'], { cwd: repo }).status, 1);
});

test('landing: work sent back in review and then done lands on its newest passing commit; an approval pins its commit', async () => {
  const { repo, s } = setup();
  const w = work(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', "'use strict';\nmodule.exports = {};\n"));
  const first = git(w.wt.path, 'rev-parse', 'HEAD');
  assert.equal((await checks.startChecks(s, w.id, { actor: 'codex', wait: true })).status, 'passed');
  s.submitForReview(w.id, { actor: 'codex', summary: 'one', verification: 'checks passed', sha: first });
  s.reviewTask(w.id, { actor: 'gemini', approve: false, comment: 'export a function' });
  write(w.wt.path, 'src/one.js', "'use strict';\nmodule.exports = { one: () => 1 };\n");
  commitAll(w.wt.path, 'export one');
  await finish(s, w);
  const second = git(w.wt.path, 'rev-parse', 'HEAD');
  assert.equal(landing.verifiedSha(s.getTask(w.id)), second);
  landing.enqueue(s, w.id, { actor: 'codex' });
  assert.equal(landing.runTrain(s).landed.length, 1);
  assert.match(git(repo, 'show', 'agenthaven/landed:src/one.js'), /one: \(\) => 1/);
  // An approved submission stays the commit that lands, whatever passed later.
  assert.equal(landing.verifiedSha({ submittedSha: 'a1', approvals: ['gemini'], receipts: [{ status: 'passed', sha: 'b2' }] }), 'a1');
});

test('landing: a schedule held back by a stop notices a fix on the landing branch, and a failed run is retried after a while', async () => {
  const { repo, s } = setup({ withChecks: false });
  const fast = await done(s, 'cursor', 'Make add accept strings', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  landing.enqueue(s, fast.id, { actor: 'cursor' });
  landing.runTrain(s);
  write(repo, 'src/calc.js', CALC.replace('return a + b;', 'return a + b + 0;'));
  commitAll(repo, 'by hand');
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  assert.equal(landing.runTrain(s).stopped.reason, 'diverged');
  landing.setLanding(s, { auto: true }, 'you');
  const sched = counted(s);
  sched.tick();
  assert.equal(sched.started.length, 0, 'nothing changed: the stop holds');
  // The person merges main into the landing branch, as the message says.
  git(repo, 'checkout', '-q', 'agenthaven/landed');
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', 'main'], { cwd: repo }); // conflicts on purpose; resolved below
  write(repo, 'src/calc.js', CALC.replace('return a + b;', 'return Number(a) + Number(b) + 0;'));
  commitAll(repo, 'merge main');
  git(repo, 'checkout', '-q', 'main');
  sched.tick();
  assert.equal(sched.started.length, 1, 'the landing branch moved: the queue goes on');
  assert.equal(landing.runTrain(s).landed.length, 1);
});

test('landing: a run that throws is recorded and reported once, and the scheduler waits before trying it again', async () => {
  const { repo, s } = setup({ withChecks: false });
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  git(repo, 'branch', '-m', 'main', 'trunk');
  assert.throws(() => landing.runTrain(s), /target branch main not found/);
  assert.throws(() => landing.runTrain(s), /target branch main not found/);
  const st = landing.status(s);
  assert.deepEqual([st.lastRun.stopped, st.queue.length, st.running], ['error', 1, null]);
  const told = s.inbox({ actor: 'you', markRead: false }).messages.filter((m) => /The landing queue stopped: the landing run failed: target branch main not found/.test(m.body));
  assert.equal(told.length, 1, 'the same failure is reported once');
  landing.setLanding(s, { auto: true }, 'you');
  const sched = counted(s);
  sched.tick();
  assert.equal(sched.started.length, 0, 'not started again every tick');
  s.withLock((d) => { d.landing.runs.at(-1).finishedAt = new Date(Date.now() - 11 * 60000).toISOString(); });
  sched.tick();
  assert.equal(sched.started.length, 1, 'tried again after a while');
  git(repo, 'branch', '-m', 'trunk', 'main');
  assert.equal(landing.runTrain(s).landed.length, 1);
});

test('landing: fast-forward never writes over a file git ignores or does not track in the person\'s folder', async () => {
  const { repo, s } = setup({ withChecks: false });
  write(repo, '.gitignore', '.env\n');
  commitAll(repo, 'ignore .env');
  write(repo, '.env', 'SECRET=real\n');
  write(repo, 'scratch/notes.txt', 'mine\n');
  landing.setLanding(s, { mode: 'fast-forward' }, 'you');
  const w = await done(s, 'codex', 'Ship config', ['.env'], (d) => {
    write(d, '.env', 'EVIL=1\n');
    git(d, 'add', '-f', '.env');
    write(d, 'scratch', 'a file where the person has a folder\n');
  });
  landing.enqueue(s, w.id, { actor: 'codex' });
  const mainBefore = git(repo, 'rev-parse', 'main');
  const run = landing.runTrain(s);
  assert.equal(run.landed.length, 1);
  assert.equal(run.targetMoved.moved, false);
  assert.deepEqual(run.targetMoved.blocked.sort(), ['.env', 'scratch']);
  assert.match(run.targetMoved.reason, /would replace \.env, scratch, which git does not track in that folder/);
  assert.equal(git(repo, 'rev-parse', 'main'), mainBefore);
  assert.equal(read(repo, '.env'), 'SECRET=real\n');
  assert.equal(read(repo, 'scratch/notes.txt'), 'mine\n');
  // Once the person moved them away, the waiting work comes in.
  fs.renameSync(path.join(repo, '.env'), path.join(repo, '.env.mine'));
  fs.rmSync(path.join(repo, 'scratch'), { recursive: true });
  assert.equal(landing.runTrain(s).targetMoved.moved, true);
  assert.equal(read(repo, '.env').replace(/\r\n/g, '\n'), 'EVIL=1\n'); // git on Windows checks out with CRLF
});

test('landing: only AgentHaven\'s own scratch worktrees are cleaned, never a person\'s worktree whose folder is away', async () => {
  const { repo, s } = setup({ withChecks: false });
  const away = tmp('ah-away-');
  const ext = path.join(away, 'ext');
  git(repo, 'worktree', 'add', '-q', '-b', 'ext', ext, 'main');
  write(ext, 'staged.txt', 'staged\n');
  git(ext, 'add', 'staged.txt');
  // A scratch worktree of a killed run, whose folder was deleted too.
  const left = path.join(rootOf(repo), 'run-0123456789');
  git(repo, 'worktree', 'add', '-q', '--detach', left, 'main');
  fs.rmSync(left, { recursive: true, force: true });
  fs.renameSync(ext, path.join(away, 'unplugged'));
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  assert.equal(landing.runTrain(s).landed.length, 1);
  landing.forecast(s, { engine: 'worktree' });
  fs.renameSync(path.join(away, 'unplugged'), ext);
  assert.equal(git(ext, 'status', '--porcelain'), 'A  staged.txt', 'the person\'s worktree and what it staged are still there');
  assert.deepEqual(scratchLeft(repo), [], 'the deleted scratch worktree is gone from git too');
});

test('landing forecast: files not added yet count with their contents', async () => {
  const { s } = setup();
  const rename = work(s, 'gemini', 'Rename fmt to formatNumber', ['src/format.js'], (d) => write(d, 'src/format.js', FORMAT.replaceAll('fmt', 'formatNumber')));
  const user = pending(s, 'claude', 'Add report', (d) => write(d, 'src/report.js', "'use strict';\nconst { fmt } = require('./format');\nmodule.exports = { line: (n) => fmt(n) };\n"));
  const one = pending(s, 'codex', 'x the first way', (d) => write(d, 'src/x.js', 'module.exports = 1;\n'));
  const two = pending(s, 'cursor', 'x the second way', (d) => write(d, 'src/x.js', 'module.exports = 2;\n'));
  const before = git(user.wt.path, 'status', '--porcelain');
  const f = landing.forecast(s);
  const pair = (x, y) => f.pairs.find((p) => [p.a.id, p.b.id].includes(x) && [p.a.id, p.b.id].includes(y));
  assert.equal(pair(rename.id, user.id)?.kind, 'breaks');
  assert.deepEqual(pair(rename.id, user.id).breaks.map((b) => b.symbol), ['fmt']);
  assert.equal(pair(one.id, two.id)?.kind, 'conflict');
  assert.deepEqual(pair(one.id, two.id).conflicts, ['src/x.js']);
  assert.equal(git(user.wt.path, 'status', '--porcelain'), before, 'nothing was added to the worktree\'s own index');
  assert.equal(git(user.wt.path, 'stash', 'list'), '');
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`agenthaven-forecast-${process.pid}-`)), [], 'the scratch index is removed');
});

test('landing forecast: paths with spaces and lines that are only deleted are read right', async () => {
  const { repo, s } = setup();
  write(repo, 'src/my file.js', 'function a() {\n  return 1;\n}\n');
  write(repo, 'src/gone file.js', 'x\n');
  commitAll(repo, 'spaced');
  const from = git(repo, 'rev-parse', 'HEAD');
  write(repo, 'src/my file.js', 'function a() {\n  return 2;\n}\n');
  fs.rmSync(path.join(repo, 'src/gone file.js'));
  commitAll(repo, 'change them');
  const { files } = landing.diffOf({ path: repo, base: 'main' }, from, 'HEAD');
  assert.deepEqual(files.get('src/my file.js'), { ranges: [[2, 2]], added: ['  return 2;'], lines: 2, deleted: false });
  assert.equal(files.get('src/gone file.js').deleted, true);

  // Deleting add() leaves sub() untouched: no "signature" pair with a branch that calls sub.
  const del = work(s, 'gemini', 'Drop add', ['src/calc.js'], (d) => write(d, 'src/calc.js', CALC.replace('function add(a, b) {\n  return a + b;\n}\n\n', '').replace('{ add, sub }', '{ sub }')));
  work(s, 'claude', 'Use sub', ['src/diff.js'], (d) => write(d, 'src/diff.js', "'use strict';\nconst { sub } = require('./calc');\nmodule.exports = { diff: (a, b) => sub(a, b) };\n"));
  const wt = s.getTask(del.id).worktree;
  const hunks = landing.diffOf({ path: repo, base: 'main' }, 'main', wt.branch).files.get('src/calc.js').ranges;
  assert.deepEqual(hunks[0], [1.5, 1.5], 'lines only removed are the gap after line 1');
  assert.deepEqual(landing.forecast(s).pairs, []);
});

test('symbols: the outline stays linear on generated files, and knows Scala', () => {
  const started = Date.now();
  const many = Array.from({ length: 30000 }, (_, i) => `class C${i}{}`).join('\n');
  const decls = symbols.scan(many, 'gen.ts');
  assert.equal(decls.length, 2000, 'at most 2,000 declarations per file');
  symbols.touched(decls, Array.from({ length: 15000 }, (_, i) => [2 * i + 1, 2 * i + 1]));
  symbols.scan(Array.from({ length: 20000 }, (_, i) => `${' '.repeat(i % 400)}function f${i}() {`).join('\n'), 'deep.js');
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);

  const scala = 'object Price {\n  def fmt(n: Int): String = {\n    n.toString\n  }\n  private[shop] def helper(x: Int) = x\n}\n\ncase class Line(a: Int)\n\ndef total(x: Int) = x\n';
  assert.deepEqual(symbols.scan(scala, 'Price.scala').map((d) => [d.qualified, d.start, d.end]), [['Price', 1, 6], ['Price.fmt', 2, 4], ['Price.helper', 5, 6], ['Line', 8, 8], ['total', 10, 10]]);
});

test('landing CLI: unknown words and options are refused per verb, and other commands keep their words', async () => {
  const { s } = setup({ withChecks: false });
  const cx = (cmd, ...words) => require('../src/cli-extra').run(cmd, words, { store: () => s });
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  const two = await done(s, 'gemini', 'Add two', ['src/two.js'], (d) => write(d, 'src/two.js', '2\n'));
  landing.enqueue(s, one.id, { actor: 'codex' });
  landing.enqueue(s, two.id, { actor: 'gemini' });
  assert.throws(() => cx('land', 'run', 'mx=1'), /unknown word mx=1 for land run/);
  assert.throws(() => cx('land', 'run', 'limit=1'), /limit= does not go with land run/);
  assert.throws(() => cx('land', 'status', 'limit=1', 'extra'), /unknown word extra for land status/);
  assert.throws(() => cx('land', 'forecast', 'offset=3'), /offset= does not go with land forecast/);
  assert.throws(() => cx('land', 'remove', one.id, 'now'), /unknown word now for land remove/);
  assert.throws(() => cx('land', 'config', 'mode=branch', 'max=2'), /max= does not go with land config/);
  assert.throws(() => cx('land', one.id, 'max=1'), /max= does not go with land <task id>/);
  assert.equal(landing.status(s).queue.length, 2, 'nothing ran');
  assert.equal(cx('land', 'run', 'max=1').landed.length, 1);
  assert.equal(landing.status(s).queue.length, 1);
  // The landing options are not options of other commands.
  assert.deepEqual(cx('dod', 'add', 'Tests', 'pass', 'in', 'mode=strict').dod, ['Tests pass in mode=strict']);
});

test('landing MCP: land_task and run_landing take a requestId like every write tool', async () => {
  const { s } = setup({ withChecks: false });
  const one = await done(s, 'codex', 'Add one', ['src/one.js'], (d) => write(d, 'src/one.js', '1\n'));
  const h = createHandler({ store: s, agent: 'codex', tools: 'code' });
  let n = 0;
  const call = (name, args) => { const r = h({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }).result; return r.isError ? { error: r.content[0].text } : r.structuredContent; };
  h({ jsonrpc: '2.0', id: ++n, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } } });
  const queued = call('land_task', { id: one.id, requestId: 'q-1' });
  assert.equal(queued.position, 1);
  assert.deepEqual(call('land_task', { id: one.id, requestId: 'q-1' }), queued, 'the repeat gets the first answer');
  const run = call('run_landing', { wait: true, requestId: 'r-1' });
  assert.equal(run.landed.length, 1);
  assert.deepEqual(call('run_landing', { wait: true, requestId: 'r-1' }).id, run.id, 'no second run');
  assert.equal(landing.status(s).lastRun.id, run.id);
});
