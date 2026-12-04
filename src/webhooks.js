'use strict';
// Webhooks: a person lists URLs in `settings.webhooks`; the server process
// POSTs matching activity-log events to them as JSON.
//
// - Signed: `X-AgentHaven-Signature: t=<unix seconds>,v1=<hex>` where v1 is
//   HMAC-SHA256(secret, "<t>.<body>"). `verify` checks one.
// - Local by default: only localhost / 127.0.0.0/8 / ::1. Another host needs
//   `allowRemote: true` on that webhook, and https.
// - Guard-filtered: every string in the payload passes Guard again, so a
//   secret never leaves in a webhook.
// - Never in the way of a write: delivery reads the log after the fact, from
//   the server process, with a timeout, a few retries and a bounded queue.
//   When the queue is full the oldest delivery is dropped and counted.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { Store, ConflictError, ValidationError, NotFoundError } = require('./store');
const { inspect } = require('./guard');
const pkg = require('../package.json');

const LIMITS = { hooks: 10, events: 30, queue: 200, backlog: 500, attempts: 4, timeoutMs: 5000, parallel: 4 };
const RETRY_MS = [1000, 5000, 30000];
const EVENT_RE = /^(\*|[a-z_]{1,40}(\.[a-z_]{1,40}|\.\*)?)$/;
const ID_RE = /^[\w-]{1,40}$/;

function isLoopback(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '[::1]' || h === '::1') return true;
  const m = h.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(m) && m.slice(1).every((n) => Number(n) <= 255);
}

// Why a URL may not be called, or null.
function urlProblem(raw, allowRemote) {
  let u;
  try { u = new URL(raw); } catch { return 'url is not a valid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'url must start with http:// or https://';
  if (u.username || u.password) return 'url must not carry a user name or password; the signature is the proof';
  if (isLoopback(u.hostname)) return null;
  if (!allowRemote) return `${u.hostname} is not this computer; set allowRemote: true on this webhook to send board events there`;
  if (u.protocol !== 'https:') return 'a webhook to another host must use https';
  return null;
}

function clean(hook, i) {
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) throw new ValidationError('each webhook must be an object like {"url": "http://127.0.0.1:9000/hook", "events": ["task.done"]}');
  if (typeof hook.url !== 'string' || hook.url.length > 2000) throw new ValidationError('webhook url is required');
  const allowRemote = hook.allowRemote === true;
  const problem = urlProblem(hook.url, allowRemote);
  if (problem) throw new ValidationError(problem);
  // The URL is kept in the workspace file and shown in lists; Guard would cut a key out of it and the
  // deliveries would go nowhere, so a URL with a key in it is refused instead.
  const found = inspect(hook.url).secrets;
  if (found.length) throw new ValidationError(`the webhook url holds what looks like a secret (${found.join(', ')}); leave it out: every delivery is signed with the webhook's secret (X-AgentHaven-Signature)`);
  const events = hook.events === undefined ? ['*'] : hook.events;
  if (!Array.isArray(events) || !events.length || events.length > LIMITS.events || events.some((e) => typeof e !== 'string' || !EVENT_RE.test(e))) {
    throw new ValidationError('webhook events must be a list like ["task.done", "task.*", "message.sent"] or ["*"]');
  }
  const id = hook.id === undefined ? `wh_${crypto.randomBytes(4).toString('hex')}` : hook.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new ValidationError(`webhook ${i + 1}: id may use letters, digits, _ and -`);
  if (hook.secret !== undefined && (typeof hook.secret !== 'string' || hook.secret.length < 16 || hook.secret.length > 200)) throw new ValidationError('webhook secret must be 16 to 200 characters (leave it out and one is made for you)');
  return { id, url: hook.url, events: [...new Set(events)], allowRemote, enabled: hook.enabled !== false, secret: hook.secret };
}

// Human only: replaces the list. A webhook without a secret keeps the one it
// had (same id), or gets a new one, which is returned this once.
function set(store, hooks, actor = 'you') {
  if (!Array.isArray(hooks)) throw new ValidationError('webhooks must be a list');
  if (hooks.length > LIMITS.hooks) throw new ValidationError(`at most ${LIMITS.hooks} webhooks`);
  const data = store.read();
  if (!Store.isHuman(data, actor)) throw new ConflictError('only a human sets webhooks: they send board activity outside AgentHaven');
  const old = Array.isArray(data.settings.webhooks) ? data.settings.webhooks : [];
  const made = [];
  const next = hooks.map(clean).map((h) => {
    if (h.secret) return h;
    const kept = old.find((o) => o.id === h.id)?.secret;
    if (kept) return { ...h, secret: kept };
    const secret = crypto.randomBytes(32).toString('hex');
    made.push({ id: h.id, secret });
    return { ...h, secret };
  });
  if (new Set(next.map((h) => h.id)).size !== next.length) throw new ValidationError('two webhooks have the same id');
  store.setSettings({ webhooks: next }, actor);
  return { webhooks: list(store), newSecrets: made };
}

// The list without its secrets.
function list(store) {
  const hooks = store.getSettings().webhooks;
  return (Array.isArray(hooks) ? hooks : []).map(({ secret, ...h }) => ({ ...h, hasSecret: Boolean(secret) }));
}

const wants = (hook, action) => hook.events.some((e) => e === '*' || e === action || (e.endsWith('.*') && action.startsWith(e.slice(0, -1))));

// Every string passes Guard once more; depth, list length and text size are bounded.
function scrub(value, depth = 0) {
  if (typeof value === 'string') return inspect(value.length > 2000 ? `${value.slice(0, 2000)}…` : value).text;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value).slice(0, 50)) out[k] = scrub(value[k], depth + 1);
  return out;
}

function payloadOf(store, data, e) {
  const t = typeof e.ref === 'string' && data.tasks.find((x) => x.id === e.ref);
  return scrub({ id: e.id, seq: e.seq, at: e.at, event: e.action, actor: e.actor, ref: e.ref ?? null, detail: e.detail ?? null, workspace: store.workspace,
    task: t ? { id: t.id, title: t.title, status: t.status, assignee: t.assignee, priority: t.priority } : undefined });
}

function sign(secret, body, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

// For receivers: is this header a signature of this body, made no longer than `toleranceSec` ago?
function verify(secret, header, body, { toleranceSec = 300, now = Date.now() } = {}) {
  const m = typeof header === 'string' && header.match(/^t=(\d{1,12}),v1=([0-9a-f]{64})$/);
  if (!m) return false;
  if (Math.abs(now / 1000 - Number(m[1])) > toleranceSec) return false;
  const want = Buffer.from(crypto.createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex'));
  return crypto.timingSafeEqual(want, Buffer.from(m[2]));
}

// One POST. Resolves to { ok, status } or { ok: false, error }; never rejects, never follows a redirect.
function post(hook, body, { timeoutMs = LIMITS.timeoutMs } = {}) {
  return new Promise((done) => {
    let timer = null;
    const resolve = (value) => { clearTimeout(timer); done(value); };
    const problem = urlProblem(hook.url, hook.allowRemote === true); // checked again at send time: settings can be edited by hand
    if (problem) return resolve({ ok: false, error: problem, final: true });
    const u = new URL(hook.url);
    const event = JSON.parse(body);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout: timeoutMs, headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': `AgentHaven/${pkg.version}`,
      'X-AgentHaven-Event': String(event.event).replace(/[^\w.*-]/g, ''), 'X-AgentHaven-Delivery': String(event.id).replace(/[^\w.-]/g, ''), 'X-AgentHaven-Signature': sign(hook.secret, body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300 ? { ok: true, status: res.statusCode } : { ok: false, status: res.statusCode, error: `HTTP ${res.statusCode}` }));
      res.on('error', (err) => resolve({ ok: false, error: err.message }));
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    // `timeout` above only fires while the socket is silent: a receiver that keeps sending a
    // byte now and then would hold the delivery forever. This is the limit for the whole answer.
    timer = setTimeout(() => {
      resolve({ ok: false, error: `no answer within ${timeoutMs} ms` });
      req.destroy();
    }, timeoutMs);
    req.end(body);
    return undefined;
  });
}

const pingBody = (store, id) => JSON.stringify({ id: `ping_${crypto.randomBytes(4).toString('hex')}`, seq: 0, at: new Date().toISOString(), event: 'webhook.test', actor: 'agenthaven', ref: id, detail: 'A test delivery from AgentHaven.', workspace: store.workspace });

function hookById(store, id) {
  const hook = (store.getSettings().webhooks || []).find((h) => h.id === id);
  if (!hook) throw new NotFoundError(`webhook ${id} not found`);
  return hook;
}

// One test delivery, right now (used by the CLI).
function test(store, id, opts) {
  return post(hookById(store, id), pingBody(store, id), opts);
}

// The delivery loop of one workspace. `send` can be replaced in tests.
function start(store, { onError = () => {}, intervalMs = 1000, send = post, timer = true, retryMs = RETRY_MS } = {}) {
  const cursorFile = path.join(store.dataDir, `${store.workspace}.webhooks.json`);
  let cursor = null;
  let lastMtime = null;
  let looks = 0;
  let active = 0;
  const queue = [];
  const stats = {};
  const stat = (id) => stats[id] ||= { delivered: 0, failed: 0, dropped: 0, lastStatus: null, lastError: null, lastAt: null };
  const hooksNow = () => { const h = store.getSettings().webhooks; return Array.isArray(h) ? h.filter((x) => x && x.enabled !== false && x.secret) : []; };
  const enqueue = (hookId, body) => {
    queue.push({ hookId, body, attempts: 0, nextAt: 0 });
    while (queue.length > LIMITS.queue) stat(queue.shift().hookId).dropped += 1;
  };

  function collect() {
    // Each write replaces the file, so the inode and size change even when two
    // writes share a millisecond. Every tenth look reads the file regardless.
    let m;
    try { const st = fs.statSync(store.file); m = `${st.mtimeMs}:${st.ino}:${st.size}`; } catch { return; } // no workspace file yet
    looks += 1;
    if (m === lastMtime && looks % 10) return;
    lastMtime = m;
    const data = store.read();
    const hooks = Array.isArray(data.settings.webhooks) ? data.settings.webhooks.filter((x) => x && x.enabled !== false && x.secret) : [];
    if (cursor === null) {
      try { cursor = Number(JSON.parse(fs.readFileSync(cursorFile, 'utf8')).seq); } catch { cursor = NaN; }
      if (!Number.isFinite(cursor) || cursor > data.seq) cursor = data.seq; // first run: start from now, do not replay history
    }
    if (data.seq <= cursor) return;
    if (hooks.length) {
      const from = Math.max(cursor, data.seq - LIMITS.backlog);
      for (const e of data.log) {
        if (e.seq <= from || String(e.action).startsWith('webhook.')) continue;
        const body = hooks.some((h) => wants(h, e.action)) ? JSON.stringify(payloadOf(store, data, e)) : null;
        if (body) for (const h of hooks) if (wants(h, e.action)) enqueue(h.id, body);
      }
    }
    cursor = data.seq;
    if (hooks.length) fs.writeFileSync(cursorFile, JSON.stringify({ seq: cursor }));
  }

  function pump() {
    const t0 = Date.now();
    const live = new Map(hooksNow().map((h) => [h.id, h]));
    for (let i = 0; i < queue.length && active < LIMITS.parallel;) {
      const job = queue[i];
      if (job.nextAt > t0 || job.busy) { i += 1; continue; }
      const hook = live.get(job.hookId);
      if (!hook) { queue.splice(i, 1); continue; } // removed or switched off meanwhile
      job.busy = true;
      active += 1;
      i += 1;
      Promise.resolve(send(hook, job.body)).catch((err) => ({ ok: false, error: err.message })).then((res) => {
        active -= 1;
        job.busy = false;
        const s = stat(job.hookId);
        s.lastAt = new Date().toISOString();
        s.lastStatus = res.status ?? null;
        const at = queue.indexOf(job);
        if (res.ok) { s.delivered += 1; s.lastError = null; if (at >= 0) queue.splice(at, 1); return; }
        s.lastError = String(res.error || 'failed').slice(0, 300);
        job.attempts += 1;
        if (res.final || job.attempts >= LIMITS.attempts) { s.failed += 1; if (at >= 0) queue.splice(at, 1); } else job.nextAt = Date.now() + retryMs[job.attempts - 1];
      });
    }
  }

  const tick = () => { try { collect(); pump(); } catch (err) { onError(err); } };
  const handle = timer ? setInterval(tick, intervalMs) : null;
  handle?.unref?.();
  return {
    tick, stop: () => { if (handle) clearInterval(handle); queue.length = 0; },
    ping: (id) => { hookById(store, id); enqueue(id, pingBody(store, id)); pump(); return { queued: true, id }; },
    status: () => ({ cursor, queued: queue.length, hooks: Object.fromEntries(hooksNow().map((h) => [h.id, { ...stat(h.id) }])) }),
    idle: () => !queue.length && !active,
  };
}

module.exports = { set, list, start, test, post, sign, verify, scrub, isLoopback, urlProblem, LIMITS };
