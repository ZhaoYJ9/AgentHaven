'use strict';
// AgentHaven workspace store: one JSON file per workspace, atomic writes,
// optimistic concurrency (version numbers) and an append-only activity log.
//
// The board is built for many agents from different vendors at once:
// - leases: a claimed task returns to the board when its agent goes quiet,
// - dependencies, priorities and skills decide what `nextTask` hands out,
// - acceptance criteria and review by someone else gate "done",
// - progress, usage (tokens, cost), metrics and budgets per task,
// - an agent registry with presence, comments, and a cursor-based event feed.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const STATUSES = ['todo', 'doing', 'blocked', 'review', 'done'];
const ACTIVE = ['doing', 'blocked', 'review'];
const AGENT_KINDS = ['llm', 'human', 'neural-network', 'script', 'other'];
const WORKSPACE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SCHEMA = 2;
const ESCALATE_AT = 3; // expiries, rejections or handoff bounces before a task is escalated
const LIMITS = { messages: 2000, files: 100, deps: 50, skills: 20, criteria: 50, comments: 300, metricKeys: 20, metricPoints: 500, log: 5000 };

const minutes = (env, fallback) => {
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const LEASE_MS = minutes(process.env.AGENTHAVEN_LEASE_MINUTES, 30) * 60000;
const ONLINE_MS = 2 * 60000;
const IDLE_MS = 15 * 60000;
const CLOCK_SLACK_MS = 60000; // two processes on one computer never disagree about the time by this much

// Paths are compared in one normal form: forward slashes, no `./`, `//` or `a/../`,
// no trailing slash, Unicode NFC (macOS hands out decomposed names).
const normFile = (f) => {
  const s = String(f).trim().normalize('NFC').replace(/\\/g, '/');
  if (!s) return '';
  const n = path.posix.normalize(s).replace(/^\.\/+/, '').replace(/\/+$/, '');
  return n === '.' ? '' : n;
};
// Windows and macOS file systems ignore case by default: `src/Api.js` and
// `src/api.js` are one file there, so claims on them must collide.
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const foldCase = (s, ci = CASE_INSENSITIVE_FS) => (ci ? s.toLowerCase() : s);
const ABSOLUTE_RE = /^(?:\/|[A-Za-z]:\/)/;
// An absolute path inside one of `roots` (the repository, a task worktree)
// becomes the path relative to that root, which is how the board names files.
// The path of absolute `file` relative to absolute `root`, or null when it is not inside.
const relInside = (file, root, ci = CASE_INSENSITIVE_FS) => {
  const n = normFile(file);
  const r = root ? normFile(root) || (/^[\\/]/.test(String(root).trim()) ? '/' : '') : '';
  if (!r || !ABSOLUTE_RE.test(`${n}/`) || !ABSOLUTE_RE.test(`${r}/`)) return null;
  // Lower-casing may change a string's length for a few letters; compare exactly then.
  const sameLength = n.toLowerCase().length === n.length && r.toLowerCase().length === r.length;
  const fold = (s) => foldCase(s, ci && sameLength);
  if (fold(n) === fold(r)) return '';
  const base = r.endsWith('/') ? r : `${r}/`; // "/" and "C:/" keep their slash
  return fold(n).startsWith(fold(base)) ? n.slice(base.length) : null;
};
const relFile = (file, roots = [], ci = CASE_INSENSITIVE_FS) => {
  for (const root of roots) {
    const rel = relInside(file, root, ci);
    if (rel !== null) return rel;
  }
  return normFile(file);
};
// A file name with a line break or another control character is never a real
// claim; it is a way to draw headings into WORKBOARD.md.
const assertPlainPath = (f) => {
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(String(f).trim())) throw new ValidationError('file names cannot contain line breaks or control characters');
  return f;
};
const normFiles = (files, roots = []) => (Array.isArray(files) ? [...new Set(files.map((f) => relFile(assertPlainPath(f), roots)).filter(Boolean))].slice(0, LIMITS.files) : []);
// Paths overlap when equal or when one is a directory prefix of the other.
const overlaps = (a, b, ci = CASE_INSENSITIVE_FS) => {
  const x = foldCase(a, ci); const y = foldCase(b, ci);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};
const normWords = (list, max) => (Array.isArray(list) ? [...new Set(list.map((s) => String(s).trim().toLowerCase()).filter(Boolean))].slice(0, max) : []);

class ConflictError extends Error {
  constructor(message, current) {
    super(message);
    this.name = 'ConflictError';
    this.code = 'CONFLICT';
    this.current = current;
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'INVALID';
  }
}

class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.code = 'NOT_FOUND';
  }
}

function defaultDataDir() {
  if (process.env.AGENTHAVEN_HOME) return process.env.AGENTHAVEN_HOME;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AgentHaven');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'AgentHaven');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'agenthaven');
}

// Names that become object keys (agents, metrics). `__proto__` and friends
// would reach Object.prototype through a plain object, so they are never names.
// Settings only a person changes: the lead and other agents never do, through any door.
const HUMAN_SETTINGS = ['inboxHuman', 'dod', 'staleHours', 'archiveDays', 'webhooks', 'templates', 'landing'];
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NAME_FIELDS = new Set(['actor', 'agent', 'name', 'assignee', 'reviewer', 'to']);
const isReservedKey = (key) => RESERVED_KEYS.has(String(key).trim());
// A map that user-chosen keys cannot use to reach Object.prototype.
const safeMap = (value) => Object.assign(Object.create(null), value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function requireText(value, field, max = 10000) {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${field} is required`);
  if (value.length > max) throw new ValidationError(`${field} is too long (max ${max})`);
  if (NAME_FIELDS.has(field) && isReservedKey(value)) throw new ValidationError(`${field} "${value.trim()}" is a reserved word; pick another name`);
  return value.trim();
}

function optionalText(value, field, max = 10000) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be text`);
  if (value.length > max) throw new ValidationError(`${field} is too long (max ${max})`);
  return value;
}

function priorityOf(value) {
  if (value === undefined || value === null) return 2;
  const p = typeof value === 'string' ? Number(value.replace(/^p/i, '')) : value;
  if (!Number.isInteger(p) || p < 0 || p > 3) throw new ValidationError('priority must be 0 (urgent) to 3 (low)');
  return p;
}

function nonNegative(value, field) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ValidationError(`${field} must be a number ≥ 0`);
  return value;
}

function reviewsOf(value) {
  if (value === undefined || value === null) return 1;
  if (!Number.isInteger(value) || value < 1 || value > 5) throw new ValidationError('reviewsRequired must be 1 to 5');
  return value;
}

function budgetOf(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object') throw new ValidationError('budget must be an object like {"costUsd": 5, "tokens": 2000000}');
  const b = {};
  if (value.costUsd !== undefined) b.costUsd = nonNegative(value.costUsd, 'budget.costUsd');
  if (value.tokens !== undefined) b.tokens = nonNegative(value.tokens, 'budget.tokens');
  return Object.keys(b).length ? b : null;
}

const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const now = () => new Date().toISOString();

function criteriaFrom(list, previous = []) {
  if (!Array.isArray(list)) throw new ValidationError('criteria must be a list of text');
  return list.slice(0, LIMITS.criteria).map((item) => {
    const text = requireText(typeof item === 'string' ? item : item?.text, 'criterion', 500);
    const old = previous.find((c) => c.text === text);
    return old || { id: newId('c'), text, done: false };
  });
}

// Fills in fields added after schema 1, so old workspace files keep working.
function upgradeTask(t) {
  t.priority ??= 2;
  t.files ||= [];
  t.dependsOn ||= [];
  t.skills ||= [];
  t.criteria ||= [];
  t.review ??= false;
  t.progress ??= null;
  t.usage ||= { tokens: 0, costUsd: 0 };
  t.budget ??= null;
  t.metrics = safeMap(t.metrics);
  t.comments ||= [];
  t.handoffs ||= [];
  t.leaseUntil ??= null;
  t.blockedReason ??= null;
  t.parent ??= null;
  t.questions ||= [];
  t.reviewer ??= null;
  t.reviewsRequired ??= 1;
  t.approvals ||= [];
  t.verification ??= null;
  t.escalated ??= null;
  t.counters ||= { expiries: 0, rejections: 0, bounces: 0 };
  return t;
}

class Store {
  constructor({ dataDir = defaultDataDir(), workspace = 'default', leaseMs = LEASE_MS, now = () => Date.now() } = {}) {
    if (!WORKSPACE_RE.test(workspace)) throw new ValidationError('invalid workspace name');
    this.dataDir = dataDir;
    this.workspace = workspace;
    this.leaseMs = leaseMs;
    this.now = now;
    this.file = path.join(dataDir, `${workspace}.json`);
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // Always re-read from disk so several processes (desktop app, MCP plugins
  // of different agents, the workboard sync) can share one workspace file.
  read() {
    let data;
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (raw === null) data = {};
    else {
      try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (err) { throw this.damaged(err.message); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw this.damaged('it does not hold a workspace object');
      for (const key of ['tasks', 'notes', 'log', 'messages']) {
        if (data[key] !== undefined && data[key] !== null && !Array.isArray(data[key])) throw this.damaged(`"${key}" is not a list`);
      }
    }
    // Per-read context, not written to disk: the injectable clock, and whether
    // this read serves a WORKBOARD.md line (which never acts as a human).
    Object.defineProperty(data, 'ctx', { value: { now: this.now, fileLine: Boolean(this.fileLine) }, enumerable: false });
    data.schema = SCHEMA;
    data.tasks ||= []; data.notes ||= []; data.log ||= []; data.settings ||= {}; data.messages ||= [];
    if (typeof data.settings !== 'object' || Array.isArray(data.settings)) data.settings = {};
    data.agents = safeMap(data.agents);
    data.msgSeq ??= 0;
    data.seq ??= data.log.length;
    data.log.forEach((e, i) => { e.seq ??= i + 1; });
    data.tasks.forEach(upgradeTask);
    return data;
  }

  // The error for a workspace file that cannot be read as a workspace. Nothing
  // is overwritten: the damaged file and the backup stay as they are.
  damaged(why) {
    const bak = `${this.file}.bak`;
    let backup = `No backup was found at ${bak}.`;
    try {
      const d = JSON.parse(fs.readFileSync(bak, 'utf8').replace(/^\uFEFF/, ''));
      if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('not a workspace');
      backup = `The backup ${bak} is readable (${Array.isArray(d.tasks) ? d.tasks.length : 0} task(s), saved ${fs.statSync(bak).mtime.toISOString()}). `
        + `To restore: stop AgentHaven, keep a copy of the damaged file, then copy ${bak} over ${this.file}.`;
    } catch (err) {
      if (err.code !== 'ENOENT') backup = `The backup ${bak} cannot be read either (${err.message}).`;
    }
    const error = new Error(`The workspace file ${this.file} is damaged (${why}). AgentHaven did not change it. ${backup}`);
    error.name = 'DamagedWorkspaceError';
    error.code = 'DAMAGED';
    error.file = this.file;
    error.backup = bak;
    return error;
  }

  write(data) {
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    this.rotateBackup();
    fs.renameSync(tmp, this.file);
  }

  // Keeps the previous version as `<workspace>.json.bak`. A write only happens
  // after the current file was read successfully, so the backup is always a file
  // that parsed. Writes replace the file by rename, so a hard link is enough
  // (no copy of a large file on every write); file systems without links copy.
  rotateBackup() {
    const bak = `${this.file}.bak`;
    const next = `${bak}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      try { fs.linkSync(this.file, next); } catch (err) {
        if (err.code === 'ENOENT') return;
        fs.copyFileSync(this.file, next);
      }
      fs.renameSync(next, bak);
    } catch { /* a backup is best effort: never block the write itself */
      try { fs.rmSync(next, { force: true }); } catch { /* nothing to clean */ }
    }
  }

  withLock(fn) {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + 5000;
    for (;;) {
      try { fs.mkdirSync(lock); break; } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try { // stale lock (crashed process)
          if (Date.now() - fs.statSync(lock).mtimeMs > 10000) { fs.rmdirSync(lock); continue; }
        } catch { /* lock vanished, retry */ }
        if (Date.now() > deadline) throw new Error('workspace is busy, try again');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
    const mine = Store.stamp(lock);
    try {
      const before = Store.stamp(this.file);
      const data = this.read();
      this.reap(data);
      const result = fn(data);
      data.clock = this.now(); // time of the last write: shows a computer that slept or a clock that moved
      // A write that ran longer than the stale-lock limit can find that another
      // process broke the lock and wrote in the meantime. Writing now would undo
      // that write, so this one is given up instead.
      if (Store.stamp(this.file) !== before || Store.stamp(lock) !== mine) throw new Error('workspace is busy, try again (another process wrote while this change was being made; nothing was saved)');
      this.write(data);
      return result;
    } finally {
      // Remove the lock only while it is still the one this process made.
      if (Store.stamp(lock) === mine) fs.rmdirSync(lock);
    }
  }

  // Identity of a file or folder as it is on disk now: changes when it is replaced or written.
  static stamp(file) {
    try {
      const s = fs.statSync(file, { bigint: true });
      return `${s.ino}:${s.mtimeNs}:${s.birthtimeNs}:${s.size}`;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  static log(data, actor, action, ref, detail) {
    data.seq += 1;
    data.log.push({ id: newId('evt'), seq: data.seq, at: now(), actor, action, ref, detail });
    if (data.log.length > LIMITS.log) data.log.splice(0, data.log.length - LIMITS.log);
  }

  // ---- presence and leases ------------------------------------------------

  // The store's clock (injectable for tests) as seen from static helpers.
  static clock(data) {
    return (data.ctx?.now || Date.now)();
  }

  static seen(data, actor) {
    if (isReservedKey(actor)) throw new ValidationError(`"${actor}" is a reserved word; pick another name`);
    const at = new Date(Store.clock(data)).toISOString();
    const agent = data.agents[actor] ||= { name: actor, kind: actor === 'you' ? 'human' : 'llm', firstSeen: at };
    agent.lastSeen = at;
    return agent;
  }

  lease(task) {
    task.leaseUntil = task.status === 'doing' && task.assignee
      ? new Date(this.now() + this.leaseMs).toISOString()
      : null;
    delete task.leaseGrace; // a renewal by the holder: the next silence may be forgiven again
  }

  // Returns tasks whose agent went quiet past the lease to the board.
  //
  // Leases are wall-clock times, and the wall clock is not always honest: a
  // laptop sleeps, a container is paused, someone sets the time. So:
  // - clock moved back: a lease can never run further ahead than one lease
  //   period, so it is shortened to that instead of staying valid for a day;
  // - nobody wrote to the workspace for more than half a lease (and at least a
  //   minute) and a lease ran
  //   out in that silence: that looks the same as a computer that slept, so the
  //   holder gets one more lease period (once) and it is not counted as an expiry.
  reap(data) {
    const t0 = this.now();
    const iso = (ms) => new Date(ms).toISOString();
    const last = Number.isFinite(data.clock) ? data.clock : null;
    const movedBack = last !== null && t0 < last - CLOCK_SLACK_MS;
    const silent = last !== null && t0 - last > Math.max(this.leaseMs / 2, CLOCK_SLACK_MS);

    for (const task of data.tasks) {
      if (task.status !== 'doing' || !task.assignee || !task.leaseUntil) continue;
      if (movedBack && Date.parse(task.leaseUntil) > t0 + this.leaseMs) {
        task.leaseUntil = iso(t0 + this.leaseMs);
        Store.log(data, 'agenthaven', 'task.lease_adjusted', task.id, { holder: task.assignee, why: 'the clock moved back' });
        continue;
      }
      if (Date.parse(task.leaseUntil) > t0) continue;

      const from = task.assignee;
      if (silent && task.leaseGrace !== task.leaseUntil) {
        task.leaseUntil = iso(t0 + this.leaseMs);
        task.leaseGrace = task.leaseUntil; // once per silence: any renewal by the holder changes leaseUntil
        Store.log(data, 'agenthaven', 'task.lease_grace', task.id, { holder: from, why: 'nothing was written to the workspace for a while (sleep or clock change?)' });
        continue;
      }

      task.handoffs.push({
        at: iso(t0),
        from,
        to: null,
        summary: `Lease expired: no sign of life from ${from} for ${Math.round(this.leaseMs / 60000)} min. Back on the board.`,
        nextSteps: '',
        auto: true
      });

      Object.assign(task, {
        assignee: null,
        status: 'todo',
        leaseUntil: null,
        updatedAt: iso(t0),
        lastActor: 'agenthaven',
        version: task.version + 1
      });
      delete task.leaseGrace;

      Store.log(data, 'agenthaven', 'task.lease_expired', task.id, { from });
      task.counters.expiries += 1;

      if (task.counters.expiries >= ESCALATE_AT) {
        Store.escalate(data, task, `claims expired ${task.counters.expiries} times: the task is probably too big or unclear (split it or clarify it)`);
      }
    }
  }

  hasExpired(data) {
    const t0 = this.now();
    if (Number.isFinite(data.clock) && t0 < data.clock - CLOCK_SLACK_MS && data.tasks.some((t) => t.status === 'doing' && t.leaseUntil && Date.parse(t.leaseUntil) > t0 + this.leaseMs)) return true;
    return data.tasks.some((t) => t.status === 'doing' && t.assignee && t.leaseUntil && Date.parse(t.leaseUntil) <= t0);
  }

  // Fresh state with expired leases released (takes the lock only when needed).
  fresh() {
    const data = this.read();
    if (!this.hasExpired(data)) return data;
    this.withLock(() => {});
    return this.read();
  }

  // Marks an agent as alive and renews the leases of the tasks it is doing.
  heartbeat({ actor, status } = {}) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => {
      const agent = Store.seen(data, actor);
      if (status !== undefined) agent.status = optionalText(status, 'status', 300) || '';
      const renewed = [];
      for (const t of data.tasks) if (t.assignee === actor && t.status === 'doing') { this.lease(t); renewed.push({ id: t.id, leaseUntil: t.leaseUntil }); }
      return { agent: actor, renewed };
    });
  }

  // ---- agents ---------------------------------------------------------------

  // An agent describes itself. Only a human may describe someone else (`agent`),
  // and only a human may give the kind "human": that kind carries a person's rights.
  registerAgent({ actor, agent: target, kind, vendor, model, skills, description }) {
    const by = requireText(actor, 'actor', 100);
    actor = target === undefined || target === null || target === '' ? by : requireText(target, 'agent', 100);
    if (kind !== undefined && !AGENT_KINDS.includes(kind)) throw new ValidationError(`kind must be one of ${AGENT_KINDS.join(', ')}`);
    return this.withLock((data) => {
      const human = Store.isHuman(data, by);
      if (actor !== by && !human) throw new ConflictError('only a human describes another agent; describe yourself');
      if (kind === 'human' && !human && actor !== 'you' && data.agents[actor]?.kind !== 'human') {
        throw new ConflictError('only a human can give the kind "human": a person does that in the dashboard or over the HTTP API (POST /api/agents with "agent" and "kind")');
      }
      const isNew = !data.agents[actor];
      if (actor !== by) Store.seen(data, by);
      const agent = Store.seen(data, actor);
      if (kind !== undefined) agent.kind = kind;
      if (vendor !== undefined) agent.vendor = optionalText(vendor, 'vendor', 100);
      if (model !== undefined) agent.model = optionalText(model, 'model', 100);
      if (description !== undefined) agent.description = optionalText(description, 'description', 500);
      if (skills !== undefined) agent.skills = normWords(skills, LIMITS.skills);
      if (isNew) Store.log(data, actor, 'agent.joined', actor, { kind: agent.kind, vendor: agent.vendor, model: agent.model });
      return agent;
    });
  }

  // One board name per running agent session. Two sessions that ask for the same
  // name (two Claude Code windows, say) get "name", "name#2", ... so they never
  // share claims or leases. A name is free again when its session ends
  // (releaseIdentity) or has been silent for a lease.
  claimIdentity({ name, session, cwd } = {}) {
    name = requireText(name, 'name', 90);
    session = requireText(session, 'session', 100);
    return this.withLock((data) => {
      const t0 = this.now();
      for (let n = 1; n <= 99; n += 1) {
        const candidate = n === 1 ? name : `${name}#${n}`;
        const known = data.agents[candidate];
        if (known && known.session && known.session !== session && t0 - Date.parse(known.lastSeen || 0) < this.leaseMs) continue;
        const agent = Store.seen(data, candidate);
        if (!known) Store.log(data, candidate, 'agent.joined', candidate, { kind: agent.kind, session: n > 1 ? `#${n}` : undefined });
        agent.session = session;
        agent.cwd = typeof cwd === 'string' ? cwd.slice(0, 1000) : null;
        if (n > 1) agent.base = name;
        return candidate;
      }
      throw new ConflictError(`99 sessions already use the name "${name}"`);
    });
  }

  releaseIdentity({ name, session } = {}) {
    if (!name || !session) return false;
    return this.withLock((data) => {
      const agent = data.agents[name];
      if (!agent || agent.session !== session) return false;
      agent.session = null;
      return true;
    });
  }

  // Agents with a live session, for the editor hooks (which have no MCP session of their own).
  sessions() {
    const t0 = this.now();
    return Object.values(this.fresh().agents)
      .filter((a) => a.session && t0 - Date.parse(a.lastSeen || 0) < this.leaseMs)
      .map((a) => ({ name: a.name, base: a.base || a.name, cwd: a.cwd || null }));
  }

  listAgents() {
    const data = this.fresh();
    const t0 = this.now();
    return Object.values(data.agents).map(({ session, cwd, ...a }) => {
      const age = t0 - Date.parse(a.lastSeen || 0);
      const doing = data.tasks.filter((t) => t.assignee === a.name && ACTIVE.includes(t.status)).map((t) => ({ id: t.id, title: t.title, status: t.status }));
      return { ...a, role: data.settings.lead === a.name ? 'lead' : undefined, skills: a.skills || [], presence: age < ONLINE_MS ? 'online' : age < IDLE_MS ? 'idle' : 'offline', tasks: doing };
    }).sort((a, b) => Date.parse(b.lastSeen || 0) - Date.parse(a.lastSeen || 0));
  }

  // ---- tasks ----------------------------------------------------------------

  // Folders an absolute file path may be given in: the repository and the task worktrees.
  static roots(data) {
    return [data.settings.repo?.path, ...data.tasks.map((t) => t.worktree?.path)].filter((r) => typeof r === 'string' && r);
  }

  static findTask(data, id) {
    const task = data.tasks.find((t) => t.id === id);
    if (!task) throw new NotFoundError(`task ${id} not found`);
    return task;
  }

  static depsOpen(data, task) {
    return task.dependsOn.map((id) => data.tasks.find((t) => t.id === id)).filter((d) => d && d.status !== 'done');
  }

  static checkDeps(data, id, deps) {
    if (!Array.isArray(deps)) throw new ValidationError('dependsOn must be a list of task ids');
    const list = [...new Set(deps.map(String))].slice(0, LIMITS.deps);
    for (const d of list) {
      if (d === id) throw new ValidationError('a task cannot depend on itself');
      if (!data.tasks.some((t) => t.id === d)) throw new ValidationError(`dependency ${d} not found`);
    }
    // Reject cycles: walk from each dependency and make sure we never reach `id`.
    const seen = new Set();
    const walk = (tid) => {
      if (tid === id) throw new ValidationError('dependencies would form a cycle');
      if (seen.has(tid)) return;
      seen.add(tid);
      for (const next of data.tasks.find((t) => t.id === tid)?.dependsOn || []) walk(next);
    };
    list.forEach(walk);
    return list;
  }

  // Throws when another agent is actively working on any of these files.
  static assertFilesFree(data, taskId, actor, files) {
    for (const other of data.tasks) {
      if (other.id === taskId || !ACTIVE.includes(other.status) || !other.assignee || other.assignee === actor) continue;
      const hit = files.find((f) => other.files.some((g) => overlaps(f, g)));
      if (hit) throw new ConflictError(`${hit} is being worked on by ${other.assignee} in "${other.title}" (${other.id})`, other);
    }
  }

  // With checks configured, approval needs AgentHaven's own passing run on the submitted commit.
  static assertVerified(data, task) {
    if (!data.settings.checks?.length) return;
    if (!task.submittedSha) {
      // With a repository there is always a commit to check; without one the checks have nothing to run on.
      if (data.settings.repo?.path || task.worktree) throw new ConflictError('no commit was recorded for this work, so the checks cannot vouch for it: its agent submits it again with submit_for_review', task);
      return;
    }
    const r = (task.receipts || []).filter((x) => x.sha === task.submittedSha).pop();
    if (!r) throw new ConflictError(`the checks have not run on the submitted commit ${task.submittedSha.slice(0, 10)}: run_checks first`, task);
    if (r.status === 'running') throw new ConflictError('the checks are still running; approve when they pass', task);
    if (r.status !== 'passed') throw new ConflictError(`the checks failed on the submitted commit: ${r.results.filter((x) => x.exitCode !== 0).map((x) => x.name).join(', ')}`, task);
    if (r.dirty) throw new ConflictError('the checks ran with uncommitted changes in the worktree; commit, submit again and let them run on the commit', task);
  }

  // A line in WORKBOARD.md names its writer itself and anyone who can write the
  // file can write any name, so such a line never carries a human's rights.
  static isHuman(data, actor) {
    if (data.ctx?.fileLine) return false;
    return Store.isHumanName(data, actor);
  }

  // Whether the name belongs to a person, wherever the request came from.
  static isHumanName(data, actor) {
    return actor === 'you' || data.agents[actor]?.kind === 'human';
  }

  // Who may do what a human does (close any task, raise budgets, apply dreams, answer escalations):
  // a human, or the lead agent. With no human around (agents-only mode) an agent can take the lead.
  static isAuthority(data, actor) {
    return Store.isHuman(data, actor) || (Boolean(data.settings.lead) && data.settings.lead === actor);
  }

  // Agents-only unless a human says otherwise; with no human ever on the board it is on by itself.
  static agentsOnly(data) {
    return data.settings.agentsOnly ?? !Object.values(data.agents).some((a) => a.kind === 'human');
  }

  static leadOnline(data) {
    const lead = data.settings.lead && data.agents[data.settings.lead];
    return Boolean(lead && Store.clock(data) - Date.parse(lead.lastSeen || 0) < IDLE_MS);
  }

  // ---- messages ---------------------------------------------------------------

  // `to`: an agent name, "everyone", "humans" (people and the lead) or "skill:<name>".
  static message(data, { from, to, body, task = null, kind = 'message' }) {
    data.msgSeq += 1;
    const m = { id: newId('msg'), seq: data.msgSeq, at: now(), from, to, body, task, kind };
    data.messages.push(m);
    if (data.messages.length > LIMITS.messages) data.messages.splice(0, data.messages.length - LIMITS.messages);
    return m;
  }

  static mentions(data, from, body, task) {
    const names = [...new Set((body.match(/(^|[^\w@])@([\w.-]{1,100})/g) || []).map((m) => m.replace(/^[^@]*@/, '')))];
    for (const name of names) if (name !== from && (data.agents[name] || name === 'everyone' || name === 'humans')) Store.message(data, { from, to: name, body, task, kind: 'mention' });
  }

  static forMe(data, m, actor) {
    if (m.from === actor) return false;
    if (m.to === actor || m.to === 'everyone') return true;
    if (m.to === 'humans') return Store.isAuthority(data, actor);
    if (m.to.startsWith('skill:')) return (data.agents[actor]?.skills || []).includes(m.to.slice(6));
    return false;
  }

  sendMessage({ actor, to, body, task }) {
    actor = requireText(actor, 'actor', 100);
    to = requireText(to, 'to', 100);
    body = requireText(body, 'body', 5000);
    return this.withLock((data) => {
      if (task) Store.findTask(data, task);
      const m = Store.message(data, { from: actor, to, body, task: task || null });
      Store.seen(data, actor);
      Store.log(data, actor, 'message.sent', task || null, { to, body: body.slice(0, 200) });
      return m;
    });
  }

  // Everything that needs this agent's attention, in one call.
  inbox({ actor, markRead = true } = {}) {
    actor = requireText(actor, 'actor', 100);
    const build = (data) => {
      const agent = data.agents[actor];
      const since = agent?.inboxSeq || 0;
      const skills = agent?.skills || [];
      const authority = Store.isAuthority(data, actor);
      const toMe = (to) => to === actor || (to === 'humans' && authority) || (to?.startsWith('skill:') && skills.includes(to.slice(6))) || to === 'everyone';
      const messages = data.messages.filter((m) => m.seq > since && Store.forMe(data, m, actor));
      const questions = data.tasks.flatMap((t) => t.questions.filter((q) => !q.answer && q.from !== actor && (toMe(q.to) || (q.to === 'anyone'))).map((q) => ({ task: t.id, title: t.title, ...q })));
      const answers = data.tasks.flatMap((t) => t.questions.filter((q) => q.from === actor && q.answer && !q.seenByAsker).map((q) => ({ task: t.id, title: t.title, ...q })));
      const reviews = data.tasks.filter((t) => t.status === 'review' && t.assignee !== actor && !t.approvals.includes(actor)
        && (t.reviewer === actor || (!t.reviewer && (skills.includes('review') || authority)))).map((t) => ({ id: t.id, title: t.title, by: t.assignee, verification: t.verification }));
      const escalations = authority ? data.tasks.filter((t) => t.escalated && t.status !== 'done').map((t) => ({ id: t.id, title: t.title, reason: t.escalated.reason, at: t.escalated.at })) : [];
      const mine = data.tasks.filter((t) => t.assignee === actor && t.status !== 'done').map((t) => ({ id: t.id, title: t.title, status: t.status, newComments: t.comments.filter((c) => c.actor !== actor && Date.parse(c.at) > Date.parse(agent?.inboxAt || 0)).length }));
      return { agent: actor, role: data.settings.lead === actor ? 'lead' : authority ? 'human' : 'agent', messages, questions, answers, reviews, escalations, myTasks: mine,
        goal: data.settings.goal || null, count: messages.length + questions.length + answers.length + reviews.length + escalations.length };
    };
    if (!markRead) return build(this.fresh());
    return this.withLock((data) => {
      const res = build(data);
      const agent = Store.seen(data, actor);
      agent.inboxSeq = data.msgSeq;
      agent.inboxAt = now();
      for (const t of data.tasks) for (const q of t.questions) if (q.from === actor && q.answer) q.seenByAsker = true;
      return res;
    });
  }

  // ---- escalation -----------------------------------------------------------

  // Loops and ping-pong are not solved by the agents caught in them: flag the task
  // for the lead or a human, and put it near the top of the board.
  static escalate(data, task, reason) {
    if (task.escalated) return;
    task.escalated = { at: now(), reason };
    task.priority = Math.min(task.priority, 1);
    task.comments.push({ id: newId('cmt'), at: now(), actor: 'agenthaven', body: `Escalated: ${reason}`, kind: 'escalation' });
    Store.message(data, { from: 'agenthaven', to: 'humans', body: `"${task.title}" needs a decision: ${reason}`, task: task.id, kind: 'escalation' });
    Store.log(data, 'agenthaven', 'task.escalated', task.id, reason);
  }

  resolveEscalation(id, { actor, note }) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => {
      if (!Store.isAuthority(data, actor)) throw new ConflictError('only a human or the lead resolves escalations');
      const task = Store.findTask(data, id);
      if (!task.escalated) throw new ConflictError('task is not escalated', task);
      task.comments.push({ id: newId('cmt'), at: now(), actor, body: `Escalation resolved${note ? `: ${note}` : ''}`, kind: 'escalation' });
      task.escalated = null;
      task.counters = { expiries: 0, rejections: 0, bounces: 0 };
      Object.assign(task, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      Store.log(data, actor, 'task.escalation_resolved', id, note || '');
      return task;
    });
  }

  // ---- lead, agents-only mode and the goal -----------------------------------------

  // A human appoints the lead; in agents-only mode an agent may take the lead
  // when there is none or the current lead has gone quiet.
  takeLead({ actor, agent }) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => {
      const target = agent ? requireText(agent, 'agent', 100) : actor;
      if (!Store.isAuthority(data, actor)) {
        if (target !== actor) throw new ConflictError('only a human appoints someone else as lead');
        if (!Store.agentsOnly(data)) throw new ConflictError('a human appoints the lead; agents can take the lead only in agents-only mode');
        if (data.settings.lead && data.settings.lead !== actor && Store.leadOnline(data)) throw new ConflictError(`${data.settings.lead} is the lead and online`);
      }
      const prev = data.settings.lead || null;
      data.settings.lead = target;
      Store.seen(data, target);
      Store.message(data, { from: actor, to: 'everyone', body: `${target} is now the lead${prev && prev !== target ? ` (was ${prev})` : ''}.`, kind: 'lead' });
      Store.log(data, actor, 'lead.changed', target, { from: prev });
      return { lead: target, previous: prev };
    });
  }

  setMode({ actor, agentsOnly }) {
    actor = requireText(actor, 'actor', 100);
    // A missing or mistyped field used to switch the mode off (and "false" on)
    // while the API still answered 200; refuse it before any write happens.
    if (typeof agentsOnly !== 'boolean') throw new ValidationError('agentsOnly must be true or false');
    return this.withLock((data) => {
      if (!Store.isAuthority(data, actor)) throw new ConflictError('only a human or the lead changes the mode');
      data.settings.agentsOnly = Boolean(agentsOnly);
      Store.log(data, actor, 'settings.updated', this.workspace, `agentsOnly=${data.settings.agentsOnly}`);
      return { agentsOnly: Store.agentsOnly(data), lead: data.settings.lead || null };
    });
  }

  // Whether "you:" lines in WORKBOARD.md act as the human. Off unless a person
  // switches it on (dashboard/HTTP as the human, or the CLI): everyone who can
  // write the file can type "you:", so this is the owner's call, never an agent's.
  setInboxHuman({ actor, on }) {
    actor = requireText(actor, 'actor', 100);
    if (typeof on !== 'boolean') throw new ValidationError('inboxHuman must be true or false');
    return this.withLock((data) => {
      if (!Store.isHuman(data, actor)) throw new ConflictError('only a human decides whether "you:" lines in WORKBOARD.md act as the human');
      data.settings.inboxHuman = on;
      Store.log(data, actor, 'settings.updated', this.workspace, `inboxHuman=${on}`);
      return { inboxHuman: on };
    });
  }

  setGoal({ actor, text, doneWhen }) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => {
      if (!Store.isAuthority(data, actor)) throw new ConflictError('only a human or the lead sets the goal');
      data.settings.goal = text ? { text: requireText(text, 'goal', 2000), doneWhen: optionalText(doneWhen, 'doneWhen', 2000) || '', by: actor, at: now() } : null;
      Store.message(data, { from: actor, to: 'everyone', body: text ? `New goal: ${text}${doneWhen ? ` — done when: ${doneWhen}` : ''}` : 'The goal was cleared.', kind: 'goal' });
      Store.log(data, actor, 'goal.set', this.workspace, text || '');
      return data.settings.goal;
    });
  }

  // Done means: criteria met, and reviewed by someone else when the task asks for review.
  // A human may close any task; an agent only its own (or an unclaimed) task without review.
  static assertCanFinish(data, task, actor) {
    const open = task.criteria.filter((c) => !c.done);
    if (open.length) throw new ConflictError(`${open.length} acceptance criteria still open: ${open.map((c) => c.text).join('; ')}`, task);
    const kids = data.tasks.filter((t) => t.parent === task.id && t.status !== 'done');
    if (kids.length) throw new ConflictError(`${kids.length} subtask(s) still open: ${kids.map((k) => `"${k.title}"`).join(', ')}`, task);
    if (task.questions.some((q) => !q.answer)) throw new ConflictError('a question on this task is still open; answer it or withdraw it first', task);
    if (Store.isAuthority(data, actor)) return;
    // A task in its own worktree is done only after AgentHaven's own checks pass there.
    if (data.settings.checks?.length && task.worktree) {
      const last = (task.receipts || []).slice(-1)[0];
      if (!last || last.status !== 'passed' || last.dirty) throw new ConflictError('run_checks must pass on your latest commit before this task is done', task);
    }
    if (task.review) throw new ConflictError('this task needs review by someone else: use submit_for_review, then another agent or a human approves', task);
  }

  // A compact view for lists: no comment threads or metric series.
  static summary(task) {
    const { comments, metrics, handoffs, receipts, ...rest } = task;
    const last = {};
    for (const [k, pts] of Object.entries(metrics)) if (pts.length) last[k] = pts[pts.length - 1].v;
    const r = receipts?.[receipts.length - 1];
    return { ...rest, metrics: last, comments: comments.length, lastHandoff: handoffs[handoffs.length - 1] || null,
      lastReceipt: r ? { status: r.status, sha: r.sha, at: r.finishedAt || r.startedAt } : null };
  }

  listTasks({ status, assignee, full = false } = {}) {
    if (status !== undefined && status !== null && status !== '' && !STATUSES.includes(status)) {
      throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
    }
    const data = this.fresh();
    return data.tasks
      .filter((t) => (!status || t.status === status) && (!assignee || t.assignee === assignee))
      .map((t) => (full ? t : { ...Store.summary(t), waitingOn: Store.depsOpen(data, t).map((d) => d.id), children: Store.children(data, t), openQuestions: t.questions.filter((q) => !q.answer).length }));
  }

  static children(data, task) {
    const kids = data.tasks.filter((t) => t.parent === task.id);
    return kids.length ? { total: kids.length, done: kids.filter((k) => k.status === 'done').length } : null;
  }

  getTask(id) {
    const data = this.fresh();
    const task = Store.findTask(data, id);
    return { ...task, waitingOn: Store.depsOpen(data, task).map((d) => ({ id: d.id, title: d.title, status: d.status })),
      subtasks: data.tasks.filter((t) => t.parent === task.id).map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee })) };
  }

  // Everything an agent needs to pick a task up cold, in one call: no lost context at handoffs.
  getContext(id, { actor } = {}) {
    const data = this.fresh();
    const task = Store.findTask(data, id);
    const brief = (t) => t && { id: t.id, title: t.title, status: t.status, assignee: t.assignee };
    const outcome = (t) => ({ ...brief(t), lastHandoff: t.handoffs[t.handoffs.length - 1] || null, verification: t.verification, reviewedBy: t.reviewedBy || null });
    const words = new Set(`${task.title} ${task.description}`.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    const related = data.notes.filter((n) => !n.tags.includes('lesson') && !n.quarantined)
      .map((n) => ({ n, score: (`${n.title} ${n.body}`.toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => words.has(w)).length }))
      .filter((x) => x.score > 1).sort((a, b) => b.score - a.score).slice(0, 5).map(({ n }) => ({ id: n.id, title: n.title, body: n.body.slice(0, 1500) }));
    const claims = data.tasks.filter((t) => t.id !== task.id && ACTIVE.includes(t.status) && t.assignee && t.files.some((f) => task.files.some((g) => overlaps(f, g))))
      .map((t) => ({ task: t.id, title: t.title, agent: t.assignee, files: t.files }));
    const t0 = this.now();
    const helpers = Object.values(data.agents).filter((a) => a.name !== actor && t0 - Date.parse(a.lastSeen || 0) < ONLINE_MS && (!task.skills.length || task.skills.some((sk) => (a.skills || []).includes(sk))))
      .map((a) => ({ name: a.name, vendor: a.vendor, skills: a.skills || [] }));
    return {
      task: { ...task, metrics: undefined },
      goal: data.settings.goal || null,
      parent: task.parent ? brief(data.tasks.find((t) => t.id === task.parent)) : null,
      subtasks: data.tasks.filter((t) => t.parent === task.id).map(brief),
      dependencies: task.dependsOn.map((d) => data.tasks.find((t) => t.id === d)).filter(Boolean).map(outcome),
      openQuestions: task.questions.filter((q) => !q.answer),
      recentComments: task.comments.slice(-20),
      relatedNotes: related,
      filesInUseNearby: claims,
      helpersOnline: helpers,
    };
  }

  createTask({ title, description, files, dependsOn, priority, skills, criteria, review, budget, parent, reviewsRequired, reviewer, actor }) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => {
      const id = newId('task');
      const task = upgradeTask({
        id,
        title: requireText(title, 'title', 200),
        description: optionalText(description, 'description') || '',
        status: 'todo',
        priority: priorityOf(priority),
        assignee: null,
        files: normFiles(files, Store.roots(data)),
        dependsOn: dependsOn === undefined ? [] : Store.checkDeps(data, id, dependsOn),
        skills: normWords(skills, LIMITS.skills),
        criteria: criteria === undefined ? [] : criteriaFrom(criteria),
        review: Boolean(review),
        budget: budgetOf(budget) || null,
        parent: parent ? Store.findTask(data, String(parent)).id : null,
        reviewsRequired: reviewsOf(reviewsRequired),
        reviewer: reviewer ? requireText(reviewer, 'reviewer', 100) : null,
        createdBy: actor,
        createdAt: now(),
        updatedAt: now(),
        version: 1,
      });
      Store.seen(data, actor);
      data.tasks.push(task);
      Store.log(data, actor, 'task.created', task.id, task.title);
      return task;
    });
  }

  // `version` is required: an agent must prove it saw the latest state, so
  // concurrent edits never silently overwrite each other.
  updateTask(id, { version, actor, ...changes }) {
    actor = requireText(actor, 'actor', 100);
    if (!Number.isInteger(version)) throw new ValidationError('version is required (read the task first)');
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.version !== version) {
        throw new ConflictError(`task was changed by ${task.lastActor || task.createdBy} (version ${task.version}); re-read and retry`, task);
      }
      if (task.assignee && task.assignee !== actor && !Store.isAuthority(data, actor)) {
        throw new ConflictError(`${task.assignee} holds this task; comment on it or ask them to hand it off`, task);
      }
      const applied = {};
      if (changes.title !== undefined) applied.title = requireText(changes.title, 'title', 200);
      if (changes.description !== undefined) applied.description = optionalText(changes.description, 'description');
      if (changes.status !== undefined) {
        if (!STATUSES.includes(changes.status)) throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
        applied.status = changes.status;
      }
      if (changes.assignee !== undefined) applied.assignee = changes.assignee === null || changes.assignee === '' ? null : requireText(changes.assignee, 'assignee', 100);
      if (changes.files !== undefined) applied.files = normFiles(changes.files, Store.roots(data));
      if (changes.priority !== undefined) applied.priority = priorityOf(changes.priority);
      if (changes.dependsOn !== undefined) applied.dependsOn = Store.checkDeps(data, id, changes.dependsOn);
      if (changes.skills !== undefined) applied.skills = normWords(changes.skills, LIMITS.skills);
      if (changes.criteria !== undefined) applied.criteria = criteriaFrom(changes.criteria, task.criteria);
      if (changes.review !== undefined) applied.review = Boolean(changes.review);
      if (changes.budget !== undefined) applied.budget = budgetOf(changes.budget);
      if (changes.reviewsRequired !== undefined) applied.reviewsRequired = reviewsOf(changes.reviewsRequired);
      if (changes.reviewer !== undefined) applied.reviewer = changes.reviewer ? requireText(changes.reviewer, 'reviewer', 100) : null;
      if (changes.parent !== undefined) {
        if (changes.parent === id) throw new ValidationError('a task cannot be its own parent');
        applied.parent = changes.parent ? Store.findTask(data, String(changes.parent)).id : null;
      }
      if (changes.blockedReason !== undefined) applied.blockedReason = optionalText(changes.blockedReason, 'blockedReason', 500) || null;
      if (!Object.keys(applied).length) throw new ValidationError('nothing to update');
      const next = { ...task, ...applied };
      if (!Store.isAuthority(data, actor)) Store.assertGatesKept(task, applied, next);
      if (applied.status === 'done' && task.status !== 'done') Store.assertCanFinish(data, task, actor);
      if (ACTIVE.includes(next.status) && next.assignee) {
        if (next.status === 'doing' && Store.depsOpen(data, next).length) throw new ConflictError(`waiting on ${Store.depsOpen(data, next).map((d) => `"${d.title}"`).join(', ')}`, task);
        Store.assertFilesFree(data, id, next.assignee, next.files);
      }
      if (next.status !== 'blocked') applied.blockedReason = null;
      Object.assign(task, applied, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      if (task.status === 'done') { task.leaseUntil = null; task.progress = 100; } else this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, applied.status === 'done' ? 'task.done' : 'task.updated', id, applied);
      return task;
    });
  }

  // The gates between a task and "done" (review, acceptance criteria, budget) are
  // set by a human or the lead. Whoever does the work may make them stricter, never
  // looser, and reaches review through submit_for_review (which records the verification).
  static assertGatesKept(task, applied, next) {
    const who = 'only a human or the lead';
    if (applied.review === false && task.review) throw new ConflictError(`${who} removes the review requirement`, task);
    if (applied.reviewsRequired !== undefined && applied.reviewsRequired < task.reviewsRequired) throw new ConflictError(`${who} lowers the number of approvals`, task);
    if (applied.criteria) {
      const kept = new Set(applied.criteria.map((c) => c.text));
      const gone = task.criteria.filter((c) => !kept.has(c.text));
      if (gone.length) throw new ConflictError(`${who} removes or rewords acceptance criteria (${gone.map((c) => `"${c.text}"`).join(', ')}); you can add criteria`, task);
    }
    if (applied.budget !== undefined) {
      const looser = ['costUsd', 'tokens'].some((k) => task.budget?.[k] !== undefined && (applied.budget?.[k] === undefined || applied.budget[k] > task.budget[k]));
      if (looser) throw new ConflictError(`${who} raises or removes a budget`, task);
    }
    if (applied.status === 'review' && task.status !== 'review') throw new ConflictError('use submit_for_review: it records how the work was verified and picks a reviewer', task);
    const over = Store.overBudget(next);
    // A task blocked for its budget stays blocked (not todo, doing or done) until a person or the lead decides.
    if (over && task.status === 'blocked' && next.status !== 'blocked') throw new ConflictError(`Budget exceeded: ${over}. ${who[0].toUpperCase()}${who.slice(1)} raises the budget or stops the task.`, task);
  }

  static claimInLock(store, data, task, actor) {
    if (task.status === 'done') throw new ConflictError('task is already done', task);
    if (Store.overBudget(task) && !Store.isAuthority(data, actor)) throw new ConflictError(`Budget exceeded: ${Store.overBudget(task)}. Only a human or the lead raises the budget or stops the task.`, task);
    if (task.assignee && task.assignee !== actor) throw new ConflictError(`task is already claimed by ${task.assignee}`, task);
    const kids = data.tasks.filter((t) => t.parent === task.id && t.status !== 'done');
    if (kids.length) throw new ConflictError(`this task is split into subtasks; claim one of them: ${kids.map((k) => `"${k.title}" (${k.id})`).join(', ')}`, task);
    const open = Store.depsOpen(data, task);
    if (open.length) throw new ConflictError(`waiting on ${open.map((d) => `"${d.title}" (${d.id}, ${d.status})`).join(', ')}`, task);
    Store.assertFilesFree(data, task.id, actor, task.files);
    Object.assign(task, { assignee: actor, status: ['todo', 'blocked'].includes(task.status) ? 'doing' : task.status, blockedReason: null, updatedAt: now(), lastActor: actor, version: task.version + 1 });
    store.lease(task);
    Store.seen(data, actor);
    Store.log(data, actor, 'task.claimed', task.id, task.title);
    return task;
  }

  claimTask(id, { actor }) {
    actor = requireText(actor, 'actor', 100);
    return this.withLock((data) => Store.claimInLock(this, data, Store.findTask(data, id), actor));
  }

  // Why a task cannot be picked up by `actor` right now, or null when it can.
  static blocker(data, task, actor, skills) {
    if (task.status !== 'todo' || task.assignee) return 'not open';
    if (data.tasks.some((t) => t.parent === task.id && t.status !== 'done')) return 'split into subtasks: work on those';
    const open = Store.depsOpen(data, task);
    if (open.length) return `waits on ${open.length} task(s)`;
    if (task.skills.some((s) => !skills.includes(s))) return `needs skills ${task.skills.join(', ')}`;
    try { Store.assertFilesFree(data, task.id, actor, task.files); } catch (err) { return err.message; }
    return null;
  }

  static unread(data, actor) {
    const since = data.agents[actor]?.inboxSeq || 0;
    return data.messages.filter((m) => m.seq > since && Store.forMe(data, m, actor)).length;
  }

  // Pull model: hands the agent the most important task it can start now.
  nextTask({ actor, claim = false, skills }) {
    actor = requireText(actor, 'actor', 100);
    const pick = (data) => {
      const own = skills !== undefined ? normWords(skills, LIMITS.skills) : data.agents[actor]?.skills || [];
      const mine = data.tasks.find((t) => t.assignee === actor && t.status === 'doing');
      const open = data.tasks.filter((t) => t.status === 'todo' && !t.assignee)
        .sort((a, b) => a.priority - b.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt));
      const reasons = [];
      for (const t of open) {
        const why = Store.blocker(data, t, actor, own);
        if (!why) return { task: t, alreadyDoing: mine ? mine.id : null, skipped: reasons.slice(0, 20), unread: Store.unread(data, actor) };
        reasons.push(`${t.id}: ${why}`);
      }
      const reviewable = data.tasks.filter((t) => t.status === 'review' && t.assignee !== actor).map((t) => ({ id: t.id, title: t.title, by: t.assignee }));
      return { task: null, alreadyDoing: mine ? mine.id : null, skipped: reasons.slice(0, 20), reviewable, unread: Store.unread(data, actor), goalComplete: data.tasks.length > 0 && data.tasks.every((t) => t.status === 'done'),
        hint: open.length ? 'No open task fits right now (see skipped).' : 'The board has no open tasks. Review work in "reviewable" or create the next task.' };
    };
    if (!claim) return pick(this.fresh());
    return this.withLock((data) => {
      const res = pick(data);
      if (res.task) res.task = Store.claimInLock(this, data, res.task, actor);
      return res;
    });
  }

  handoff(id, { actor, to, summary, nextSteps }) {
    actor = requireText(actor, 'actor', 100);
    summary = requireText(summary, 'summary');
    let target = to ? requireText(to, 'to', 100) : null;
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.assignee && task.assignee !== actor && !Store.isAuthority(data, actor)) throw new ConflictError(`only ${task.assignee} can hand off this task`, task);
      if (target?.startsWith('skill:')) {
        // Hand to whoever has the skill: the least busy agent online, else back on the board with that skill.
        const skill = target.slice(6).toLowerCase();
        const t0 = this.now();
        const load = (n) => data.tasks.filter((t) => t.assignee === n && ACTIVE.includes(t.status)).length;
        const pick = Object.values(data.agents).filter((a) => a.name !== actor && (a.skills || []).includes(skill) && t0 - Date.parse(a.lastSeen || 0) < ONLINE_MS)
          .sort((a, b) => load(a.name) - load(b.name))[0];
        if (!task.skills.includes(skill)) task.skills.push(skill);
        target = pick ? pick.name : null;
      }
      // A task blocked for its budget can go back to the board, still blocked, but not on to another agent.
      const overBudget = task.status === 'blocked' && Store.overBudget(task) && !Store.isAuthority(data, actor);
      if (overBudget && target) throw new ConflictError(`Budget exceeded: ${Store.overBudget(task)}. Only a human or the lead raises the budget or stops the task; hand it back to the board without "to" to let go of it.`, task);
      if (target) Store.assertFilesFree(data, id, target, task.files);
      // Ping-pong: handing a task straight back to the agent who just handed it to you.
      const last = task.handoffs[task.handoffs.length - 1];
      if (target && last && last.to === actor && last.from === target) {
        task.counters.bounces += 1;
        if (task.counters.bounces >= ESCALATE_AT) Store.escalate(data, task, `handed back and forth ${task.counters.bounces} times between ${actor} and ${target}`);
      }
      if (target && target !== actor) Store.message(data, { from: actor, to: target, body: `Handed "${task.title}" to you: ${summary}${nextSteps ? ` — next: ${nextSteps}` : ''}`, task: id, kind: 'handoff' });
      const entry = { at: now(), from: actor, to: target, summary, nextSteps: optionalText(nextSteps, 'nextSteps') || '' };
      task.handoffs.push(entry);
      Object.assign(task, { assignee: target, status: overBudget ? 'blocked' : target ? 'doing' : 'todo', updatedAt: now(), lastActor: actor, version: task.version + 1 });
      this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, 'task.handoff', id, { to: target, summary });
      return task;
    });
  }

  // Breaks a task into subtasks. The parent is done only when every subtask is.
  splitTask(id, { actor, parts, sequential = false }) {
    actor = requireText(actor, 'actor', 100);
    if (!Array.isArray(parts) || !parts.length || parts.length > 20) throw new ValidationError('parts must be a list of 1 to 20 subtasks');
    return this.withLock((data) => {
      const parent = Store.findTask(data, id);
      if (parent.assignee && parent.assignee !== actor && !Store.isAuthority(data, actor)) throw new ConflictError(`${parent.assignee} holds this task`, parent);
      const made = [];
      for (const part of parts) {
        const p = typeof part === 'string' ? { title: part } : part || {};
        // A subtask keeps the review its parent needs unless a human or the lead says otherwise.
        if (p.review !== undefined && !p.review && parent.review && !Store.isAuthority(data, actor)) throw new ConflictError('a subtask of a task that needs review needs review too; only a human or the lead turns review off', parent);
        const child = upgradeTask({
          id: newId('task'), title: requireText(p.title, 'subtask title', 200), description: optionalText(p.description, 'description') || '',
          status: 'todo', priority: p.priority === undefined ? parent.priority : priorityOf(p.priority), assignee: null,
          files: p.files === undefined ? [] : normFiles(p.files, Store.roots(data)), skills: p.skills === undefined ? parent.skills.slice() : normWords(p.skills, LIMITS.skills),
          criteria: p.criteria === undefined ? [] : criteriaFrom(p.criteria), review: p.review === undefined ? parent.review : Boolean(p.review),
          dependsOn: sequential && made.length ? [made[made.length - 1].id] : [], parent: parent.id,
          createdBy: actor, createdAt: now(), updatedAt: now(), version: 1,
        });
        data.tasks.push(child);
        made.push(child);
        Store.log(data, actor, 'task.created', child.id, child.title);
      }
      // A parent being split is coordination, not work in progress: free its files and lease.
      if (parent.status === 'doing') Object.assign(parent, { status: 'todo', assignee: null, leaseUntil: null });
      parent.comments.push({ id: newId('cmt'), at: now(), actor, body: `Split into ${made.length} subtask(s): ${made.map((c) => c.title).join('; ')}`, kind: 'split' });
      Object.assign(parent, { updatedAt: now(), lastActor: actor, version: parent.version + 1 });
      Store.seen(data, actor);
      Store.log(data, actor, 'task.split', id, made.length);
      return { parent: parent.id, subtasks: made };
    });
  }

  // ---- questions ------------------------------------------------------------

  // Ask instead of guessing. When the agent holding the task asks, the task waits
  // (blocked, lease paused) until the answer comes.
  askQuestion(id, { actor, to = 'anyone', question }) {
    actor = requireText(actor, 'actor', 100);
    question = requireText(question, 'question', 3000);
    to = requireText(to, 'to', 100);
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      const q = { id: newId('q'), at: now(), from: actor, to, text: question, answer: null };
      task.questions.push(q);
      if (task.assignee === actor && task.status === 'doing') Object.assign(task, { status: 'blocked', blockedReason: `Waiting for an answer from ${to}: ${question.slice(0, 200)}`, leaseUntil: null });
      Object.assign(task, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      Store.message(data, { from: actor, to: to === 'anyone' ? 'everyone' : to, body: `Question on "${task.title}": ${question}`, task: id, kind: 'question' });
      Store.seen(data, actor);
      Store.log(data, actor, 'task.question', id, { to, question: question.slice(0, 200) });
      return q;
    });
  }

  answerQuestion(id, { actor, question, answer }) {
    actor = requireText(actor, 'actor', 100);
    answer = requireText(answer, 'answer', 5000);
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      const open = task.questions.filter((q) => !q.answer);
      const q = question ? task.questions.find((x) => x.id === question) : open[open.length - 1];
      if (!q) throw new NotFoundError(question ? `question ${question} not found` : 'this task has no open question');
      if (q.answer) throw new ConflictError(`already answered by ${q.answeredBy}`);
      if (q.from === actor) throw new ConflictError('answer someone else\'s question; to withdraw yours, answer it from another agent or ask a human');
      Object.assign(q, { answer, answeredBy: actor, answeredAt: now() });
      if (task.status === 'blocked' && task.blockedReason?.startsWith('Waiting for an answer') && !task.questions.some((x) => !x.answer)) {
        Object.assign(task, { status: task.assignee ? 'doing' : 'todo', blockedReason: null });
        this.lease(task);
      }
      Object.assign(task, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      Store.message(data, { from: actor, to: q.from, body: `Answer on "${task.title}": ${answer}`, task: id, kind: 'answer' });
      Store.seen(data, actor);
      Store.log(data, actor, 'task.answered', id, answer.slice(0, 200));
      return { question: q, status: task.status };
    });
  }

  // ---- review ---------------------------------------------------------------

  // `verification` is how the work was checked (commands, tests, results): reviewers
  // check that, and "done" never rests on an unverified claim.
  submitForReview(id, { actor, summary, verification, reviewer, sha, protectedTouched }) {
    actor = requireText(actor, 'actor', 100);
    summary = requireText(summary, 'summary');
    verification = requireText(verification ?? '', 'verification (how you checked the work: commands, tests and their results)', 5000);
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.assignee !== actor) throw new ConflictError(task.assignee ? `only ${task.assignee} can submit this task` : 'claim the task first', task);
      if (task.status === 'blocked' && Store.overBudget(task) && !Store.isAuthority(data, actor)) throw new ConflictError(`Budget exceeded: ${Store.overBudget(task)}. Only a human or the lead raises the budget or stops the task.`, task);
      let who = reviewer ? requireText(reviewer, 'reviewer', 100) : task.reviewer;
      if (!who || who === 'auto' || who.startsWith('skill:')) {
        const skill = who?.startsWith('skill:') ? who.slice(6) : 'review';
        const t0 = this.now();
        const load = (n) => data.tasks.filter((t) => t.reviewer === n && t.status === 'review').length;
        const pool = Object.values(data.agents).filter((a) => a.name !== actor && a.kind !== 'human' && t0 - Date.parse(a.lastSeen || 0) < IDLE_MS);
        who = (pool.filter((a) => (a.skills || []).includes(skill)).sort((a, b) => load(a.name) - load(b.name))[0]
          || (who ? pool.sort((a, b) => load(a.name) - load(b.name))[0] : null))?.name || null;
      }
      if (who === actor) throw new ConflictError('you cannot review your own work; pick another reviewer', task);
      task.comments.push({ id: newId('cmt'), at: now(), actor, body: `Ready for review: ${summary}\nVerified: ${verification}`, kind: 'review-request' });
      Object.assign(task, { status: 'review', reviewer: who, verification, approvals: [], submittedSha: sha || null, protectedTouched: Array.isArray(protectedTouched) ? protectedTouched.slice(0, 100) : [], leaseUntil: null, updatedAt: now(), lastActor: actor, version: task.version + 1 });
      Store.message(data, { from: actor, to: who || 'skill:review', body: `Please review "${task.title}": ${summary}`, task: id, kind: 'review-request' });
      Store.seen(data, actor);
      Store.log(data, actor, 'task.review_requested', id, summary);
      return task;
    });
  }

  reviewTask(id, { actor, approve, comment }) {
    actor = requireText(actor, 'actor', 100);
    if (typeof approve !== 'boolean') throw new ValidationError('approve must be true or false');
    if (!approve) comment = requireText(comment, 'comment (say what has to change)');
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.status !== 'review') throw new ConflictError(`task is ${task.status}, not in review`, task);
      if (task.assignee === actor) throw new ConflictError('you cannot review your own work; ask another agent or a human', task);
      if (task.approvals.includes(actor)) throw new ConflictError('you already approved this; another reviewer is needed', task);
      if (approve) {
        const open = task.criteria.filter((c) => !c.done);
        if (open.length) throw new ConflictError(`${open.length} acceptance criteria still open: ${open.map((c) => c.text).join('; ')}`, task);
        Store.assertVerified(data, task);
        if (task.protectedTouched?.length && !Store.isHuman(data, actor)) {
          throw new ConflictError(`this work changes protected paths (${task.protectedTouched.slice(0, 5).join(', ')}): a human must approve it`, task);
        }
      }
      if (comment) task.comments.push({ id: newId('cmt'), at: now(), actor, body: comment, kind: approve ? 'approval' : 'changes-requested' });
      let finished = false;
      if (approve) {
        task.approvals.push(actor);
        finished = task.approvals.length >= task.reviewsRequired || Store.isAuthority(data, actor);
        if (finished) Object.assign(task, { status: 'done', reviewedBy: task.approvals.join(', '), progress: 100 });
        else task.reviewer = null; // the next approval may come from anyone else
      } else {
        task.approvals = [];
        task.counters.rejections += 1;
        // The submitted commit was not accepted: it no longer vouches for the work.
        Object.assign(task, { status: 'doing', submittedSha: null });
        if (task.counters.rejections >= ESCALATE_AT) Store.escalate(data, task, `sent back in review ${task.counters.rejections} times: author and reviewer disagree on what done means`);
      }
      if (task.assignee) Store.message(data, { from: actor, to: task.assignee, body: approve ? (finished ? `Approved "${task.title}".` : `Approved "${task.title}" (${task.approvals.length}/${task.reviewsRequired}).`) : `Changes requested on "${task.title}": ${comment}`, task: id, kind: approve ? 'approval' : 'changes-requested' });
      Object.assign(task, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, approve ? (finished ? 'task.approved' : 'task.approval') : 'task.changes_requested', id, comment || '');
      // Every task that reaches done says so with `task.done`, also when the last approval closed it,
      // so a webhook or a reader of the log that waits for task.done sees it.
      if (finished) Store.log(data, actor, 'task.done', id, { status: 'done', via: 'review' });
      return task;
    });
  }

  setCriterion(id, { actor, criterion, done }) {
    actor = requireText(actor, 'actor', 100);
    if (typeof done !== 'boolean') throw new ValidationError('done must be true or false');
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.assignee !== actor && !Store.isAuthority(data, actor)) {
        throw new ConflictError(task.assignee ? `${task.assignee} holds this task` : 'claim the task first', task);
      }
      const c = task.criteria.find((x, i) => x.id === criterion || String(i + 1) === String(criterion) || x.text === criterion);
      if (!c) throw new NotFoundError(`criterion ${criterion} not found (use its id, its number from 1, or its exact text)`);
      Object.assign(c, done ? { done: true, by: actor, at: now() } : { done: false, by: undefined, at: undefined });
      Object.assign(task, { updatedAt: now(), lastActor: actor, version: task.version + 1 });
      if (task.assignee === actor) this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, done ? 'criterion.checked' : 'criterion.unchecked', id, c.text);
      return task;
    });
  }

  // ---- progress, usage, metrics, budget --------------------------------------

  reportProgress(id, { actor, progress, message, usage, metrics }) {
    actor = requireText(actor, 'actor', 100);
    if (progress !== undefined && progress !== null && (typeof progress !== 'number' || progress < 0 || progress > 100)) throw new ValidationError('progress must be 0..100');
    const add = usage === undefined ? {} : usage;
    if (typeof add !== 'object' || add === null) throw new ValidationError('usage must be an object like {"tokens": 1200, "costUsd": 0.02}');
    const tokens = nonNegative(add.tokens, 'usage.tokens');
    const cost = nonNegative(add.costUsd, 'usage.costUsd');
    if (metrics !== undefined && (typeof metrics !== 'object' || metrics === null)) throw new ValidationError('metrics must be an object like {"loss": 0.41, "accuracy": 0.87}');
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      if (task.assignee !== actor) throw new ConflictError(task.assignee ? `${task.assignee} holds this task` : 'claim the task first', task);
      if (progress !== undefined && progress !== null) task.progress = Math.round(progress * 10) / 10;
      if (message !== undefined) task.progressNote = optionalText(message, 'message', 500);
      task.usage.tokens += tokens;
      task.usage.costUsd = Math.round((task.usage.costUsd + cost) * 1e6) / 1e6;
      const at = now();
      for (const [key, value] of Object.entries(metrics || {})) {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new ValidationError(`metric ${key} must be a number`);
        if (!/^[\w.\-/]{1,40}$/.test(key) || isReservedKey(key)) throw new ValidationError(`metric name ${key} is not allowed (letters, digits, . _ - /; not a reserved word)`);
        if (!task.metrics[key] && Object.keys(task.metrics).length >= LIMITS.metricKeys) throw new ValidationError(`at most ${LIMITS.metricKeys} metrics per task`);
        const series = task.metrics[key] ||= [];
        series.push({ at, v: value });
        if (series.length > LIMITS.metricPoints) series.splice(0, series.length - LIMITS.metricPoints);
      }
      const over = Store.overBudget(task);
      Object.assign(task, { updatedAt: at, lastActor: actor, version: task.version + 1 });
      if (over && task.status !== 'blocked') {
        Object.assign(task, { status: 'blocked', blockedReason: `Budget exceeded: ${over}. A human must raise the budget or stop the task.` });
        Store.log(data, 'agenthaven', 'task.budget_exceeded', id, over);
      }
      this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, 'task.progress', id, { progress: task.progress, message: task.progressNote });
      return { id, status: task.status, progress: task.progress, usage: task.usage, budget: task.budget, blockedReason: task.blockedReason, version: task.version, leaseUntil: task.leaseUntil };
    });
  }

  static overBudget(task) {
    const b = task.budget;
    if (!b) return null;
    if (b.costUsd !== undefined && task.usage.costUsd > b.costUsd) return `$${task.usage.costUsd.toFixed(2)} of $${b.costUsd.toFixed(2)}`;
    if (b.tokens !== undefined && task.usage.tokens > b.tokens) return `${task.usage.tokens} of ${b.tokens} tokens`;
    return null;
  }

  // ---- comments and notes ----------------------------------------------------

  comment(id, { actor, body }) {
    actor = requireText(actor, 'actor', 100);
    body = requireText(body, 'body', 5000);
    return this.withLock((data) => {
      const task = Store.findTask(data, id);
      const c = { id: newId('cmt'), at: now(), actor, body };
      task.comments.push(c);
      Store.mentions(data, actor, body, id);
      if (task.assignee && task.assignee !== actor && !body.includes(`@${task.assignee}`)) Store.message(data, { from: actor, to: task.assignee, body: `Comment on "${task.title}": ${body}`, task: id, kind: 'comment' });
      if (task.comments.length > LIMITS.comments) task.comments.splice(0, task.comments.length - LIMITS.comments);
      Object.assign(task, { updatedAt: now(), version: task.version + 1 });
      if (task.assignee === actor) this.lease(task);
      Store.seen(data, actor);
      Store.log(data, actor, 'task.commented', id, body.slice(0, 200));
      return c;
    });
  }

  // Quarantined notes (flagged by Guard) stay hidden from agents until a human releases them.
  listNotes({ query, includeQuarantined = false } = {}) {
    const q = query && query.toLowerCase();
    return this.read().notes.filter((n) => (includeQuarantined || !n.quarantined) && (!q || `${n.title}\n${n.body}\n${n.tags.join(' ')}`.toLowerCase().includes(q)));
  }

  addNote({ title, body, tags, actor, quarantine }) {
    actor = requireText(actor, 'actor', 100);
    const note = {
      id: newId('note'),
      title: requireText(title, 'title', 200),
      body: requireText(body, 'body', 50000),
      tags: Array.isArray(tags) ? tags.map(String).slice(0, 20) : [],
      author: actor,
      createdAt: now(),
      ...(quarantine ? { quarantined: quarantine } : {}),
    };
    return this.withLock((data) => {
      data.notes.push(note);
      Store.seen(data, actor);
      Store.log(data, actor, 'note.added', note.id, note.title);
      return note;
    });
  }

  deleteTask(id, { version, actor }) {
    actor = requireText(actor, 'actor', 100);
    if (!Number.isInteger(version)) throw new ValidationError('version is required (read the task first)');
    return this.withLock((data) => {
      const i = data.tasks.findIndex((t) => t.id === id);
      if (i < 0) throw new NotFoundError(`task ${id} not found`);
      if (data.tasks[i].version !== version) throw new ConflictError('task was changed; re-read and retry', data.tasks[i]);
      // A task is deleted by whoever holds it, by its creator while nobody holds it, or by a human or the lead.
      const held = data.tasks[i];
      if (!Store.isAuthority(data, actor)) {
        if (held.assignee && held.assignee !== actor) throw new ConflictError(`${held.assignee} holds this task${ACTIVE.includes(held.status) ? ' and is working on it' : ''}; only they, a human or the lead can delete it`, held);
        if (!held.assignee && held.createdBy !== actor) throw new ConflictError(`only ${held.createdBy}, who created this task, a human or the lead can delete it`, held);
      }
      const [task] = data.tasks.splice(i, 1);
      for (const t of data.tasks) if (t.dependsOn.includes(id)) t.dependsOn = t.dependsOn.filter((d) => d !== id);
      Store.log(data, actor, 'task.deleted', id, task.title);
      return { deleted: id };
    });
  }

  // ---- overview -----------------------------------------------------------

  // Which files are currently being worked on, and by whom.
  fileClaims() {
    return this.fresh().tasks
      .filter((t) => ACTIVE.includes(t.status) && t.assignee && t.files.length)
      .flatMap((t) => t.files.map((file) => ({ file, agent: t.assignee, task: t.id, title: t.title, status: t.status })));
  }

  stats() {
    const data = this.fresh();
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let tokens = 0; let costUsd = 0;
    for (const t of data.tasks) { counts[t.status] += 1; tokens += t.usage.tokens; costUsd += t.usage.costUsd; }
    const t0 = this.now();
    const online = Object.values(data.agents).filter((a) => t0 - Date.parse(a.lastSeen || 0) < ONLINE_MS).length;
    const complete = data.tasks.length > 0 && counts.done === data.tasks.length;
    return { counts, total: data.tasks.length, usage: { tokens, costUsd: Math.round(costUsd * 100) / 100 }, agents: Object.keys(data.agents).length, online, seq: data.seq,
      goal: data.settings.goal || null, complete, escalated: data.tasks.filter((t) => t.escalated && t.status !== 'done').length,
      openQuestions: data.tasks.reduce((n, t) => n + t.questions.filter((q) => !q.answer).length, 0),
      lead: data.settings.lead || null, agentsOnly: Store.agentsOnly(data),
      next: complete ? 'Every task is done. If the goal is reached, stop; otherwise create the tasks that are still missing.' : null };
  }

  static listWorkspaces(dataDir = defaultDataDir()) {
    try {
      const names = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((n) => WORKSPACE_RE.test(n));
      return [...new Set(['default', ...names])].sort();
    } catch { return ['default']; }
  }

  activity({ limit = 50 } = {}) {
    return this.read().log.slice(-Math.min(Math.max(1, limit), 500)).reverse();
  }

  // Cursor-based feed: everything after `since`, oldest first.
  events({ since = 0, limit = 100 } = {}) {
    const data = this.fresh();
    const n = Math.min(Math.max(1, Number(limit) || 100), 500);
    const items = data.log.filter((e) => e.seq > Number(since || 0)).slice(0, n);
    return { events: items, cursor: items.length ? items[items.length - 1].seq : Math.max(Number(since) || 0, 0), latest: data.seq };
  }

  getSettings() { return this.read().settings; }

  setSettings(changes, actor = 'you') {
    return this.withLock((data) => {
      if (Object.hasOwn(changes || {}, 'inboxHuman') && !Store.isHuman(data, actor)) throw new ConflictError('only a human decides whether "you:" lines in WORKBOARD.md act as the human');
      // The callers check who may change what; the settings only a person sets are checked here as well,
      // so no new door (a tool, a route, an Inbox command) can hand them to an agent or the lead by mistake.
      const personal = HUMAN_SETTINGS.filter((k) => Object.hasOwn(changes || {}, k));
      if (personal.length && !Store.isHuman(data, actor)) throw new ConflictError(`only a human changes ${personal.join(', ')}`);
      Object.assign(data.settings, changes);
      // Internal bookkeeping (sync cursors) is not activity worth a log line.
      if (actor !== 'agenthaven') Store.log(data, actor, 'settings.updated', this.workspace, Object.keys(changes).join(', '));
      return data.settings;
    });
  }
}

require('./guard').install(Store);

module.exports = { ESCALATE_AT, Store, ConflictError, ValidationError, NotFoundError, STATUSES, ACTIVE, AGENT_KINDS, defaultDataDir, overlaps, normFile };
Object.assign(module.exports, { relFile, relInside, foldCase, isReservedKey, assertPlainPath, LEASE_MS, HUMAN_SETTINGS });

// Reservations, stale-work recovery, the archive, links and the Definition of Done (after the exports: they require this file).
require('./extensions').install(Store);
