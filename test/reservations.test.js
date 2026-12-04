'use strict';
// File reservations (TTL, globs, tied to a task), the linear-time glob matcher
// and the git pre-commit guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { Store } = require('../src/store');
const glob = require('../src/glob');
const gitx = require('../src/git');
const reservations = require('../src/reservations');
const precommit = require('../src/precommit');
const hooks = require('../src/hooks');
const { createHandler, PROFILES } = require('../src/mcp');

const CLI = path.join(__dirname, '..', 'bin', 'agenthaven.js');
const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
function clocked() {
  const clock = { t: Date.now() };
  const s = new Store({ dataDir: tmp('ah-res-'), now: () => clock.t });
  return { s, clock, minutes: (n) => { clock.t += n * 60000; } };
}
const call = (h, name, args = {}) => {
  const r = h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

test('glob: the matcher accepts the same language as git.globToRe', () => {
  const globs = ['src/**/*.js', '**/*.md', 'docs/*.md', 'src/**', '**', '*', 'a?c', 'src/*/index.js', '**/test/**', 'src/**/a*b?.t*', '*.js', 'a/**/b/**/c', '**/**/x', 'a**b', '?', ''];
  const files = ['src/a.js', 'src/x/y/a.js', 'README.md', 'docs/a.md', 'docs/x/a.md', 'src', 'src/', 'abc', 'a/c', 'src/x/index.js', 'src/index.js', 'test/a', 'a/test/b/c', 'src/q/aXbY.txt',
    'a/b/c', 'a/x/b/y/z/c', 'x', 'q/r/x', 'ab', 'a/b', 'a', '', 'src/x/y/z.js.map'];
  for (const g of globs) for (const f of files) assert.equal(glob.match(g, f), gitx.globToRe(g).test(f), `${JSON.stringify(g)} on ${JSON.stringify(f)}`);
});

test('glob: a pattern that makes a backtracking RegExp crawl is matched in linear time', () => {
  const pattern = `${'*a'.repeat(40)}*b`;
  const file = 'a'.repeat(5000);
  const t0 = process.hrtime.bigint();
  assert.equal(glob.match(pattern, file), false);
  assert.equal(glob.match(`${'**/'.repeat(30)}x`, `${'a/'.repeat(2000)}y`), false);
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 2000, 'both matches finish well within two seconds');
});

test('glob: which paths and globs can name the same file', () => {
  assert.ok(glob.meets('src/**/*.js', 'src/a.js'));
  assert.ok(glob.meets('src', 'src/**/*.js'), 'a folder above the glob');
  assert.ok(glob.meets('src/sub', 'src/**/*.js'), 'a folder the glob reaches into');
  assert.ok(!glob.meets('src/sub', 'src/*.js'), '* does not reach into a subfolder');
  assert.ok(!glob.meets('src/a.ts', 'src/**/*.js'));
  assert.ok(!glob.meets('lib/a.js', 'src/**/*.js'));
  assert.ok(glob.meets('src/**/*.js', 'src/api/**'));
  assert.ok(!glob.meets('src/**/*.js', 'src/**/*.md'), 'different endings never meet');
  assert.ok(!glob.meets('src/**', 'docs/**'));
  assert.ok(glob.meets('**/*.md', 'docs/*.md'));
});

test('reservations: globs and paths block other agents until the TTL passes', () => {
  const { s, minutes } = clocked();
  const r = reservations.reserve(s, { actor: 'claude', globs: ['src/api/**'], paths: ['README.md'], ttlMinutes: 20 });
  assert.match(r.id, /^res_/);
  assert.deepEqual([r.paths, r.globs, r.task], [['README.md'], ['src/api/**'], null]);

  // Another agent cannot reserve, or claim work on, the same files.
  assert.throws(() => reservations.reserve(s, { actor: 'codex', paths: ['src/api/users.js'] }), /src\/api\/\*\* is reserved by claude until/);
  assert.throws(() => reservations.reserve(s, { actor: 'codex', globs: ['src/**/*.js'] }), /reserved by claude/);
  const t = s.createTask({ title: 'Users endpoint', files: ['src/api/users.js'], actor: 'codex' });
  assert.throws(() => s.claimTask(t.id, { actor: 'codex' }), /src\/api\/users\.js is reserved by claude until .* reservation res_/);
  assert.match(s.nextTask({ actor: 'codex' }).skipped[0], /reserved by claude/, 'next_task says why it skips the task');
  assert.equal(s.claimTask(t.id, { actor: 'claude' }).assignee, 'claude', 'the holder may claim it');
  s.handoff(t.id, { actor: 'claude', summary: 'back to the board' });

  // Renewing does not stack a second reservation.
  minutes(10);
  const again = reservations.reserve(s, { actor: 'claude', globs: ['src/api/**'], paths: ['README.md'], ttlMinutes: 20 });
  assert.equal(again.id, r.id);
  assert.equal(reservations.list(s).length, 1);
  assert.equal(reservations.list(s)[0].minutesLeft, 20);

  minutes(21);
  assert.deepEqual(reservations.list(s), [], 'gone after the TTL, without anyone releasing it');
  assert.equal(s.claimTask(t.id, { actor: 'codex' }).assignee, 'codex');
  const ended = s.activity({ limit: 20 }).find((e) => e.action === 'files.reservation_ended');
  assert.equal(ended.detail.reason, 'expired');
  assert.equal(ended.detail.agent, 'claude');
});

test('reservations: a reservation cannot take files another agent already works on', () => {
  const { s } = clocked();
  const t = s.createTask({ title: 'Parser', files: ['src/parser'], actor: 'codex' });
  s.claimTask(t.id, { actor: 'codex' });
  assert.throws(() => reservations.reserve(s, { actor: 'claude', globs: ['src/**/*.js'] }), /src\/parser is being worked on by codex in "Parser"/);
  assert.throws(() => reservations.reserve(s, { actor: 'claude', paths: ['src/parser/lex.js'] }), /being worked on by codex/);
  assert.ok(reservations.reserve(s, { actor: 'claude', globs: ['docs/**'] }).id);
});

test('reservations: tied to a task, they end with it (no orphans)', () => {
  const { s, minutes } = clocked();
  const t = s.createTask({ title: 'Refactor auth', files: ['src/auth.js'], actor: 'claude' });
  assert.throws(() => reservations.reserve(s, { actor: 'claude', globs: ['src/auth/**'], task: t.id }), /claim the task first/);
  s.claimTask(t.id, { actor: 'claude' });
  assert.throws(() => reservations.reserve(s, { actor: 'codex', globs: ['lib/**'], task: t.id }), /claude holds this task/);
  const r = reservations.reserve(s, { actor: 'claude', globs: ['src/auth/**'], task: t.id, ttlMinutes: 480 });
  assert.match(r.ends, /or sooner when "Refactor auth" is done or leaves your hands/);
  const ctxOther = s.createTask({ title: 'Login form', files: ['src/auth/form.js'], actor: 'codex' });
  assert.deepEqual(s.getContext(ctxOther.id, { actor: 'codex' }).reservationsNearby.map((x) => x.agent), ['claude']);

  // The lease runs out: the task returns to the board and the reservation goes with it.
  // (Someone else writes in between: a claim that runs out while the whole board was silent gets one more lease.)
  minutes(20);
  s.heartbeat({ actor: 'codex' });
  minutes(11);
  assert.equal(s.getTask(t.id).status, 'todo');
  assert.deepEqual(reservations.list(s), []);
  assert.match(s.activity({ limit: 20 }).find((e) => e.action === 'files.reservation_ended').detail.reason, /no longer held by claude/);

  // Done ends it too.
  s.claimTask(t.id, { actor: 'claude' });
  reservations.reserve(s, { actor: 'claude', paths: ['src/auth'], task: t.id });
  s.updateTask(t.id, { actor: 'claude', version: s.getTask(t.id).version, status: 'done' });
  assert.deepEqual(reservations.list(s), []);
});

test('reservations: release by id, by path, or all; only the holder, the lead or a human', () => {
  const { s } = clocked();
  const a = reservations.reserve(s, { actor: 'claude', globs: ['docs/**'] });
  reservations.reserve(s, { actor: 'claude', paths: ['src/a.js', 'src/b.js'] });
  reservations.reserve(s, { actor: 'claude', paths: ['Makefile'] });
  assert.throws(() => reservations.release(s, { actor: 'codex', id: a.id }), /claude holds reservation/);
  assert.throws(() => reservations.release(s, { actor: 'claude' }), /say what to release/);
  assert.deepEqual(reservations.release(s, { actor: 'codex', all: true }).released, [], 'all means all of yours');
  assert.equal(reservations.release(s, { actor: 'claude', paths: ['src/a.js'] }).left, 2);
  assert.deepEqual(reservations.release(s, { actor: 'you', id: a.id }).released, [a.id], 'a human releases anyone\'s');
  assert.throws(() => reservations.release(s, { actor: 'claude', id: a.id }), /not found/);
  assert.equal(reservations.release(s, { actor: 'claude', all: true }).released.length, 1);
});

test('reservations: input is checked', () => {
  const { s } = clocked();
  assert.throws(() => reservations.reserve(s, { actor: 'a' }), /give paths or globs/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: ['../outside'] }), /outside the project/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: ['/etc/passwd'] }), /outside the project/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: ['a\nb'] }), /control characters/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: ['x'], ttlMinutes: 0 }), /ttlMinutes must be a whole number from 1 to 480/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: ['x'], ttlMinutes: 9999 }), /ttlMinutes/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', globs: ['**'] }), /reserves the whole project/);
  assert.throws(() => reservations.reserve(s, { actor: 'a', paths: 'src' }), /paths must be a list/);
  assert.ok(reservations.reserve(s, { actor: 'you', globs: ['**'] }).id, 'a human may freeze the project');
  // A path given with a wildcard is treated as the glob it is, and Windows separators are normalised.
  const r = reservations.reserve(s, { actor: 'you', paths: ['.\\src\\*.js', './lib//x.js'] });
  assert.deepEqual([r.paths, r.globs], [['lib/x.js'], ['src/*.js']]);
});

test('reservations over MCP: in the code profile, with a declared schema, and the edit hook refuses reserved files', () => {
  const { s } = clocked();
  assert.ok(!PROFILES.core.includes('reserve_files'), 'core stays small');
  for (const name of ['reserve_files', 'release_files', 'list_reservations']) assert.ok(PROFILES.code.includes(name));
  const h = createHandler({ store: s, agent: 'claude', tools: 'code' });
  h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } });
  const tools = h({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  const tool = tools.find((t) => t.name === 'reserve_files');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['globs', 'paths', 'requestId', 'task', 'ttlMinutes']);
  assert.equal(tools.find((t) => t.name === 'list_reservations').annotations.readOnlyHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);

  const r = call(h, 'reserve_files', { globs: ['src/**/*.js'], ttlMinutes: 15 });
  assert.equal(r.agent, 'claude');
  assert.equal(call(h, 'list_reservations', { mine: true }).length, 1);

  const dir = tmp('ah-proj-');
  const deny = hooks.preToolUse(s, { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'src', 'deep', 'a.js') }, cwd: dir }, { agent: 'codex', projectDir: dir });
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(deny.hookSpecificOutput.permissionDecisionReason, /claude reserved src\/\*\*\/\*\.js until/);
  assert.equal(hooks.preToolUse(s, { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'src', 'a.md') }, cwd: dir }, { agent: 'codex', projectDir: dir }), null);

  assert.deepEqual(call(h, 'release_files', { id: r.id }).released, [r.id]);
  assert.match(call(h, 'release_files', {}).error, /INVALID: say what to release/);
});

// ---- pre-commit ------------------------------------------------------------------

function repoWithBoard() {
  const repo = tmp('ah-pc-');
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'src/a.js', 'a\n'); write(repo, 'docs/x.md', 'x\n'); write(repo, 'free.txt', 'f\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
  const home = tmp('ah-pc-home-');
  const s = new Store({ dataDir: home });
  const t = s.createTask({ title: 'Edit a', files: ['src/a.js'], actor: 'claude' });
  s.claimTask(t.id, { actor: 'claude' });
  reservations.reserve(s, { actor: 'claude', globs: ['docs/**'] });
  const env = { ...process.env, AGENTHAVEN_HOME: home, AGENTHAVEN_WORKSPACE: 'default' };
  delete env.AGENTHAVEN_AGENT;
  const cli = (args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: 'utf8', env: { ...env, ...extra } });
  return { repo, home, s, env, cli };
}

test('pre-commit: refuses staged files another agent claimed or reserved, and lets your own through', () => {
  const { repo, s, cli } = repoWithBoard();
  write(repo, 'src/a.js', 'changed\n'); write(repo, 'docs/x.md', 'changed\n'); write(repo, 'free.txt', 'changed\n');
  git(repo, 'add', 'free.txt');
  assert.deepEqual(precommit.check(s, { cwd: repo, agent: 'codex' }), { ok: true, staged: 1, as: ['codex'], blocked: [] });
  assert.equal(cli(['hook', 'pre-commit', '--agent', 'codex']).status, 0);

  git(repo, 'add', '-A');
  const res = precommit.check(s, { cwd: repo, agent: 'codex' });
  assert.equal(res.ok, false);
  assert.deepEqual(res.blocked.map((b) => b.file).sort(), ['docs/x.md', 'src/a.js']);
  assert.match(res.blocked.find((b) => b.file === 'src/a.js').why, /claude is working on src\/a\.js \(task task_\w+ "Edit a", doing\)/);
  assert.match(res.blocked.find((b) => b.file === 'docs/x.md').why, /reserved by claude until .* \(docs\/\*\*, reservation res_/);

  const refused = cli(['hook', 'pre-commit', '--agent', 'codex']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /AgentHaven: commit refused/);
  assert.match(refused.stderr, /src\/a\.js: claude is working on/);
  assert.match(refused.stderr, /git commit --no-verify/);
  assert.equal(refused.stdout, '');

  assert.equal(cli(['hook', 'pre-commit', '--agent', 'claude']).status, 0, 'the holder commits its own files');
  assert.equal(cli(['hook', 'pre-commit'], { AGENTHAVEN_AGENT: 'claude' }).status, 0, 'the name may come from the environment');
  const unknown = cli(['hook', 'pre-commit']);
  assert.equal(unknown.status, 1, 'an unknown committer is not the holder');
  assert.match(unknown.stderr, /does not know which agent is committing/);
});

test('pre-commit: fails open with a clear message when it cannot check', () => {
  const { home, env } = repoWithBoard();
  const notARepo = tmp('ah-pc-plain-');
  const out = spawnSync(process.execPath, [CLI, 'hook', 'pre-commit', '--agent', 'codex'], { cwd: notARepo, encoding: 'utf8', env });
  assert.equal(out.status, 0);
  assert.match(out.stderr, /AgentHaven pre-commit: could not check file claims \(.*\); the commit goes ahead\./);
  // A broken workspace file does not stop a commit either.
  fs.writeFileSync(path.join(home, 'default.json'), '{ not json');
  const broken = spawnSync(process.execPath, [CLI, 'hook', 'pre-commit', '--agent', 'codex'], { cwd: notARepo, encoding: 'utf8', env });
  assert.equal(broken.status, 0);
  assert.match(broken.stderr, /the commit goes ahead/);
});

test('install-pre-commit: writes the hook, updates its own, never overwrites someone else\'s, and git then refuses the commit', () => {
  const { repo, cli, env } = repoWithBoard();
  const first = cli(['hook', 'install-pre-commit', '--agent', 'codex']);
  assert.equal(first.status, 0, first.stderr);
  const info = JSON.parse(first.stdout);
  assert.equal(info.updated, false);
  assert.equal(info.agent, 'codex');
  const hook = fs.readFileSync(info.installed, 'utf8');
  assert.ok(hook.startsWith('#!/bin/sh\n') && hook.includes(precommit.MARKER));
  assert.match(hook, /hook pre-commit --workspace 'default' --agent 'codex'\n$/);
  assert.equal(JSON.parse(cli(['hook', 'install-pre-commit']).stdout).updated, true);

  // A path with a quote in it cannot break out of the script.
  assert.match(precommit.script({ workspace: 'default', node: "/opt/it's/node", bin: '/x/agenthaven.js' }), /exec '\/opt\/it'\\''s\/node' '\/x\/agenthaven\.js' hook pre-commit/);

  // Real git, real hook: codex cannot commit claude's file, claude can.
  cli(['hook', 'install-pre-commit', '--agent', 'codex']);
  write(repo, 'src/a.js', 'changed\n');
  git(repo, 'add', '-A');
  const commit = (extra = {}) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'edit'], { cwd: repo, encoding: 'utf8', env: { ...env, ...extra } });
  const blocked = commit();
  assert.equal(blocked.status, 1, 'git stops the commit');
  assert.match(blocked.stderr, /AgentHaven: commit refused/);
  assert.equal(git(repo, 'log', '--oneline').split('\n').length, 1);
  cli(['hook', 'install-pre-commit', '--agent', 'claude']);
  assert.equal(commit().status, 0, 'the holder commits');

  const foreign = path.join(path.dirname(info.installed), 'pre-commit');
  fs.writeFileSync(foreign, '#!/bin/sh\necho mine\n');
  const kept = cli(['hook', 'install-pre-commit']);
  assert.equal(kept.status, 1);
  assert.match(kept.stderr, /already exists and was not written by AgentHaven\. Add this line to it yourself:/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), '#!/bin/sh\necho mine\n');
});
