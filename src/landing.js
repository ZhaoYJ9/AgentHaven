'use strict';
// Landing: the step after "done". Several agents finish in their own
// worktrees and branches, and then somebody has to put the work together:
// merge each branch onto a target that keeps moving, find out which merge
// broke the tests, and tell the right agent. Worktrees move the collisions to
// that moment; they do not remove them.
//
// - `enqueue`: a finished task (done, and approved when it needs review)
//   enters the landing queue with its branch and the commit that was verified.
// - `runTrain`: takes the queue in order. Each branch is merged onto the
//   current tip in a scratch worktree of its own, never in a folder a person
//   or an agent works in. Branches that merge cleanly are stacked, the checks a
//   human configured run on the merged result, and a failing stack is bisected
//   to the task that broke it. Only green results land: on the landing branch,
//   and on the target branch too when a human chose fast-forward.
// - A merge conflict or a failing check goes back to the agent as a task with
//   the exact context: the files, the conflicting lines, who changed them on
//   the target, the failing command and the end of its output.
// - `forecast`: before any of that, trial merges between the branches still
//   in flight (uncommitted edits included) and an outline of the symbols each
//   one changes say which pairs will collide, how, and who should land first.
//
// Git runs with argument lists, never a shell, and with hooks switched off.
// Only the check commands (set by a human) run through a shell, as in checks.js.
const { spawnSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, ConflictError, ValidationError, NotFoundError, ACTIVE } = require('./store');
const checksx = require('./checks');
const symbols = require('./symbols');

const MODES = ['branch', 'fast-forward'];
const BOT = 'landing-queue'; // the name the queue writes tasks and comments under
const DEFAULTS = { mode: 'branch', branch: 'agenthaven/landed', batch: 8, auto: false };
const LIMITS = { batch: 20, history: 100, runs: 20, forecast: 20, files: 10, regions: 5, excerpt: 12, tail: 2000, diffBytes: 16 * 1024 * 1024, fileBytes: 512 * 1024, names: 20, page: 100, outlines: 60, untracked: 200, untrackedBytes: 4 * 1024 * 1024 };
const LOCK_STALE_MS = 6 * 3600 * 1000;
const RETRY_MS = 10 * 60 * 1000; // a run stopped for a reason outside the branches is tried again after this
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const now = () => new Date().toISOString();
const short = (sha) => String(sha || '').slice(0, 10);
const firstLine = (text) => String(text || '').trim().split('\n')[0].slice(0, 300);

// ---- git ----------------------------------------------------------------------

function repoOf(store) {
  const repo = store.getSettings().repo;
  if (!repo?.path) throw new ValidationError('no repository set; a human sets it in the dashboard (Code) or with "agenthaven repo <path>"');
  if (!fs.existsSync(repo.path)) throw new ValidationError(`the repository folder is gone: ${repo.path}`);
  return repo;
}
const rootOf = (repo) => path.join(path.dirname(repo.path), `${path.basename(repo.path)}-agenthaven`, '.landing');

// Every git call: no hooks, no signing prompt, a fixed committer for the merge commits, plain paths.
function run(repo, cwd, args, { timeout = 120000, env = {} } = {}) {
  const fixed = ['-c', `core.hooksPath=${path.join(rootOf(repo), 'no-hooks')}`, '-c', 'commit.gpgsign=false', '-c', 'user.name=AgentHaven', '-c', 'user.email=agenthaven@localhost',
    '-c', 'core.quotePath=false', '-c', 'merge.conflictStyle=merge', '-c', 'rerere.enabled=false', '-c', 'advice.detachedHead=false'];
  const r = spawnSync('git', [...fixed, ...args], { cwd, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: LIMITS.diffBytes, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', ...env } });
  return { code: r.status === null ? -1 : r.status, out: r.stdout || '', err: r.stderr || (r.error ? r.error.message : '') };
}
function must(repo, cwd, args, opts) {
  const r = run(repo, cwd, args, opts);
  if (r.code !== 0) throw new ValidationError(`git ${args[0]} failed: ${firstLine(r.err || r.out)}`);
  return r.out.trim();
}
const revParse = (repo, ref) => { const r = run(repo, repo.path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return r.code === 0 ? r.out.trim() : null; };
const isAncestor = (repo, a, b) => run(repo, repo.path, ['merge-base', '--is-ancestor', a, b]).code === 0;
const nul = (text) => text.split('\0').filter(Boolean);

// The folder a branch is checked out in, if any.
function checkoutOf(repo, branch) {
  const out = run(repo, repo.path, ['worktree', 'list', '--porcelain']).out;
  let dir = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice(9).trim();
    else if (line.trim() === `branch refs/heads/${branch}`) return dir ? path.resolve(dir) : null;
  }
  return null;
}

// Paths in a person's folder that a fast-forward would write over although git
// does not track them there. Git refuses on its own for untracked files, but
// it replaces ignored ones (.env, local settings) without a word, so the
// incoming tree is compared with the folder first.
function inTheWay(repo, dir, old, sha) {
  const listed = old ? run(repo, dir, ['diff', '--name-only', '--no-renames', '--diff-filter=d', '-z', old, sha]) : run(repo, dir, ['ls-tree', '-r', '--name-only', '-z', sha]);
  const index = run(repo, dir, ['ls-files', '-z']);
  if (listed.code !== 0 || index.code !== 0) return [`(git could not list the files: ${firstLine(listed.err || index.err)})`];
  const tracked = new Set(nul(index.out));
  const budget = { left: 5000 };
  // Something on disk at `rel` that git does not track (for a folder: anything in it).
  const untracked = (rel) => {
    let st;
    try { st = fs.lstatSync(path.join(dir, rel)); } catch { return false; }
    if (!st.isDirectory()) return !tracked.has(rel);
    let names;
    try { names = fs.readdirSync(path.join(dir, rel)); } catch { return true; }
    return names.some((name) => (budget.left -= 1) < 0 || untracked(`${rel}/${name}`));
  };
  const hits = [];
  for (const file of nul(listed.out)) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) {
      const up = parts.slice(0, i).join('/');
      let st = null;
      try { st = fs.lstatSync(path.join(dir, up)); } catch { break; }
      if (!st.isDirectory()) { if (!tracked.has(up)) hits.push(up); break; }
    }
    if (untracked(file)) hits.push(file);
    if (hits.length >= LIMITS.files || budget.left < 0) break;
  }
  return [...new Set(hits)];
}

// Moves a branch forward to a commit, and only forward. A branch nobody has
// checked out moves with a compare-and-swap on the ref. One that is checked
// out is fast-forwarded in its folder by git itself, which refuses (and
// changes nothing) when local edits would be overwritten; before that,
// AgentHaven refuses when the landed work would replace a file git does not
// track there, ignored ones included.
function moveBranch(repo, branch, sha) {
  const old = revParse(repo, `refs/heads/${branch}`);
  if (old === sha) return { branch, moved: false, sha, reason: 'already there' };
  if (old && !isAncestor(repo, old, sha)) return { branch, moved: false, sha: old, reason: `${branch} has commits the landed work does not contain` };
  const dir = checkoutOf(repo, branch);
  if (dir) {
    const blocked = inTheWay(repo, dir, old, sha);
    if (blocked.length) {
      return { branch, moved: false, sha: old, blocked, reason: `${branch} is checked out in ${dir} and could not be fast-forwarded there: the landed work would replace ${blocked.slice(0, 5).join(', ')}, which git does not track in that folder (untracked or ignored). Move it out of the way, then run the queue again` };
    }
    const r = run(repo, dir, ['merge', '--ff-only', '--no-overwrite-ignore', sha]);
    if (r.code !== 0) return { branch, moved: false, sha: old, reason: `${branch} is checked out in ${dir} and could not be fast-forwarded there: ${firstLine(r.err || r.out)}` };
    return { branch, moved: true, sha, from: old, checkout: dir };
  }
  const r = run(repo, repo.path, ['update-ref', '-m', 'agenthaven: landed', `refs/heads/${branch}`, sha, old || '0'.repeat(sha.length)]);
  if (r.code !== 0) return { branch, moved: false, sha: old, reason: `${branch} changed while landing: ${firstLine(r.err)}` };
  return { branch, moved: true, sha, from: old };
}

// ---- settings -------------------------------------------------------------------

function settingsOf(store) {
  const s = store.getSettings().landing;
  return { ...DEFAULTS, ...(s && typeof s === 'object' ? s : {}) };
}

function branchName(value, field) {
  if (typeof value !== 'string' || !BRANCH_RE.test(value) || value.includes('..') || value.includes('//') || /(?:\.lock|[/.])$/.test(value) || value.includes('/.')) {
    throw new ValidationError(`${field} must be a plain branch name (letters, digits, . _ / -), e.g. agenthaven/landed`);
  }
  return value;
}

// Human only: where green work goes. `branch` mode leaves it on the landing
// branch for a person to take; `fast-forward` also moves the target branch.
function setLanding(store, changes, actor) {
  const data = store.read();
  if (!Store.isHuman(data, actor)) throw new ConflictError('only a human changes how work lands');
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new ValidationError('give the settings to change: mode, branch, batch, auto');
  const next = { ...settingsOf(store) };
  for (const key of Object.keys(changes)) if (!Object.hasOwn(DEFAULTS, key)) throw new ValidationError(`unknown landing setting ${key}; use mode, branch, batch or auto`);
  if (changes.mode !== undefined) {
    if (!MODES.includes(changes.mode)) throw new ValidationError(`mode must be ${MODES.join(' or ')}`);
    next.mode = changes.mode;
  }
  if (changes.branch !== undefined) {
    next.branch = branchName(changes.branch, 'branch');
    if (next.branch === data.settings.repo?.base) throw new ValidationError('the landing branch must differ from the target branch; use mode fast-forward to move the target itself');
  }
  if (changes.batch !== undefined) {
    const n = Number(changes.batch);
    if (!Number.isInteger(n) || n < 1 || n > LIMITS.batch) throw new ValidationError(`batch must be a whole number from 1 to ${LIMITS.batch}`);
    next.batch = n;
  }
  if (changes.auto !== undefined) {
    if (typeof changes.auto !== 'boolean') throw new ValidationError('auto must be true or false');
    if (changes.auto && !next.auto) next.autoSince = now();
    next.auto = changes.auto;
  }
  store.setSettings({ landing: next }, actor);
  return settingsOf(store);
}

// ---- the queue --------------------------------------------------------------------

const stateOf = (data) => {
  if (!data.landing || typeof data.landing !== 'object') data.landing = { queue: [], history: [], runs: [] };
  for (const key of ['queue', 'history', 'runs']) if (!Array.isArray(data.landing[key])) data.landing[key] = [];
  return data.landing;
};
const peek = (data) => ({ queue: data.landing?.queue || [], history: data.landing?.history || [], runs: data.landing?.runs || [] });

// The commit the board vouches for: the one a reviewer approved; else the
// newest one the checks passed on (a submission that was sent back, or done
// without review, vouches for nothing newer); else the last one submitted.
function verifiedSha(task) {
  if (task.submittedSha && task.approvals?.length) return task.submittedSha;
  const passed = (task.receipts || []).filter((r) => r.status === 'passed' && !r.dirty).pop();
  return passed ? passed.sha : task.submittedSha || null;
}

function enqueue(store, id, { actor, branch } = {}) {
  const repo = repoOf(store);
  const task = store.getTask(id);
  const data = store.read();
  const authority = Store.isAuthority(data, actor);
  if (task.status !== 'done') throw new ConflictError(`task is ${task.status}: only finished work lands (done, and approved when it needs review)`, task);
  if (task.assignee !== actor && !authority) throw new ConflictError(task.assignee ? `${task.assignee} did this task; they, the lead or a human land it` : 'only the lead or a human lands a task nobody holds', task);
  let name = task.worktree?.branch;
  const verified = verifiedSha(task);
  if (name) {
    if (branch !== undefined && branch !== name) throw new ValidationError(`this task's work is on ${name}; leave branch out`);
  } else {
    if (branch === undefined) throw new ValidationError('this task has no worktree; pass the branch its work is on');
    name = branchName(branch, 'branch');
  }
  if (name === repo.base || name === settingsOf(store).branch) throw new ValidationError(`${name} is where work lands, not a branch to land`);
  const sha = revParse(repo, `refs/heads/${name}`);
  if (!sha) throw new ValidationError(`branch ${name} not found in ${repo.path}`);
  if (task.worktree && verified && verified !== sha) {
    throw new ConflictError(`${name} moved after the work was verified (${short(verified)} is now ${short(sha)}): submit the new commits and get them approved, then land`, task);
  }
  // A branch the board never tied to the task: its head must be the commit that was reviewed, or an authority vouches for it.
  if (!task.worktree && !authority && task.submittedSha !== sha) throw new ConflictError(`the board has not verified ${name} for this task: the lead or a human lands a branch given by name`, task);
  return store.withLock((d) => {
    const st = stateOf(d);
    const t = Store.findTask(d, id);
    const existing = st.queue.find((e) => e.task === id);
    if (existing) return { entry: existing, position: st.queue.indexOf(existing) + 1, queued: st.queue.length, already: true };
    const entry = { id: newId('land'), task: id, title: t.title, agent: t.assignee || null, branch: name, sha, by: actor, at: now(), status: 'queued' };
    st.queue.push(entry);
    t.landing = { ...(t.landing?.fixes ? { fixes: t.landing.fixes } : {}), status: 'queued', entry: entry.id, at: entry.at };
    Store.log(d, actor, 'landing.queued', id, `${name} at ${short(sha)}`);
    return { entry, position: st.queue.length, queued: st.queue.length, next: 'run_landing (or "agenthaven land run") merges the queue, runs the checks on the merged result and lands what is green' };
  });
}

function dequeue(store, ref, { actor } = {}) {
  return store.withLock((d) => {
    const st = stateOf(d);
    const entry = st.queue.find((e) => e.id === ref || e.task === ref);
    if (!entry) throw new NotFoundError(`nothing queued for ${ref}`);
    if (entry.by !== actor && entry.agent !== actor && !Store.isAuthority(d, actor)) throw new ConflictError(`${entry.by} queued this; they, the lead or a human remove it`);
    st.queue = st.queue.filter((e) => e !== entry);
    const t = d.tasks.find((x) => x.id === entry.task);
    if (t?.landing?.entry === entry.id) t.landing = { ...t.landing, status: 'removed', at: now() };
    Store.log(d, actor, 'landing.removed', entry.task, entry.branch);
    return { removed: entry, queued: st.queue.length };
  });
}

// Part of the reaper: with `auto` on, a worktree task that finishes enters the queue by itself.
const wantsAuto = (data, t) => t.status === 'done' && t.worktree?.branch && (!t.landing || (t.landing.fixes && !t.landing.status)) && Date.parse(t.updatedAt) >= Date.parse(data.settings.landing.autoSince || 0);
function due(store, data) {
  return Boolean(data.settings.landing?.auto && data.settings.repo?.path && data.tasks.some((t) => wantsAuto(data, t)));
}
function sweep(store, data) {
  if (!due(store, data)) return;
  const st = stateOf(data);
  for (const t of data.tasks) {
    if (!wantsAuto(data, t)) continue;
    const entry = { id: newId('land'), task: t.id, title: t.title, agent: t.assignee || null, branch: t.worktree.branch, sha: null, by: 'agenthaven', at: now(), status: 'queued' };
    st.queue.push(entry);
    t.landing = { ...(t.landing?.fixes ? { fixes: t.landing.fixes } : {}), status: 'queued', entry: entry.id, at: entry.at };
    Store.log(data, 'agenthaven', 'landing.queued', t.id, `${entry.branch} (automatic)`);
  }
}

// ---- one run of the train ---------------------------------------------------------

// Who holds the run lock: `live` (its process runs and the lock is fresh),
// `starting` (the folder was just made, the owner file is not written yet),
// `stale` (left behind by a run that died) or nothing.
function lockState(repo) {
  const dir = path.join(rootOf(repo), 'lock');
  let made;
  try { made = fs.statSync(dir).mtimeMs; } catch { return { state: 'free' }; }
  let held = null;
  try { held = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')); } catch { /* being written, or left behind */ }
  if (!held || typeof held !== 'object') return Date.now() - made < 5000 ? { state: 'starting', held: { at: new Date(made).toISOString() } } : { state: 'stale' };
  let alive = false;
  if (Number.isInteger(held.pid) && held.pid > 0) { try { process.kill(held.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
  const age = Date.now() - Date.parse(held.at);
  return alive && age < LOCK_STALE_MS ? { state: 'live', held } : { state: 'stale', held };
}

function lock(repo) {
  const root = rootOf(repo);
  const dir = path.join(root, 'lock');
  fs.mkdirSync(root, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, at: now() }));
      return { release: () => fs.rmSync(dir, { recursive: true, force: true }) };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const { state, held } = lockState(repo);
      if (state === 'live' || state === 'starting') return { held };
      fs.rmSync(dir, { recursive: true, force: true }); // its process is gone
    }
  }
  return { held: { at: now() } };
}
// The run that holds the lock now, if one does; a dead run's lock is not one.
const runningOf = (repo) => {
  const { state, held } = lockState(repo);
  return state === 'live' || state === 'starting' ? held : null;
};

const SCRATCH_RE = /^(?:run|forecast)-[0-9a-f]+$/;

// Removes one of AgentHaven's own scratch worktrees: the folder and git's
// entry for it, also when the folder is already gone. Never a global
// `git worktree prune`, which would drop the entries of a person's worktrees
// whose folder is missing for a while (an unmounted disk, a moved folder).
function dropScratch(repo, dir) {
  run(repo, repo.path, ['worktree', 'remove', '--force', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
  const common = run(repo, repo.path, ['rev-parse', '--git-common-dir']).out.trim();
  const admin = common && path.join(path.resolve(repo.path, common), 'worktrees');
  let ids = [];
  try { ids = fs.readdirSync(admin); } catch { return; }
  const own = path.resolve(dir, '.git');
  for (const id of ids) {
    let gitdir = '';
    try { gitdir = fs.readFileSync(path.join(admin, id, 'gitdir'), 'utf8').trim(); } catch { continue; }
    if (gitdir && path.resolve(repo.path, gitdir) === own) fs.rmSync(path.join(admin, id), { recursive: true, force: true });
  }
}

// Scratch worktrees left by a run that was killed: folders under the scratch
// root, and git entries pointing there whose folder was deleted.
function cleanScratch(repo, keep) {
  const root = rootOf(repo);
  let names = [];
  try { names = fs.readdirSync(root); } catch { /* no scratch root yet */ }
  for (const line of run(repo, repo.path, ['worktree', 'list', '--porcelain']).out.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const dir = path.resolve(line.slice(9).trim());
    if (path.dirname(dir) === path.resolve(root) && SCRATCH_RE.test(path.basename(dir)) && !fs.existsSync(dir) && !names.includes(path.basename(dir))) names.push(path.basename(dir));
  }
  for (const name of names) {
    if (!SCRATCH_RE.test(name) || name === keep) continue;
    const dir = path.join(root, name);
    if (name.startsWith('forecast-') && fs.existsSync(dir) && Date.now() - fs.statSync(dir).mtimeMs < 3600000) continue;
    dropScratch(repo, dir);
  }
}

function scratchAt(repo, kind, sha) {
  const name = `${kind}-${crypto.randomBytes(5).toString('hex')}`;
  const dir = path.join(rootOf(repo), name);
  fs.mkdirSync(rootOf(repo), { recursive: true });
  must(repo, repo.path, ['worktree', 'add', '--detach', dir, sha]);
  return { dir, name, remove: () => dropScratch(repo, dir) };
}

const UNMERGED = { UU: 'both changed it', AA: 'both added it', DD: 'both deleted it', DU: 'deleted on the target, changed on the branch', UD: 'changed on the target, deleted on the branch', AU: 'added on the target', UA: 'added on the branch' };

// What a failed merge looks like, read from the scratch worktree before it is aborted.
function conflictOf(repo, dir, tip, sha) {
  const parts = nul(run(repo, dir, ['status', '--porcelain=v1', '-z', '--untracked-files=no']).out);
  const base = run(repo, repo.path, ['merge-base', tip, sha]).out.trim();
  const all = [];
  for (const p of parts) if (UNMERGED[p.slice(0, 2)]) all.push({ file: p.slice(3), kind: UNMERGED[p.slice(0, 2)] });
  const files = all.slice(0, LIMITS.files).map((f) => {
    const out = { ...f, regions: [], onTarget: [] };
    const full = path.resolve(dir, f.file);
    let fd = null;
    try {
      // Open once (never through a symlink) and check and read that same handle, so the file cannot change
      // between the check and the read.
      if (full.startsWith(dir + path.sep)) fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fd === null ? null : fs.fstatSync(fd);
      if (st && st.isFile() && st.size <= LIMITS.fileBytes) {
        const lines = fs.readFileSync(fd, 'utf8').split('\n');
        let region = null;
        for (let i = 0; i < lines.length && out.regions.length < LIMITS.regions; i++) {
          const line = lines[i];
          if (line.startsWith('<<<<<<< ')) region = { line: i + 1, target: [], branch: [], side: 'target' };
          else if (region && line.startsWith('=======')) region.side = 'branch';
          else if (region && line.startsWith('>>>>>>> ')) { out.regions.push({ line: region.line, target: region.target, branch: region.branch }); region = null; } else if (region && region[region.side].length < LIMITS.excerpt) region[region.side].push(line.slice(0, 200));
        }
      }
    } catch { /* deleted on one side, or a symlink: no text to show */ } finally { if (fd !== null) fs.closeSync(fd); }
    // Who changed this file on the target since the two lines of work split.
    if (base) {
      const log = run(repo, repo.path, ['log', '--no-merges', '--format=%h%x09%an%x09%s', '-n', '5', `${base}..${tip}`, '--', f.file]).out;
      const merges = run(repo, repo.path, ['log', '--merges', '--first-parent', '--format=%s', '-n', '20', `${base}..${tip}`, '--', f.file]).out;
      out.onTarget = log.split('\n').filter(Boolean).map((l) => { const [commit, author, ...subject] = l.split('\t'); return { commit, author, subject: subject.join('\t').slice(0, 120) }; });
      out.landedTasks = [...new Set((merges.match(/\(task_[0-9a-f]+\)/g) || []).map((m) => m.slice(1, -1)))];
    }
    return out;
  });
  return { files, more: Math.max(0, all.length - files.length), names: all.map((f) => f.file) };
}

function runChecks(store, dir, sha) {
  const { checks } = checksx.settingsOf(store);
  const results = [];
  for (const check of checks) {
    const started = Date.now();
    const r = spawnSync(check.command, { cwd: dir, shell: true, windowsHide: true, encoding: 'utf8', timeout: check.timeoutSec * 1000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: '1', AGENTHAVEN_LANDING: '1' } });
    let tail = `${r.stdout || ''}${r.stderr ? `\n${r.stderr}` : ''}`.trim().slice(-LIMITS.tail);
    if (r.error) tail = `${tail}\n[AgentHaven: ${r.error.code === 'ETIMEDOUT' ? `stopped after ${check.timeoutSec}s` : r.error.message}]`.trim();
    results.push({ name: check.name, command: check.command, exitCode: r.status === null ? -1 : r.status, durationMs: Date.now() - started, tail });
    if (r.status !== 0) break; // later checks usually depend on earlier ones
  }
  return { sha, passed: results.length === checks.length && results.every((r) => r.exitCode === 0), results };
}
const failedCheck = (res) => res.results.find((r) => r.exitCode !== 0) || null;

// Takes the queue in order and lands what is green. Returns the report of the run.
function runTrain(store, { actor = 'agenthaven', max } = {}) {
  const repo = repoOf(store);
  const cfg = settingsOf(store);
  const hasChecks = checksx.settingsOf(store).checks.length > 0;
  const held = lock(repo);
  if (held.held) return { running: true, since: held.held.at, message: 'a landing run is already going; its results arrive in the inbox' };
  const report = { id: newId('run'), startedAt: now(), by: actor, target: repo.base, branch: cfg.branch, mode: cfg.mode, checks: hasChecks ? 0 : 'none configured', landed: [], conflicts: [], failed: [], skipped: [], stopped: null };
  let scratch = null;
  try {
    cleanScratch(repo);
    const limit = Number.isInteger(max) && max > 0 ? max : Infinity;
    let pending = peek(store.fresh()).queue.filter((e) => e.status === 'queued').slice(0, limit);
    if (!pending.length) {
      // Nothing to merge; in fast-forward mode the target may still have green work to take.
      const ahead = revParse(repo, `refs/heads/${cfg.branch}`);
      const base = revParse(repo, `refs/heads/${repo.base}`);
      if (cfg.mode === 'fast-forward' && ahead && base && ahead !== base && isAncestor(repo, base, ahead)) report.targetMoved = moveBranch(repo, repo.base, ahead);
      return { ...report, finishedAt: now(), message: 'the landing queue is empty' };
    }

    // Where the train starts: the landing branch when it is ahead of the target, else the target.
    const baseSha = revParse(repo, `refs/heads/${repo.base}`);
    if (!baseSha) throw new ValidationError(`target branch ${repo.base} not found in ${repo.path}`);
    const landedSha = revParse(repo, `refs/heads/${cfg.branch}`);
    report.baseSha = baseSha;
    report.landedSha = landedSha;
    let tip = baseSha;
    let diverged = false;
    if (landedSha && !isAncestor(repo, landedSha, baseSha)) { tip = landedSha; diverged = !isAncestor(repo, baseSha, landedSha); }
    scratch = scratchAt(repo, 'run', tip);
    const dir = scratch.dir;
    if (diverged) {
      // The target got commits of its own since the last landing: bring them in first.
      const r = run(repo, dir, ['merge', '--no-ff', '--no-edit', '-m', `Sync ${repo.base} into ${cfg.branch}`, baseSha]);
      if (r.code !== 0) {
        const conflict = conflictOf(repo, dir, tip, baseSha);
        run(repo, dir, ['merge', '--abort']);
        report.stopped = { reason: 'diverged', detail: `${repo.base} and ${cfg.branch} both moved and no longer merge: ${conflict.names.slice(0, 8).join(', ')}. A person merges ${repo.base} into ${cfg.branch} (or resets ${cfg.branch}), then the queue goes on.`, files: conflict.names.slice(0, 50) };
        return finish(store, repo, report, []);
      }
    }
    let green = must(repo, dir, ['rev-parse', 'HEAD']);
    report.from = green;
    let greenTested = false;
    const outcomes = [];

    while (pending.length && !report.stopped) {
      const batch = pending.slice(0, cfg.batch);
      pending = pending.slice(batch.length);
      must(repo, dir, ['checkout', '-f', '--detach', green]);
      run(repo, dir, ['clean', '-fdq']); // files a check left behind must not get in the way of a merge (ignored ones stay: node_modules)
      const stack = [];
      const found = []; // conflicts of this round, with how much was stacked under them
      for (const entry of batch) {
        const sha = revParse(repo, `refs/heads/${entry.branch}`);
        const task = store.fresh().tasks.find((t) => t.id === entry.task);
        if (!task) { outcomes.push({ entry, status: 'gone', detail: 'its task is no longer on the board' }); continue; }
        if (!sha) { outcomes.push({ entry, status: 'gone', detail: `branch ${entry.branch} no longer exists` }); continue; }
        // The commit the board vouches for now, else the one that was queued.
        const pinned = (task.worktree && verifiedSha(task)) || entry.sha;
        if (pinned && pinned !== sha) {
          outcomes.push({ entry, sha, status: 'moved', detail: `${entry.branch} moved after the work was verified (${short(pinned)} is now ${short(sha)}): submit the new commits, then land again` });
          continue;
        }
        // Only what is already on the checked tip counts as landed. A branch that an
        // unchecked merge of this round contains is stacked like any other (git merges
        // nothing), so the checks and the bisect decide it with the merge it rides on.
        if (isAncestor(repo, sha, green)) { outcomes.push({ entry, sha, status: 'landed', commit: green, detail: 'already part of the target' }); continue; }
        const head = must(repo, dir, ['rev-parse', 'HEAD']);
        const r = run(repo, dir, ['merge', '--no-ff', '--no-edit', '-m', `Land "${entry.title.slice(0, 120)}" (${entry.task})`, '-m', `Branch ${entry.branch} at ${short(sha)}, by ${entry.agent || 'unknown'}. Merged by the AgentHaven landing queue.`, sha]);
        if (r.code !== 0) {
          const conflict = conflictOf(repo, dir, head, sha);
          if (run(repo, dir, ['merge', '--abort']).code !== 0) must(repo, dir, ['reset', '--hard', head]);
          must(repo, dir, ['checkout', '-f', '--detach', head]);
          found.push({ under: stack.length, outcome: { entry, sha, status: 'conflict', conflict, detail: conflict.names.length ? `merge conflict in ${conflict.names.slice(0, 8).join(', ')}` : `git could not merge it: ${firstLine(r.err || r.out)}` } });
          continue;
        }
        stack.push({ entry, sha, commit: must(repo, dir, ['rev-parse', 'HEAD']) });
      }
      if (!stack.length || !hasChecks) for (const f of found) outcomes.push(f.outcome);
      if (!stack.length) continue;
      if (!hasChecks) {
        green = stack[stack.length - 1].commit;
        for (const s of stack) outcomes.push({ entry: s.entry, sha: s.sha, status: 'landed', commit: s.commit });
        continue;
      }
      // One check run for the whole stack; when it fails, bisect to the first merge that breaks it.
      const test = (commit) => { must(repo, dir, ['checkout', '-f', '--detach', commit]); report.checks += 1; return runChecks(store, dir, commit); };
      let failure = test(stack[stack.length - 1].commit);
      let culprit = -1;
      if (!failure.passed) {
        let lo = -1;
        let hi = stack.length - 1;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          const res = test(stack[mid].commit);
          if (res.passed) lo = mid; else { hi = mid; failure = res; }
        }
        culprit = hi;
        // The first merge fails: make sure the target itself is green before blaming it.
        if (culprit === 0 && !greenTested) {
          const res = test(green);
          greenTested = true;
          if (!res.passed) {
            const bad = failedCheck(res);
            report.stopped = { reason: 'target-broken', detail: `the checks fail on ${short(green)} before anything is merged (${bad.name}, exit ${bad.exitCode}): nothing can land until the target is green`, check: bad };
            pending = batch.filter((e) => stack.some((s) => s.entry === e) || found.some((f) => f.outcome.entry === e)).concat(pending);
            break;
          }
        }
      }
      const good = culprit === -1 ? stack : stack.slice(0, culprit);
      for (const s of good) outcomes.push({ entry: s.entry, sha: s.sha, status: 'landed', commit: s.commit });
      if (good.length) { green = good[good.length - 1].commit; greenTested = true; }
      if (culprit !== -1) {
        const bad = stack[culprit];
        const check = failedCheck(failure);
        outcomes.push({ entry: bad.entry, sha: bad.sha, status: 'failed', check, mergedOn: culprit ? stack[culprit - 1].commit : green, detail: `${check.name} fails once it is merged (exit ${check.exitCode})` });
        // What was merged, or failed to merge, on top of the culprit is judged again without it.
        const again = new Set([...stack.slice(culprit + 1).map((s) => s.entry), ...found.filter((f) => f.under > culprit).map((f) => f.outcome.entry)]);
        pending = [...batch.filter((e) => again.has(e)), ...pending];
        for (const f of found) if (!again.has(f.outcome.entry)) outcomes.push(f.outcome);
      } else for (const f of found) outcomes.push(f.outcome);
    }
    report.to = green;
    return finish(store, repo, report, outcomes);
  } catch (err) {
    // A run that throws (a branch gone, git failing) is recorded as stopped, so
    // a person hears of it and the scheduler waits instead of starting it again.
    failed(store, repo, report, err);
    throw err;
  } finally {
    try { scratch?.remove(); } catch { /* cleaned by the next run */ }
    held.release();
  }
}

// Publishes the green tip, records every outcome and hands failures back.
function finish(store, repo, report, outcomes) {
  const cfg = settingsOf(store);
  const landed = outcomes.filter((o) => o.status === 'landed');
  if (report.to && report.to !== revParse(repo, `refs/heads/${repo.base}`) && report.to !== revParse(repo, `refs/heads/${cfg.branch}`)) {
    report.published = moveBranch(repo, cfg.branch, report.to);
    const ok = report.published.moved;
    if (ok && cfg.mode === 'fast-forward') report.targetMoved = moveBranch(repo, repo.base, report.to);
    if (!ok) {
      // Nothing was published: the entries stay queued for the next run.
      report.stopped = { reason: 'not-published', detail: report.published.reason };
      for (const o of landed) o.status = 'kept';
    }
  }
  const tipName = revParse(repo, `refs/heads/${cfg.branch}`) ? cfg.branch : repo.base;
  const handbacks = [];
  for (const o of outcomes) {
    if (o.status !== 'conflict' && o.status !== 'failed') continue;
    try { handbacks.push({ o, fix: handBack(store, repo, o, tipName) }); } catch (err) { o.handbackError = firstLine(err.message); }
  }
  store.withLock((d) => {
    const st = stateOf(d);
    for (const o of outcomes) {
      if (o.status === 'kept') continue;
      const row = { ...o.entry, sha: o.sha || o.entry.sha, status: o.status, finishedAt: now(), run: report.id, detail: o.detail || undefined, commit: o.commit || undefined,
        files: o.conflict ? o.conflict.names.slice(0, 50) : undefined, check: o.check ? { name: o.check.name, exitCode: o.check.exitCode } : undefined, fixTask: handbacks.find((h) => h.o === o)?.fix.id };
      st.queue = st.queue.filter((e) => e.id !== o.entry.id);
      st.history.push(row);
      const t = d.tasks.find((x) => x.id === o.entry.task);
      if (t) {
        t.landing = { ...(t.landing?.fixes ? { fixes: t.landing.fixes } : {}), status: o.status, entry: o.entry.id, at: row.finishedAt, commit: o.commit || undefined, on: o.status === 'landed' ? cfg.branch : undefined, fixTask: row.fixTask };
        // A fix task that lands takes the work it repairs with it: same branch.
        const original = o.status === 'landed' && t.landing.fixes ? d.tasks.find((x) => x.id === t.landing.fixes) : null;
        if (original?.landing) original.landing = { ...original.landing, status: 'landed', at: row.finishedAt, commit: o.commit, on: cfg.branch, through: t.id };
      }
      const who = o.entry.agent || o.entry.by;
      if (o.status === 'landed') {
        report.landed.push({ task: o.entry.task, title: o.entry.title, agent: o.entry.agent, branch: o.entry.branch, sha: o.sha, commit: o.commit, note: o.detail });
        Store.log(d, 'agenthaven', 'landing.landed', o.entry.task, `${o.entry.branch} on ${cfg.branch} as ${short(o.commit)}`);
        if (who && who !== 'agenthaven') Store.message(d, { from: 'agenthaven', to: who, body: `Landed "${o.entry.title}" on ${cfg.branch} (${short(o.commit)})${report.targetMoved?.moved ? `, and ${repo.base} moved with it` : ''}.`, task: o.entry.task, kind: 'landing' });
      } else if (o.status === 'conflict' || o.status === 'failed') {
        const fix = handbacks.find((h) => h.o === o)?.fix;
        report[o.status === 'conflict' ? 'conflicts' : 'failed'].push({ task: o.entry.task, title: o.entry.title, agent: o.entry.agent, branch: o.entry.branch, detail: o.detail, files: row.files, regions: o.conflict ? o.conflict.files.map((f) => ({ file: f.file, kind: f.kind, lines: f.regions.map((r) => r.line), landedTasks: f.landedTasks })) : undefined,
          check: o.check ? { name: o.check.name, command: o.check.command, exitCode: o.check.exitCode, tail: o.check.tail.slice(-1500) } : undefined, fixTask: fix?.id });
        Store.log(d, 'agenthaven', `landing.${o.status}`, o.entry.task, o.detail);
        if (who && who !== 'agenthaven') Store.message(d, { from: 'agenthaven', to: who, body: `"${o.entry.title}" did not land: ${o.detail}.${fix ? ` Task ${fix.id} ("${fix.title}") has the exact context: claim it, fix it on ${o.entry.branch}, submit, then land that task.` : ''}`, task: fix?.id || o.entry.task, kind: 'landing' });
      } else {
        report.skipped.push({ task: o.entry.task, title: o.entry.title, branch: o.entry.branch, status: o.status, detail: o.detail });
        Store.log(d, 'agenthaven', `landing.${o.status}`, o.entry.task, o.detail);
        if (who && who !== 'agenthaven') Store.message(d, { from: 'agenthaven', to: who, body: `"${o.entry.title}" left the landing queue: ${o.detail}.`, task: o.entry.task, kind: 'landing' });
      }
    }
    if (st.history.length > LIMITS.history) st.history.splice(0, st.history.length - LIMITS.history);
    if (report.stopped) {
      Store.log(d, 'agenthaven', 'landing.stopped', store.workspace, report.stopped.detail);
      Store.message(d, { from: 'agenthaven', to: 'humans', body: `The landing queue stopped: ${report.stopped.detail}`, task: null, kind: 'landing' });
    }
    report.finishedAt = now();
    report.queued = st.queue.length;
    st.runs.push({ id: report.id, startedAt: report.startedAt, finishedAt: report.finishedAt, by: report.by, baseSha: report.baseSha, landedSha: report.landedSha, from: report.from, to: report.to, checks: report.checks,
      landed: report.landed.length, conflicts: report.conflicts.length, failed: report.failed.length, skipped: report.skipped.length, stopped: report.stopped ? report.stopped.reason : null });
    if (st.runs.length > LIMITS.runs) st.runs.splice(0, st.runs.length - LIMITS.runs);
  });
  if (cfg.mode === 'branch' && report.landed.length) report.take = takeLine(repo, cfg);
  return report;
}

// Records a run that threw as a stopped run, and tells the people once.
function failed(store, repo, report, err) {
  const cfg = settingsOf(store);
  const detail = `the landing run failed: ${firstLine(err?.message || err)}`;
  try {
    store.withLock((d) => {
      const st = stateOf(d);
      const last = st.runs[st.runs.length - 1];
      Store.log(d, 'agenthaven', 'landing.stopped', store.workspace, detail);
      if (!(last?.stopped === 'error' && last.detail === detail)) Store.message(d, { from: 'agenthaven', to: 'humans', body: `The landing queue stopped: ${detail}`, task: null, kind: 'landing' });
      st.runs.push({ id: report.id, startedAt: report.startedAt, finishedAt: now(), by: report.by, baseSha: revParse(repo, `refs/heads/${repo.base}`), landedSha: revParse(repo, `refs/heads/${cfg.branch}`),
        from: report.from, to: null, checks: report.checks, landed: 0, conflicts: 0, failed: 0, skipped: 0, stopped: 'error', detail });
      if (st.runs.length > LIMITS.runs) st.runs.splice(0, st.runs.length - LIMITS.runs);
    });
  } catch { /* the board cannot be written: the error still reaches the caller */ }
}

const takeLine = (repo, cfg) => `git merge --ff-only ${cfg.branch}   (in ${repo.path}, on ${repo.base})`;

// A failure becomes a task for the agent whose work it is, on the same branch
// and worktree, with what it needs to fix it without asking.
function handBack(store, repo, o, tipName) {
  const original = store.getTask(o.entry.task);
  const root = original.landing?.fixes || original.id;
  // One open fix task per piece of work: a second failure adds to it.
  const open = store.listTasks({ full: true }).find((t) => t.landing?.fixes === root && t.status !== 'done');
  const lines = [`"${original.title}" (${original.id}) is done but could not land on ${tipName}.`, ''];
  if (o.status === 'conflict') {
    lines.push(`Merging ${o.entry.branch} (${short(o.sha)}) into ${tipName} conflicts:`, '');
    for (const f of o.conflict.files) {
      lines.push(`- ${f.file}: ${f.kind}${f.regions.length ? `, at line ${f.regions.map((r) => r.line).join(', ')} of the merged file` : ''}`);
      if (f.landedTasks?.length) lines.push(`  changed on ${tipName} by: ${f.landedTasks.join(', ')}`);
      for (const c of (f.onTarget || []).slice(0, 3)) lines.push(`  ${c.commit} ${c.author}: ${c.subject}`);
      const r = f.regions[0];
      if (r) lines.push(`  ${tipName} has:`, ...r.target.map((l) => `    | ${l}`), '  your branch has:', ...r.branch.map((l) => `    | ${l}`));
    }
    if (o.conflict.more) lines.push(`- and ${o.conflict.more} more file(s)`);
    lines.push('', `To fix: in ${original.worktree?.path || 'your checkout of the branch'}, run "git merge ${tipName}", resolve the conflicts keeping both changes where they are both needed, run the tests, commit.`);
  } else {
    lines.push(`${o.entry.branch} (${short(o.sha)}) merges cleanly, but the check "${o.check.name}" fails on the merged result (exit ${o.check.exitCode}). It passes without this work, so the cause is how it combines with what landed before it.`, '',
      `Command: ${o.check.command}`, 'End of its output:', ...o.check.tail.slice(-1500).split('\n').map((l) => `    | ${l.slice(0, 300)}`), '',
      `To reproduce: in ${original.worktree?.path || 'your checkout of the branch'}, run "git merge ${tipName}" and then the command. Fix it there and commit.`);
  }
  lines.push('Then submit this task; when it is done, land it (land_task) and the work goes in with it.');
  const description = lines.join('\n').slice(0, 9000);
  if (open) {
    store.comment(open.id, { actor: BOT, body: `It failed to land again.\n\n${description}`.slice(0, 4000) });
    return open;
  }
  const files = (o.status === 'conflict' ? o.conflict.names : original.files).slice(0, 50);
  const fix = store.createTask({ actor: BOT, title: `${o.status === 'conflict' ? 'Resolve merge conflict' : 'Fix failing check after merge'}: ${original.title}`.slice(0, 200), description, files, priority: Math.min(original.priority, 1),
    skills: original.skills, review: original.review, criteria: [`${o.entry.branch} merges into ${tipName} without conflicts and the checks pass on the result`], discoveredFrom: original.id });
  store.withLock((d) => {
    const t = Store.findTask(d, fix.id);
    t.landing = { fixes: root };
    if (d.agents[BOT]) Object.assign(d.agents[BOT], { kind: 'script', description: 'AgentHaven landing queue' });
    if (original.worktree && fs.existsSync(original.worktree.path)) t.worktree = { ...original.worktree };
  });
  return fix;
}

// Starts a run in the background (MCP and HTTP must not wait for the checks).
function startRun(store, { actor } = {}) {
  const repo = repoOf(store);
  const queued = peek(store.fresh()).queue.length;
  if (!queued) return { started: false, queued: 0, message: 'the landing queue is empty' };
  const held = runningOf(repo);
  if (held) return { started: false, running: true, since: held.at, queued, message: 'a landing run is already going; its results arrive in the inbox and in landing_queue' };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'agenthaven.js'), 'land', 'run', '--workspace', store.workspace, ...(actor ? ['--agent', actor] : [])],
    { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AGENTHAVEN_HOME: store.dataDir, ELECTRON_RUN_AS_NODE: '1' } });
  child.unref();
  return { started: true, queued, message: 'the queue is being merged and checked in the background; results arrive in the inbox and in landing_queue' };
}

// With `auto` on, the dashboard server runs the queue whenever something waits in it.
// `start` is how a run is started (a background process; tests pass their own).
function schedule(store, { everyMs = 20000, onError = () => {}, start = startRun } = {}) {
  const tick = () => {
    try {
      const data = store.fresh();
      if (!data.settings.landing?.auto || !data.settings.repo?.path || !peek(data).queue.length) return;
      const repo = data.settings.repo;
      if (!fs.existsSync(repo.path) || runningOf(repo)) return;
      // A run that stopped (red target, diverged branches) is not repeated until something
      // changed: the target, the landing branch (a person merged or reset it) or the queue.
      // Stops whose cause is outside the branches (a folder in the way, git failing) are
      // also tried again after a while.
      const last = peek(data).runs.at(-1);
      if (last?.stopped) {
        const ref = (name) => revParse(repo, `refs/heads/${name}`) || null;
        const same = (last.baseSha || null) === ref(repo.base) && (last.landedSha || null) === ref(settingsOf(store).branch) && !peek(data).queue.some((e) => e.at > last.finishedAt);
        const retry = ['not-published', 'error'].includes(last.stopped) && Date.now() - Date.parse(last.finishedAt) >= RETRY_MS;
        if (same && !retry) return;
      }
      start(store, {});
    } catch (err) { onError(err); }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}

// ---- reading the queue -------------------------------------------------------------

function status(store, { limit, offset } = {}) {
  const n = limit === undefined ? 20 : Number(limit);
  const skip = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(n) || n < 1 || n > LIMITS.page) throw new ValidationError(`limit must be a whole number from 1 to ${LIMITS.page}`);
  if (!Number.isInteger(skip) || skip < 0) throw new ValidationError('offset must be a whole number from 0');
  const data = store.fresh();
  const st = peek(data);
  const cfg = settingsOf(store);
  const repo = data.settings.repo?.path && fs.existsSync(data.settings.repo.path) ? data.settings.repo : null;
  const out = { settings: { mode: cfg.mode, branch: cfg.branch, batch: cfg.batch, auto: cfg.auto }, checks: checksx.settingsOf(store).checks.map((c) => c.name), target: null, running: null,
    queue: st.queue.map((e, i) => ({ position: i + 1, ...e })), history: [...st.history].reverse().slice(skip, skip + n), historyTotal: st.history.length, lastRun: st.runs[st.runs.length - 1] || null };
  if (repo) {
    const baseSha = revParse(repo, `refs/heads/${repo.base}`);
    const landedSha = revParse(repo, `refs/heads/${cfg.branch}`);
    const waiting = baseSha && landedSha && baseSha !== landedSha ? Number(run(repo, repo.path, ['rev-list', '--count', `${baseSha}..${landedSha}`]).out.trim()) || 0 : 0;
    out.target = { branch: repo.base, sha: baseSha, landed: cfg.branch, landedSha, waiting, ...(waiting ? { take: takeLine(repo, cfg) } : {}) };
    out.running = runningOf(repo);
  }
  return out;
}

// ---- forecast -----------------------------------------------------------------------

// The textual diff of a branch since it left the target: per file the new line
// ranges, the added text and the number of changed lines. Hunks are read by
// their announced line counts, so a line that looks like a header is not one.
function diffOf(repo, from, to) {
  const names = nul(run(repo, repo.path, ['diff', '--name-only', '--no-renames', '-z', from, to]).out);
  const r = run(repo, repo.path, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', from, to]);
  const files = new Map(names.map((f) => [f, { ranges: [], added: [], lines: 0, deleted: false }]));
  if (r.code !== 0 || r.out.length >= LIMITS.diffBytes) return { files, partial: true };
  let cur = null;
  let oldPath = null;
  let minus = 0;
  let plus = 0;
  for (const line of r.out.split('\n')) {
    if (minus > 0 && line.startsWith('-')) { minus -= 1; continue; }
    if (plus > 0 && line.startsWith('+')) { plus -= 1; if (cur && cur.added.length < 4000) cur.added.push(line.slice(1, 401)); continue; }
    if (line.startsWith('\\')) continue;
    minus = 0; plus = 0;
    // Git ends a header path that has a space with a tab; a path that really ends in one is quoted.
    if (line.startsWith('--- ')) { oldPath = line.startsWith('--- a/') ? line.slice(6).replace(/\t$/, '') : null; continue; }
    if (line.startsWith('+++ ')) {
      const p = line.startsWith('+++ b/') ? line.slice(6).replace(/\t$/, '') : oldPath;
      cur = files.get(p) || null;
      if (cur && !line.startsWith('+++ b/')) cur.deleted = true;
      continue;
    }
    if (line.startsWith('diff --git ')) { cur = null; oldPath = null; continue; }
    const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m || !cur) continue;
    minus = m[1] === undefined ? 1 : Number(m[1]);
    plus = m[3] === undefined ? 1 : Number(m[3]);
    const start = Number(m[2]);
    // Lines only removed leave a gap after new line `start`: [start + 0.5] is inside
    // whatever contains both neighbours, and is never a declaration line itself.
    cur.ranges.push(plus ? [start, start + plus - 1] : [start + 0.5, start + 0.5]);
    cur.lines += minus + plus;
  }
  return { files, partial: false };
}

function show(repo, sha, file) {
  const r = run(repo, repo.path, ['cat-file', '-s', `${sha}:${file}`]);
  if (r.code !== 0 || Number(r.out.trim()) > LIMITS.fileBytes) return null;
  const c = run(repo, repo.path, ['show', `${sha}:${file}`]);
  return c.code === 0 && !c.out.includes('\0') ? c.out : null;
}

// Adds files nobody has committed or staged yet to a snapshot commit, through
// an index of its own: the worktree, its real index and its stash stay as they
// are. Regular files only, up to fileBytes each and untrackedBytes in all.
function withUntracked(repo, dir, snapshot, head, files) {
  let budget = LIMITS.untrackedBytes;
  const take = files.filter((f) => {
    let st;
    try { st = fs.lstatSync(path.join(dir, f)); } catch { return false; }
    if (!st.isFile() || st.size > LIMITS.fileBytes || st.size > budget) return false;
    budget -= st.size;
    return true;
  });
  if (!take.length) return null;
  const index = path.join(os.tmpdir(), `agenthaven-forecast-${process.pid}-${crypto.randomBytes(5).toString('hex')}.index`);
  const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' };
  try {
    if (run(repo, dir, ['read-tree', snapshot], { env }).code !== 0) return null;
    for (let i = 0; i < take.length; i += 50) if (run(repo, dir, ['add', '--', ...take.slice(i, i + 50)], { env }).code !== 0) return null;
    const tree = run(repo, dir, ['write-tree'], { env });
    if (tree.code !== 0) return null;
    const c = run(repo, dir, ['commit-tree', tree.out.trim(), '-p', head, '-m', 'agenthaven forecast: uncommitted and new files']);
    return c.code === 0 && c.out.trim() ? c.out.trim() : null;
  } finally { fs.rmSync(index, { force: true }); }
}

// One branch in flight: what it changed, down to the symbols.
function profile(repo, task, tip) {
  const wt = task.worktree;
  const head = revParse(repo, `refs/heads/${wt.branch}`);
  if (!head) return null;
  let snapshot = head;
  let untracked = [];
  let dirty = false;
  if (fs.existsSync(wt.path) && run(repo, wt.path, ['rev-parse', 'HEAD']).out.trim() === head) {
    // `git stash create` writes a commit object of the uncommitted edits: no ref, no stash entry, no file changes.
    const s = run(repo, wt.path, ['stash', 'create', 'agenthaven forecast']);
    if (s.code === 0 && /^[0-9a-f]{40,64}$/.test(s.out.trim())) { snapshot = s.out.trim(); dirty = true; }
    untracked = nul(run(repo, wt.path, ['ls-files', '--others', '--exclude-standard', '-z']).out).slice(0, LIMITS.untracked);
    if (untracked.length) {
      dirty = true;
      // New files count with their contents: in the trial merges and the symbols they use.
      snapshot = withUntracked(repo, wt.path, snapshot, head, untracked) || snapshot;
    }
  }
  const base = run(repo, repo.path, ['merge-base', tip, head]).out.trim() || tip;
  const diff = diffOf(repo, base, snapshot);
  const changed = {};
  let lines = 0;
  const removed = new Map(); // name -> file
  const signatures = new Map();
  const idents = new Set();
  const declared = new Set();
  let outlined = 0;
  for (const [file, f] of diff.files) {
    lines += f.lines;
    const entry = { symbols: [] };
    changed[file] = entry;
    for (const id of symbols.identifiers(f.added.join('\n'))) idents.add(id);
    if (!symbols.known(file) || (outlined += 1) > LIMITS.outlines) continue;
    const before = symbols.scan(show(repo, base, file) || '', file);
    const afterText = f.deleted ? '' : show(repo, snapshot, file);
    const after = symbols.scan(afterText || '', file);
    if (afterText === null && !f.deleted) continue;
    const t = symbols.touched(after, f.ranges);
    entry.symbols = t.names.slice(0, 200);
    const had = new Set(before.map((d) => d.name));
    const has = new Set(after.map((d) => d.name));
    for (const name of has) declared.add(name);
    for (const d of before) if (!has.has(d.name) && d.name.length >= 3) removed.set(d.name, file);
    const changedLine = new Set(t.signatures);
    for (const d of after) if (changedLine.has(d.qualified) && had.has(d.name) && d.name.length >= 3) signatures.set(d.name, file);
  }
  for (const name of declared) removed.delete(name); // moved to another file, not removed
  for (const f of untracked) if (!changed[f]) changed[f] = { symbols: [], untracked: true }; // too large to read: by name only
  return { task, branch: wt.branch, head, snapshot, base, dirty, changed, lines, removed, signatures, idents, partial: diff.partial,
    behind: Number(run(repo, repo.path, ['rev-list', '--count', `${head}..${tip}`]).out.trim()) || 0 };
}

// Would these two commits merge? Uses `git merge-tree --write-tree` (git 2.38+),
// which touches no folder; older gits get a real trial merge in a scratch worktree.
function mergeTrier(repo) {
  let scratch = null;
  let native = true;
  const viaWorktree = (a, b) => {
    scratch ||= scratchAt(repo, 'forecast', a);
    must(repo, scratch.dir, ['checkout', '-f', '--detach', a]);
    const r = run(repo, scratch.dir, ['merge', '--no-commit', '--no-ff', b]);
    const files = r.code === 0 ? [] : nul(run(repo, scratch.dir, ['diff', '--name-only', '--diff-filter=U', '-z']).out);
    if (run(repo, scratch.dir, ['merge', '--abort']).code !== 0) run(repo, scratch.dir, ['reset', '--hard', a]);
    return { clean: r.code === 0, files, failed: r.code !== 0 && !files.length };
  };
  return {
    try(a, b, { engine } = {}) {
      if (native && engine !== 'worktree') {
        const r = run(repo, repo.path, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', a, b]);
        if (r.code === 0) return { clean: true, files: [] };
        if (r.code === 1) return { clean: false, files: [...new Set(nul(r.out).slice(1))] };
        native = false; // this git does not know --write-tree
      }
      return viaWorktree(a, b);
    },
    done() { try { scratch?.remove(); } catch { /* cleaned by the next landing run */ } },
  };
}

const RANK = { done: 0, review: 1, doing: 2, blocked: 3, todo: 4 };
const RISK = { conflict: 'high', breaks: 'high', signature: 'medium', 'same-symbol': 'medium', 'same-file': 'low' };

// Which branches in flight will collide, how, and who should land first.
function forecast(store, { limit, engine } = {}) {
  const repo = repoOf(store);
  const cfg = settingsOf(store);
  const n = limit === undefined ? LIMITS.forecast : Number(limit);
  if (!Number.isInteger(n) || n < 2 || n > LIMITS.forecast) throw new ValidationError(`limit must be a whole number from 2 to ${LIMITS.forecast}`);
  const baseSha = revParse(repo, `refs/heads/${repo.base}`);
  if (!baseSha) throw new ValidationError(`target branch ${repo.base} not found in ${repo.path}`);
  const landedSha = revParse(repo, `refs/heads/${cfg.branch}`);
  const tip = landedSha && isAncestor(repo, baseSha, landedSha) ? landedSha : baseSha;
  const tipName = tip === baseSha ? repo.base : cfg.branch;
  const seen = new Set();
  const candidates = store.listTasks({ full: true })
    .filter((t) => t.worktree?.branch && (ACTIVE.includes(t.status) || (t.status === 'done' && t.landing?.status !== 'landed')))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .filter((t) => (seen.has(t.worktree.branch) ? false : seen.add(t.worktree.branch)));
  const trier = mergeTrier(repo);
  try {
    const profiles = [];
    let examined = 0;
    for (const t of candidates) {
      if (profiles.length >= n) break;
      examined += 1;
      const p = profile(repo, t, tip);
      if (!p || (!Object.keys(p.changed).length && !p.dirty)) continue;
      if (p.head !== tip && isAncestor(repo, p.head, tip) && !p.dirty) continue; // already landed
      profiles.push(p);
    }
    const idOf = (p) => p.task.id;
    const row = (p) => ({ id: p.task.id, title: p.task.title, agent: p.task.assignee, status: p.task.status });
    const branches = profiles.map((p) => {
      const target = Object.keys(p.changed).length ? trier.try(tip, p.snapshot, { engine }) : { clean: true, files: [] };
      return { ...row(p), branch: p.branch, files: Object.keys(p.changed).length, lines: p.lines, uncommitted: p.dirty, behind: p.behind,
        conflictsWithTarget: target.clean ? [] : target.files.slice(0, 20), ...(p.partial ? { note: 'diff too large to read: files only' } : {}) };
    });
    const pairs = [];
    const edges = []; // [first, second]
    for (let i = 0; i < profiles.length; i++) {
      for (let j = i + 1; j < profiles.length; j++) {
        const a = profiles[i];
        const b = profiles[j];
        const shared = Object.keys(a.changed).filter((f) => b.changed[f]);
        const kinds = [];
        const pair = { a: row(a), b: row(b) };
        if (shared.length) {
          const trial = trier.try(a.snapshot, b.snapshot, { engine });
          if (!trial.clean) { kinds.push('conflict'); pair.conflicts = trial.files.slice(0, 20); }
          const same = [];
          for (const f of shared) for (const s of a.changed[f].symbols) if (b.changed[f].symbols.includes(s)) same.push(`${f}#${s}`);
          if (same.length) { kinds.push('same-symbol'); pair.symbols = same.slice(0, LIMITS.names); }
          kinds.push('same-file');
          pair.files = shared.slice(0, 20);
        }
        // One removes or renames a symbol the other one's new code uses: git merges it, the build breaks.
        const uses = (changer, user, map) => [...map].filter(([name, file]) => user.idents.has(name) && !user.removed.has(name) && !user.signatures.has(name))
          .map(([name, file]) => ({ symbol: name, file, changedBy: idOf(changer), usedBy: idOf(user) }));
        const breaks = [...uses(a, b, a.removed), ...uses(b, a, b.removed)];
        const sigs = [...uses(a, b, a.signatures), ...uses(b, a, b.signatures)];
        if (breaks.length) { kinds.push('breaks'); pair.breaks = breaks.slice(0, LIMITS.names); }
        if (sigs.length) { kinds.push('signature'); pair.signatures = sigs.slice(0, LIMITS.names); }
        if (!kinds.length) continue;
        const order = ['conflict', 'breaks', 'signature', 'same-symbol', 'same-file'];
        pair.kind = order.find((k) => kinds.includes(k));
        pair.kinds = order.filter((k) => kinds.includes(k));
        pair.risk = RISK[pair.kind];
        // Who goes first.
        const changers = new Set([...breaks, ...sigs].map((x) => x.changedBy));
        let first;
        let why;
        if (b.task.dependsOn.includes(a.task.id) || a.task.dependsOn.includes(b.task.id)) { first = b.task.dependsOn.includes(a.task.id) ? a : b; why = 'the other task depends on it'; } else if (changers.size === 1) { first = changers.has(idOf(a)) ? a : b; why = `it changes ${[...breaks, ...sigs][0].symbol}, which the other one uses: the user adapts to the new shape once`; } else if (RANK[a.task.status] !== RANK[b.task.status]) { first = RANK[a.task.status] < RANK[b.task.status] ? a : b; why = `it is further along (${first.task.status})`; } else if (a.lines !== b.lines) { first = a.lines < b.lines ? a : b; why = 'it is the smaller change: the larger one merges the result once'; } else if (a.task.priority !== b.task.priority) { first = a.task.priority < b.task.priority ? a : b; why = 'it has the higher priority'; } else { first = a.task.id < b.task.id ? a : b; why = 'no difference found: by task id'; }
        pair.first = { id: idOf(first), why };
        edges.push([idOf(first), idOf(first === a ? b : a)]);
        pairs.push(pair);
      }
    }
    const weight = { high: 0, medium: 1, low: 2 };
    pairs.sort((x, y) => weight[x.risk] - weight[y.risk]);
    // A landing order that honours every "first", ties by how far along and how small.
    const left = new Map(profiles.map((p) => [idOf(p), p]));
    const order = [];
    const score = (p) => [RANK[p.task.status], p.task.priority, p.lines, p.task.id];
    const less = (x, y) => { const a = score(x); const b = score(y); for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1; return 0; };
    while (left.size) {
      const free = [...left.values()].filter((p) => !edges.some(([f, s]) => s === idOf(p) && left.has(f)));
      const next = (free.length ? free : [...left.values()]).sort(less)[0];
      const after = edges.filter(([f, s]) => s === idOf(next) && !left.has(f)).map(([f]) => f);
      order.push({ ...row(next), branch: next.branch, ...(after.length ? { after } : {}) });
      left.delete(idOf(next));
    }
    const high = pairs.filter((p) => p.risk === 'high').length;
    return { at: now(), target: tipName, branches, pairs, order, omitted: candidates.length - examined,
      advice: !pairs.length ? 'No overlap between the branches in flight: they can land in any order.'
        : high ? `${high} pair(s) will not combine as they are. Land in the order given; the second of each pair merges ${cfg.branch} into its branch after the first lands, before it submits.`
          : 'The branches merge, but some touch the same code: land in the order given and let the checks on the merged result decide.' };
  } finally { trier.done(); }
}

module.exports = { enqueue, dequeue, runTrain, startRun, schedule, status, forecast, setLanding, settingsOf, sweep, due, verifiedSha, moveBranch, diffOf, MODES, LIMITS, DEFAULTS };
