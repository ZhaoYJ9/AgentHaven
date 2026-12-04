'use strict';
// The git side of file claims and reservations: `agenthaven hook pre-commit`
// refuses a commit that touches files another agent holds (a claimed task's
// files or a reservation). The editor hook stops edits made through the
// editor's tools; this stops everything else that ends up in a commit (shell
// commands, scripts, agents without hooks).
//
// Like the other hooks it fails open: when AgentHaven cannot answer, the
// commit goes ahead and says so. `git commit --no-verify` skips it.
//
// `agenthaven hook install-pre-commit` writes the hook into the repository it
// is run in. It never overwrites a hook it did not write.
const fs = require('node:fs');
const path = require('node:path');
const { Store, ConflictError, overlaps, normFile, relFile } = require('./store');
const { git } = require('./git');
const reservations = require('./reservations');

const MARKER = '# AgentHaven pre-commit guard';
const MAX_SHOWN = 20;

// Board names that count as "me" for a commit made in `cwd`. Named with
// --agent or AGENTHAVEN_AGENT; else the holder of the task whose worktree this
// is; else the one agent with a live session in this folder. Empty = unknown.
function committers(store, { agent, cwd }) {
  const { selves, inside, related } = require('./hooks');
  if (agent) return selves(store, { agent, cwd });
  const names = new Set();
  for (const t of store.listTasks({ full: true })) {
    if (t.assignee && t.worktree?.path && inside(path.resolve(cwd), path.resolve(t.worktree.path))) names.add(t.assignee);
  }
  if (names.size) return names;
  const here = store.sessions().filter((s) => related(s.cwd, cwd));
  if (new Set(here.map((s) => s.base)).size === 1) for (const s of here) names.add(s.name);
  return names;
}

function stagedFiles(cwd) {
  return git(cwd, ['diff', '--cached', '--name-only', '-z', '--no-renames'], { raw: true }).split('\0').filter(Boolean).map(normFile).filter(Boolean);
}

// Which staged files someone else holds.
function check(store, { cwd = process.cwd(), agent, files } = {}) {
  // Named like the board names files: an absolute path inside the repository or a worktree becomes relative.
  const roots = files ? [...Store.roots(store.read()), cwd] : [];
  const staged = files ? files.map((f) => relFile(f, roots)).filter(Boolean) : stagedFiles(cwd);
  const me = committers(store, { agent, cwd });
  const claims = store.fileClaims().filter((c) => !me.has(c.agent)).map((c) => ({ ...c, file: normFile(c.file) }));
  const blocked = [];
  for (const file of staged) {
    const claim = claims.find((c) => overlaps(file, c.file));
    if (claim) { blocked.push({ file, agent: claim.agent, why: `${claim.agent} is working on ${claim.file} (task ${claim.task} "${claim.title}", ${claim.status})` }); continue; }
    const r = reservations.holderOf(store, file, me);
    if (r) blocked.push({ file, agent: r.agent, why: `reserved by ${r.agent} until ${r.expiresAt} (${r.hit}, reservation ${r.id})` });
  }
  return { ok: !blocked.length, staged: staged.length, as: [...me], blocked };
}

function message(res) {
  const lines = ['AgentHaven: commit refused. These staged files are held by another agent:'];
  for (const b of res.blocked.slice(0, MAX_SHOWN)) lines.push(`  ${b.file}: ${b.why}`);
  if (res.blocked.length > MAX_SHOWN) lines.push(`  ... and ${res.blocked.length - MAX_SHOWN} more`);
  lines.push('Unstage them (git restore --staged <file>), ask the holder (send_message or comment_task), or wait until they are done.');
  lines.push(res.as.length ? `You commit as: ${res.as.join(', ')}.`
    : 'AgentHaven does not know which agent is committing, so every held file counts as someone else\'s. Set AGENTHAVEN_AGENT=<your board name> if these are yours.');
  lines.push('To commit anyway: git commit --no-verify');
  return lines.join('\n');
}

const shq = (s) => `'${String(s).replace(/'/g, '\'\\\'\'')}'`;

function script({ workspace, agent, node = process.execPath, bin = path.resolve(__dirname, '..', 'bin', 'agenthaven.js') }) {
  const run = `${process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}${shq(node)} ${shq(bin)} hook pre-commit --workspace ${shq(workspace)}${agent ? ` --agent ${shq(agent)}` : ''}`;
  return `#!/bin/sh\n${MARKER} (written by: agenthaven hook install-pre-commit)\n# Refuses a commit that touches files another agent has claimed or reserved.\n# Skip once with: git commit --no-verify\nexec ${run}\n`;
}

function install({ cwd = process.cwd(), workspace = 'default', agent, node, bin } = {}) {
  const dir = path.resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'hooks']));
  const file = path.join(dir, 'pre-commit');
  const text = script({ workspace, agent, node, bin });
  fs.mkdirSync(dir, { recursive: true });
  let updated = false;
  try {
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o755 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!fs.readFileSync(file, 'utf8').includes(MARKER)) {
      throw new ConflictError(`${file} already exists and was not written by AgentHaven. Add this line to it yourself:\n${text.trim().split('\n').pop().replace(/^exec /, '')} || exit 1`);
    }
    fs.writeFileSync(file, text, { mode: 0o755 });
    updated = true;
  }
  try { fs.chmodSync(file, 0o755); } catch { /* Windows has no mode bits */ }
  return { installed: file, updated, workspace, agent: agent || null };
}

// Entry point for `agenthaven hook pre-commit|install-pre-commit`. Returns the exit code.
function run(event, { store, agent, workspace, cwd = process.cwd(), output = process.stdout, errors = process.stderr } = {}) {
  if (event === 'install-pre-commit') {
    try {
      output.write(`${JSON.stringify(install({ cwd, workspace, agent }))}\n`);
      return 0;
    } catch (err) {
      errors.write(`${err.message}\n`);
      return 1;
    }
  }
  try {
    const res = check(store(), { cwd, agent });
    if (res.ok) return 0;
    errors.write(`${message(res)}\n`);
    return 1;
  } catch (err) {
    errors.write(`AgentHaven pre-commit: could not check file claims (${String(err.message || err).split('\n')[0]}); the commit goes ahead.\n`);
    return 0;
  }
}

module.exports = { check, install, run, script, committers, message, MARKER };
