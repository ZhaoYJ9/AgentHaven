'use strict';
// `agenthaven doctor`: checks one workspace and the install around it, and says for
// every finding what to do about it. Read-only unless `fix` is set; a fix only does
// what is safe without a person deciding (remove a stale lock or a left-over
// temporary file, release expired claims, restore an unreadable workspace file from
// its newest readable backup, drop references to tasks that no longer exist, put
// tasks of an unknown assignee back on the board).
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('./store');
const connect = require('./connect');

const STALE_LOCK_MS = 10000;
const STALE_TMP_MS = 60000;
const LEVELS = ['ok', 'info', 'warn', 'error'];
const some = (list, n = 5) => `${list.slice(0, n).join(', ')}${list.length > n ? ` and ${list.length - n} more` : ''}`;
const parses = (file) => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); return Boolean(v) && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };
const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return null; } };

function diagnose(store, { fix = false, actor = 'you', root = path.join(__dirname, '..'), clients = {}, now = Date.now() } = {}) {
  const findings = [];
  const add = (check, level, title, extra = {}) => { const f = { check, level, title, ...extra }; findings.push(f); return f; };
  // Runs a fix and records what happened; a fix that fails leaves the finding as it was.
  const repair = (finding, fn) => {
    if (!fix) return false;
    try { fn(); Object.assign(finding, { fixed: true, level: 'ok' }); return true; } catch (err) { finding.fixError = err.message; return false; }
  };
  const ws = store.workspace;
  let entries = [];
  try { entries = fs.readdirSync(store.dataDir); } catch { /* an unreadable folder shows up below */ }

  // 1. The lock: a folder next to the workspace file, removed after every write.
  const lock = `${store.file}.lock`;
  const lockAge = mtime(lock) === null ? null : now - mtime(lock);
  if (lockAge === null) add('lock', 'ok', 'No lock is held.');
  else if (lockAge > STALE_LOCK_MS) {
    const f = add('lock', 'warn', `A stale lock is left from a process that stopped ${Math.round(lockAge / 1000)} s ago.`, { fix: `The next write removes it by itself; to do it now: agenthaven doctor --fix (removes ${lock})`, fixable: true });
    repair(f, () => fs.rmdirSync(lock));
  } else add('lock', 'info', 'Another process is writing right now (the lock is fresh).');

  // 2. The workspace file and its backups.
  const backups = entries.filter((f) => f.startsWith(`${ws}.json.bak`) || f === `${ws}.json.before-import`)
    .map((f) => path.join(store.dataDir, f)).sort((a, b) => (mtime(b) || 0) - (mtime(a) || 0));
  let raw = null;
  try { raw = fs.readFileSync(store.file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') add('workspace', 'error', `The workspace file cannot be read: ${err.message}`, { file: store.file, fix: 'Check the permissions of the file and its folder.' }); }
  let readable = raw !== null;
  if (raw === null && !findings.some((f) => f.check === 'workspace')) {
    add('workspace', 'info', `Workspace "${ws}" has no file yet: the board is empty.`, { file: store.file, backups: backups.length });
  } else if (raw !== null) {
    let parsed;
    let problem = null;
    try { parsed = JSON.parse(raw.replace(/^﻿/, '')); } catch (err) { problem = `is not valid JSON (${err.message})`; }
    if (!problem && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) problem = 'does not hold a workspace object';
    if (!problem) for (const key of ['tasks', 'notes', 'log', 'messages']) if (parsed[key] !== undefined && !Array.isArray(parsed[key])) problem = `has a "${key}" that is not a list`;
    if (!problem) add('workspace', 'ok', `The workspace file is valid JSON (${raw.length} bytes${backups.length ? `, ${backups.length} backup(s) next to it` : ', no backup next to it'}).`, { file: store.file, backups: backups.length });
    else {
      readable = false;
      const good = backups.find(parses);
      const f = add('workspace', 'error', `The workspace file ${problem}.`, { file: store.file, backups: backups.length,
        fix: good ? `Restore the newest readable backup: agenthaven doctor --fix (keeps the broken file as ${path.basename(store.file)}.broken-<time> and copies ${path.basename(good)} over it)`
          : 'No readable backup exists. Repair the JSON by hand, or move the file away to start an empty board.', fixable: Boolean(good) });
      if (good && repair(f, () => { fs.renameSync(store.file, `${store.file}.broken-${now}`); fs.copyFileSync(good, store.file); })) { f.restoredFrom = good; readable = true; }
    }
  }

  // 3. Temporary files a crashed write left behind.
  const tmp = entries.filter((f) => f.startsWith(`${ws}.json.`) && f.endsWith('.tmp')).map((f) => path.join(store.dataDir, f)).filter((f) => now - (mtime(f) ?? now) > STALE_TMP_MS);
  if (tmp.length) {
    const f = add('temp-files', 'warn', `${tmp.length} temporary file(s) are left from a write that did not finish.`, { files: tmp.slice(0, 10), fix: 'Delete them: agenthaven doctor --fix', fixable: true });
    repair(f, () => { for (const file of tmp) fs.rmSync(file, { force: true }); });
  } else add('temp-files', 'ok', 'No left-over temporary files.');

  // 4-8 need the board itself.
  let data = null;
  if (readable) { try { data = store.read(); } catch (err) { add('board', 'error', `The board cannot be loaded: ${err.message}`, { fix: 'Repair or restore the workspace file (see above).' }); } }
  if (data) {
    const expired = data.tasks.filter((t) => t.status === 'doing' && t.assignee && t.leaseUntil && Date.parse(t.leaseUntil) <= store.now());
    if (expired.length) {
      const f = add('leases', 'warn', `${expired.length} claim(s) have expired and are not released yet: ${some(expired.map((t) => `${t.id} (${t.assignee})`))}.`, { tasks: expired.slice(0, 20).map((t) => t.id),
        fix: 'Any write to the board releases them (after a long silence, such as a computer that slept, the holder gets one more lease first); to do it now: agenthaven doctor --fix', fixable: true });
      repair(f, () => store.withLock(() => {}));
    } else add('leases', 'ok', 'No expired claims.');

    const orphans = data.tasks.filter((t) => t.status !== 'done' && t.assignee && !data.agents[t.assignee]);
    if (orphans.length) {
      const f = add('assignees', 'warn', `${orphans.length} task(s) are held by a name that is not on the board: ${some(orphans.map((t) => `${t.id} (${t.assignee})`))}.`, { tasks: orphans.slice(0, 20).map((t) => t.id),
        fix: 'Put them back on the board: agenthaven doctor --fix, or per task: agenthaven task release <id> --agent you', fixable: true });
      repair(f, () => { for (const t of orphans) store.handoff(t.id, { actor, summary: `Doctor: ${t.assignee} is not on the board, so nobody could continue this claim. Back on the board.` }); });
    } else add('assignees', 'ok', 'Every claimed task is held by a known agent.');

    const ids = new Set(data.tasks.map((t) => t.id));
    const dangling = data.tasks.filter((t) => t.dependsOn.some((d) => !ids.has(d)) || (t.parent && !ids.has(t.parent)));
    if (dangling.length) {
      const f = add('references', 'warn', `${dangling.length} task(s) point at a dependency or parent that no longer exists: ${some(dangling.map((t) => t.id))}.`, { tasks: dangling.slice(0, 20).map((t) => t.id),
        fix: 'Drop the dead references: agenthaven doctor --fix', fixable: true });
      repair(f, () => store.withLock((d) => {
        const have = new Set(d.tasks.map((t) => t.id));
        for (const t of d.tasks) {
          const deps = t.dependsOn.filter((x) => have.has(x));
          const parent = t.parent && have.has(t.parent) ? t.parent : null;
          if (deps.length === t.dependsOn.length && parent === t.parent) continue;
          Object.assign(t, { dependsOn: deps, parent, version: t.version + 1 });
          Store.log(d, actor, 'doctor.fixed', t.id, 'removed references to tasks that no longer exist');
        }
      }));
    } else add('references', 'ok', 'Every dependency and parent exists.');

    const repo = data.settings.repo;
    const exists = (p) => typeof p === 'string' && fs.existsSync(p);
    if (repo?.path && !exists(repo.path)) add('worktrees', 'error', `The repository folder is gone: ${repo.path}`, { fix: 'Point the board at the repository again: agenthaven repo <path>' });
    const dead = data.tasks.filter((t) => t.status !== 'done' && t.worktree?.path && !exists(t.worktree.path));
    if (dead.length) {
      add('worktrees', 'warn', `${dead.length} task(s) have a worktree folder that no longer exists: ${some(dead.map((t) => `${t.id} (${t.worktree.path})`), 3)}.`, { tasks: dead.slice(0, 20).map((t) => t.id),
        fix: 'The agent on the task calls create_worktree again (it makes a new one); then run "git worktree prune" in the repository.', fixable: false });
    } else if (!findings.some((f) => f.check === 'worktrees')) add('worktrees', 'ok', data.tasks.some((t) => t.worktree) ? 'Every worktree of an open task exists.' : 'No task has a worktree.');

    // Two workspaces that write WORKBOARD.md into one folder overwrite each other.
    const dir = data.settings.workboardDir;
    if (!dir) add('workboard', 'ok', 'The board is not shared as files.');
    else {
      const same = [];
      for (const other of Store.listWorkspaces(store.dataDir)) {
        if (other === ws) continue;
        try {
          const theirs = JSON.parse(fs.readFileSync(path.join(store.dataDir, `${other}.json`), 'utf8').replace(/^﻿/, ''))?.settings?.workboardDir;
          if (typeof theirs === 'string' && path.resolve(theirs) === path.resolve(dir)) same.push(other);
        } catch { /* a missing or broken neighbour is its own doctor run */ }
      }
      if (!exists(dir)) add('workboard', 'warn', `The linked folder does not exist: ${dir}`, { fix: `Link an existing folder (agenthaven link <folder> --workspace ${ws}) or stop sharing (agenthaven unlink --workspace ${ws}).` });
      if (same.length) add('workboard', 'warn', `Workspace(s) ${same.join(', ')} sync into the same folder as "${ws}" (${dir}): they overwrite each other's WORKBOARD.md.`, { workspaces: same, fix: `Keep one workspace per folder: agenthaven unlink --workspace ${same[0]}` });
      if (!findings.some((f) => f.check === 'workboard')) add('workboard', 'ok', `The board is shared as files in ${dir}; no other workspace uses that folder.`);
    }
  }

  // 9. The Claude Code plugin files that ship with a source or app install.
  // Each file is read once: 'missing', 'invalid' or the parsed object.
  const load = (file) => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return 'missing'; }
    try { const v = JSON.parse(text.replace(/^\uFEFF/, '')); return v && typeof v === 'object' ? v : 'invalid'; } catch { return 'invalid'; }
  };
  const pluginFiles = ['.claude-plugin/plugin.json', 'claude/mcp.json', 'claude/hooks.json'];
  const loaded = pluginFiles.map((f) => [f, load(path.join(root, f))]);
  const missing = loaded.filter(([, v]) => v === 'missing').map(([f]) => f);
  const invalid = loaded.filter(([, v]) => v === 'invalid').map(([f]) => f);
  if (missing.length === pluginFiles.length) add('plugin', 'info', 'This install has no Claude Code plugin files (an npm install does not ship them).', { fix: 'Connect Claude Code with: agenthaven connect claude-code, or install the plugin from the repository.' });
  else if (missing.length) add('plugin', 'error', `Plugin file(s) missing: ${missing.join(', ')}.`, { fix: 'Reinstall AgentHaven, or restore the files from the repository.' });
  else if (invalid.length) add('plugin', 'error', `Plugin file(s) that are not valid JSON: ${invalid.join(', ')}.`, { fix: 'Reinstall AgentHaven, or restore the files from the repository.' });
  else {
    const version = loaded[0][1].version;
    const pkgJson = load(path.join(root, 'package.json'));
    const pkgVersion = typeof pkgJson === 'object' ? pkgJson.version : null;
    if (pkgVersion && version !== pkgVersion) add('plugin', 'warn', `The plugin says version ${version}, the package ${pkgVersion}.`, { fix: 'Update the plugin: claude plugin marketplace update agenthaven, then reinstall it.' });
    else add('plugin', 'ok', `The Claude Code plugin files are present${version ? ` (version ${version})` : ''}.`);
  }

  // 10. The MCP configuration of the agent apps on this computer.
  let list = [];
  try { list = connect.detect(clients); } catch (err) { add('clients', 'warn', `The agent apps could not be checked: ${err.message}`); }
  for (const c of list) {
    if (c.state === 'broken-config') add('clients', 'error', `${c.label}: its configuration cannot be read (${c.error}).`, { file: c.file, fix: `Repair ${c.file} (AgentHaven keeps a .agenthaven-backup copy next to a file it changed), then run: agenthaven connect ${c.id}` });
    else if (c.state === 'outdated') add('clients', 'warn', `${c.label} points at an AgentHaven that is no longer there.`, { file: c.file, fix: `agenthaven connect ${c.id}` });
    else if (c.state === 'not-connected') add('clients', 'info', `${c.label} is installed but not connected.`, { file: c.file, fix: `agenthaven connect ${c.id}` });
  }
  const connected = list.filter((c) => c.state === 'connected' || c.state === 'plugin').map((c) => c.label);
  if (list.length && !findings.some((f) => f.check === 'clients')) add('clients', 'ok', connected.length ? `Connected agent apps: ${connected.join(', ')}.` : 'No agent app is installed on this computer.');
  else if (connected.length) add('clients', 'ok', `Connected agent apps: ${connected.join(', ')}.`);

  const summary = Object.fromEntries(LEVELS.map((l) => [l, findings.filter((f) => f.level === l).length]));
  return { workspace: ws, dataDir: store.dataDir, healthy: summary.warn === 0 && summary.error === 0, summary, fixed: findings.filter((f) => f.fixed).length, findings };
}

module.exports = { diagnose };
