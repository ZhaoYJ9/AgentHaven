'use strict';
// #79: link / sync / unlink / instructions / board / config have library tests,
// but no test ran the real CLI switch. These tests start bin/agenthaven.js in a
// temporary AGENTHAVEN_HOME and a temporary shared folder, so a wrong argument
// index or a renamed setting fails CI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'agenthaven.js');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cli-cmds-'));
  const share = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cli-share-'));
  const env = { ...process.env, AGENTHAVEN_HOME: home, AGENTHAVEN_WORKSPACE: 'default' };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args],
    { cwd: home, encoding: 'utf8', env });
  return { home, share, run };
}

test('link writes the workboard files and refuses a missing folder', () => {
  const { share, run } = fixture();
  const missing = run('link');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /usage: agenthaven link <folder>/);

  const linked = run('link', share);
  assert.equal(linked.status, 0);
  assert.match(linked.stdout, /Linked workspace "default" to/);
  assert.match(linked.stdout, /WORKBOARD\.md/);
  assert.ok(fs.existsSync(path.join(share, 'WORKBOARD.md')), 'WORKBOARD.md was created');
  assert.ok(fs.existsSync(path.join(share, 'LOGBOOK.md')), 'LOGBOOK.md was created');
});

test('sync applies an Inbox line; board, instructions and config print their answers', () => {
  const { share, run } = fixture();
  assert.equal(run('link', share).status, 0);

  const boardFile = path.join(share, 'WORKBOARD.md');
  fs.appendFileSync(boardFile, '\nyou: new P1 Try the board\n');
  const sync = run('sync');
  assert.equal(sync.status, 0);
  assert.match(sync.stdout, /1 command\(s\) applied/);
  assert.match(sync.stdout, /✓ you: new P1 Try the board — created task_/);

  const board = run('board');
  assert.equal(board.status, 0);
  assert.ok(board.stdout.startsWith('# Workboard — default'));

  const instructions = run('instructions');
  assert.equal(instructions.status, 0);
  assert.match(instructions.stdout, /## Shared workboard \(AgentHaven\)/);
  assert.match(instructions.stdout, /WORKBOARD\.md/);
  assert.ok(instructions.stdout.includes(boardFile), 'instructions name the linked WORKBOARD.md');

  const config = run('config', '--agent', 'codex', '--workspace', 'demo');
  assert.equal(config.status, 0);
  const parsed = JSON.parse(config.stdout);
  const args = parsed.mcpServers.agenthaven.args;
  assert.deepEqual(args.slice(-5), ['mcp', '--agent', 'codex', '--workspace', 'demo']);
});

test('unlink stops the sharing: sync and instructions then refuse', () => {
  const { share, run } = fixture();
  assert.equal(run('link', share).status, 0);
  const unlink = run('unlink');
  assert.equal(unlink.status, 0);
  assert.match(unlink.stdout, /is no longer shared as files/);

  for (const cmd of ['sync', 'instructions']) {
    const refused = run(cmd);
    assert.equal(refused.status, 1, `${cmd} without a link exits 1`);
    assert.match(refused.stderr, /is not linked to a folder; run: agenthaven link <folder>/);
  }
});
test('unlink refuses an unknown workspace without creating it', () => {
  const { home, run } = fixture();
  const bad = run('unlink', '--workspace', 'mian');
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /no workspace named "mian"; existing workspaces: default/);
  assert.ok(!fs.existsSync(path.join(home, 'mian.json')), 'unknown workspace was not created');
});
test('dream refuses an unknown workspace without creating it', () => {
  const { home, run } = fixture();
  const bad = run('dream', '--workspace', 'mian');
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /no workspace named "mian"; existing workspaces: default/);
  assert.ok(!fs.existsSync(path.join(home, 'mian.json')), 'unknown workspace was not created');
});
test('sync and instructions refuse an unknown workspace without creating it', () => {
  const { home, run } = fixture();
  for (const cmd of ['sync', 'instructions']) {
    const bad = run(cmd, '--workspace', 'mian');
    assert.equal(bad.status, 1, `${cmd} with unknown workspace exits 1`);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /no workspace named "mian"; existing workspaces: default/);
    assert.ok(!fs.existsSync(path.join(home, 'mian.json')), `${cmd} did not create unknown workspace`);
  }
});

test('radar requires a known workspace and reports on a configured one', () => {
  const { home, share, run } = fixture();
  const git = (...args) => spawnSync('git', args, { cwd: share, encoding: 'utf8' });
  assert.equal(git('init', '-b', 'main').status, 0);
  const commit = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init');
  assert.equal(commit.status, 0, commit.stderr);
  const setup = run('repo', share, '--workspace', 'main');
  assert.equal(setup.status, 0, setup.stderr);

  const bad = run('radar', '--workspace', 'mian');
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /no workspace named "mian"; existing workspaces: default, main/);
  assert.ok(!fs.existsSync(path.join(home, 'mian.json')), 'unknown workspace was not created');

  const good = run('radar', '--workspace', 'main');
  assert.equal(good.status, 0, good.stderr);
  const { branches, conflicts } = JSON.parse(good.stdout);
  assert.deepEqual(branches, []);
  assert.deepEqual(conflicts, []);
});

test('dream --prompt works with an unknown workspace', () => {
  const { run } = fixture();
  const prompt = run('dream', '--prompt', '--workspace', 'mian');
  assert.equal(prompt.status, 0);
  assert.ok(prompt.stdout.length > 0);
});
test('unlink reports when a known workspace is not linked', () => {
  const { run } = fixture();
  const unlink = run('unlink');
  assert.equal(unlink.status, 0);
  assert.match(unlink.stdout, /Workspace "default" is not linked to a folder/);
});
// #128: a typo in --workspace (or in AGENTHAVEN_WORKSPACE) used to print an
// empty board and exit 0. Only the two read-only commands refuse; `default`
// still counts as existing before any file has been written.
test('status and board refuse an unknown workspace, default stays usable', () => {
  const { home, share, run } = fixture();

  const fresh = run('status');
  assert.equal(fresh.status, 0);
  assert.match(fresh.stdout, /The board is empty\./);

  assert.equal(run('link', share, '--workspace', 'main').status, 0);
  const known = run('board', '--workspace', 'main');
  assert.equal(known.status, 0);
  assert.ok(known.stdout.startsWith('# Workboard — main'));

  for (const cmd of ['status', 'board']) {
    const bad = run(cmd, '--workspace', 'nosuch');
    assert.equal(bad.status, 1, `${cmd} with an unknown workspace must fail`);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /no workspace named "nosuch"; existing workspaces: default, main/);
  }

  const envBad = spawnSync(process.execPath, [CLI, 'status'], {
    cwd: home, encoding: 'utf8',
    env: { ...process.env, AGENTHAVEN_HOME: home, AGENTHAVEN_WORKSPACE: 'mian' },
  });
  assert.equal(envBad.status, 1);
  assert.match(envBad.stderr, /no workspace named "mian"; existing workspaces: default, main/);
});

test('<command> --help and -h print the usage without running the command (#179)', () => {
  const { home, share, run } = fixture();
  for (const args of [['status', '--help'], ['serve', '--help'], ['connect', '-h'], ['link', share, '--help'], ['board', '-h']]) {
    const res = run(...args);
    assert.equal(res.status, 0, `${args.join(' ')} exits 0`);
    assert.match(res.stdout, /^AgentHaven — one shared work board/, `${args.join(' ')} prints the usage`);
    assert.doesNotMatch(res.stdout, /Board: \d+ to do/, `${args.join(' ')} does not run the command`);
  }
  assert.ok(!fs.existsSync(path.join(share, 'WORKBOARD.md')), 'link --help did not link the folder');
  assert.deepEqual(fs.readdirSync(home), [], 'nothing was written to AGENTHAVEN_HOME');
});

test('a mistyped command suggests the closest command instead of printing the help (#209)', () => {
  const { home, run } = fixture();
  for (const [typed, meant] of [['stauts', 'status'], ['boards', 'board'], ['conect', 'connect']]) {
    const res = run(typed);
    assert.equal(res.status, 1, `${typed} exits 1`);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr,
      `Unknown command "${typed}". Did you mean "${meant}"?\nRun "agenthaven --help" for all commands.\n`);
  }

  const banana = run('banana');
  assert.equal(banana.status, 1, 'banana exits 1');
  assert.equal(banana.stderr, 'Unknown command "banana".\nRun "agenthaven --help" for all commands.\n');
  assert.doesNotMatch(banana.stderr, /Usage:/, 'the full help is not printed');

  assert.equal(run('run-chekcs').stderr.includes('run-checks'), false, 'the internal run-checks is never suggested');

  for (const args of [[], ['help'], ['--help']]) {
    const res = run(...args);
    assert.equal(res.status, 0, `"${args.join(' ')}" exits 0`);
    assert.match(res.stdout, /^AgentHaven — one shared work board/);
    assert.match(res.stdout, /Usage:/);
  }
  assert.deepEqual(fs.readdirSync(home), [], 'nothing was written to AGENTHAVEN_HOME');
});

test('link refuses an existing file without saving it as the linked folder (#246)', () => {
  const { home, run } = fixture();
  const file = path.join(home, 'notes.txt');
  fs.writeFileSync(file, 'hello\n');

  const res = run('link', file);
  assert.equal(res.status, 1, 'linking a file exits 1');
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, `not a folder: ${file}\n`);

  const instr = run('instructions');
  assert.equal(instr.status, 1, 'workspace remains unlinked');
  assert.match(instr.stderr, /is not linked to a folder; run: agenthaven link <folder>/);

  const newDir = path.join(home, 'new-board-dir');
  const created = run('link', newDir);
  assert.equal(created.status, 0, 'linking a non-existent folder still creates it');
  assert.ok(fs.existsSync(path.join(newDir, 'WORKBOARD.md')));
});

test('link refuses a folder already shared by another workspace (#269)', () => {
  const { home, share, run } = fixture();
  assert.equal(run('link', share, '--workspace', 'main').status, 0);
  const board = path.join(share, 'WORKBOARD.md');
  const before = fs.readFileSync(board, 'utf8');

  const bad = run('link', share, '--workspace', 'mian');
  assert.equal(bad.status, 1, 'linking a folder another workspace shares exits 1');
  assert.equal(bad.stdout, '');
  assert.equal(bad.stderr, `folder ${share} is already shared by workspace "main"; run "agenthaven unlink --workspace main" first\n`);
  assert.ok(!fs.existsSync(path.join(home, 'mian.json')), 'no workspace file was created');
  assert.equal(fs.readFileSync(board, 'utf8'), before, 'the board was not rewritten');

  const again = run('link', share, '--workspace', 'main');
  assert.equal(again.status, 0, 'the owning workspace can re-link its folder');
  assert.match(fs.readFileSync(board, 'utf8'), /^# Workboard — main/);

  const free = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cli-free-'));
  const created = run('link', free, '--workspace', 'mian');
  assert.equal(created.status, 0, 'a new workspace can link a free folder');
  assert.match(fs.readFileSync(path.join(free, 'WORKBOARD.md'), 'utf8'), /^# Workboard — mian/);
});
