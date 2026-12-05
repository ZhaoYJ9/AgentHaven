'use strict';
// Local HTTP API + dashboard. Bound to 127.0.0.1 only; Host/Origin checks
// block DNS-rebinding and cross-site requests from web pages.
//
// Scripts, training jobs and agents without MCP act as themselves by sending
// an `X-AgentHaven-Agent: <name>` header; without it requests come from the
// human at the dashboard ("you").
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Store, defaultDataDir, isReservedKey } = require('./store');
const workboard = require('./workboard');
const dreams = require('./dream');
const checks = require('./checks');
const gitx = require('./git');
const connect = require('./connect');
const board = require('./board');
const { reservations, stale, archive, links, policy, webhooks, idempotency, landing } = require('./board-extras');

const UI_DIR = path.join(__dirname, '..', 'ui');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const AGENT_RE = /^[\w.@-]{1,100}$/;
const STATUS = { CONFLICT: 409, INVALID: 400, NOT_FOUND: 404, BROKEN_CONFIG: 400 };

function createServer({ store, dataDir, human = 'you', onError = () => {}, dream = true, connections = {}, webhooks: deliver = true } = {}) {
  // One Store per workspace, selected with ?workspace=name (default: "default").
  const stores = new Map();
  const watchers = new Map();
  dataDir ||= store ? store.dataDir : defaultDataDir();
  const dreamers = new Map();
  const hookers = new Map();
  const landers = new Map();
  const storeFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Store({ dataDir, workspace: name }));
    const s = stores.get(name);
    // Every open workspace dreams on its own schedule (settings.dream.everyHours).
    if (dream && !dreamers.has(name)) dreamers.set(name, dreams.schedule(s, { onError: (err) => onError(err, name) }));
    // Every open workspace delivers its webhooks from this process (settings.webhooks).
    if (deliver && !hookers.has(name)) hookers.set(name, webhooks.start(s, { onError: (err) => onError(err, name) }));
    // With landing set to auto, every open workspace runs its landing queue from this process.
    if (!landers.has(name)) landers.set(name, landing.schedule(s, { onError: (err) => onError(err, name) }));
    return s;
  };
  if (store) { stores.set(store.workspace, store); storeFor(store.workspace); }
  const pick = (q) => storeFor(q.get('workspace') || (store ? store.workspace : 'default'));
  const lessons = (s, t, actor) => ({ ...t, lessons: dreams.lessonsFor(s, t, { agent: actor }) });

  const link = (s, dir) => {
    watchers.get(s.workspace)?.stop();
    watchers.delete(s.workspace);
    if (!dir) return;
    watchers.set(s.workspace, workboard.watch(s, dir, { onError: (err) => onError(err, s.workspace) }));
  };
  // Resume the workboard sync of every workspace that has a linked folder.
  for (const name of Store.listWorkspaces(dataDir)) {
    try {
      const dir = storeFor(name).getSettings().workboardDir;
      if (dir) link(storeFor(name), dir);
    } catch (err) { onError(err, name); }
  }

  // Agent connections. The desktop app passes its own entryFor (the app runtime) and auto: true.
  const conn = { entryFor: connect.nodeEntryFor, auto: false, clientOpts: {}, ...connections };
  const connOpts = { entryFor: conn.entryFor, ...conn.clientOpts };
  let lastAuto = null;
  const runAuto = () => {
    const prefs = connect.loadPrefs(dataDir);
    if (!prefs.auto) return null;
    lastAuto = { at: new Date().toISOString(), results: connect.autoConnect({ ...connOpts, off: prefs.off }) };
    return lastAuto;
  };
  const autoTick = () => { try { runAuto(); } catch (err) { onError(err, 'connect'); } };
  let autoTimer = null;
  if (conn.auto) {
    autoTick();
    // Agents installed later are picked up too.
    autoTimer = setInterval(autoTick, 10 * 60 * 1000);
    autoTimer.unref?.();
  }
  const humanOnly = (a) => {
    if (a.asAgent || a.actor !== human) throw Object.assign(new Error('only the person at the dashboard can change agent connections'), { code: 'INVALID' });
  };
  const connState = () => ({ ...connect.loadPrefs(dataDir), clients: connect.detect(connOpts), lastAuto, managed: Boolean(conn.auto), notice: conn.notice || null });
  const knownClient = (id) => {
    if (!connect.clients(conn.clientOpts)[id]) throw Object.assign(new Error(`unknown client ${id}`), { code: 'NOT_FOUND' });
    return id;
  };

  const routes = [
    ['GET', /^\/api\/connections$/, () => connState()],
    // Connect one client ({ client }) or every installed one ({ all: true }).
    ['POST', /^\/api\/connections$/, (q, b, a) => {
      humanOnly(a);
      const prefs = connect.loadPrefs(dataDir);
      let results;
      if (b.all) {
        connect.savePrefs(dataDir, { ...prefs, off: [] });
        results = connect.autoConnect({ ...connOpts });
      } else {
        const id = knownClient(String(b.client));
        const c = connect.clients(conn.clientOpts)[id];
        connect.install(id, conn.entryFor(c.agent), conn.clientOpts);
        connect.savePrefs(dataDir, { ...prefs, off: prefs.off.filter((x) => x !== id) });
        results = [{ id, label: c.label, action: 'connected' }];
      }
      return { ...connState(), results };
    }],
    ['DELETE', /^\/api\/connections\/([\w-]+)$/, (q, b, a, id) => {
      humanOnly(a);
      connect.uninstall(knownClient(id), conn.clientOpts);
      const prefs = connect.loadPrefs(dataDir);
      connect.savePrefs(dataDir, { ...prefs, off: [...prefs.off, id] });
      return connState();
    }],
    ['PATCH', /^\/api\/connections$/, (q, b, a) => {
      humanOnly(a);
      connect.savePrefs(dataDir, { ...connect.loadPrefs(dataDir), auto: b.auto !== false });
      if (b.auto !== false && conn.auto) runAuto();
      return connState();
    }],
    // The dashboard gets the whole list; a caller that pages (limit, cursor, ready or fields) gets {tasks, total, nextCursor}.
    ['GET', /^\/api\/tasks$/, (q, b, a) => (['limit', 'cursor', 'ready', 'fields'].some((k) => q.has(k))
      ? board.pageTasks(a.s, { status: q.get('status') || undefined, assignee: q.get('assignee') || undefined, ready: q.get('ready') ?? undefined, limit: q.get('limit') ?? undefined, cursor: q.get('cursor') ?? undefined, fields: q.get('fields') ?? undefined, actor: a.actor })
      : a.s.listTasks({ status: q.get('status') || undefined, assignee: q.get('assignee') || undefined }))],
    ['POST', /^\/api\/tasks$/, (q, b, a) => board.createTask(a.s, { ...b, actor: a.actor })],
    ['GET', /^\/api\/tasks\/next$/, (q, b, a) => a.s.nextTask({ actor: a.actor, claim: false })],
    ['POST', /^\/api\/tasks\/next$/, (q, b, a) => { const r = a.s.nextTask({ actor: a.actor, claim: b.claim !== false, skills: b.skills }); if (r.task) r.task = lessons(a.s, r.task, a.actor); return r; }],
    ['GET', /^\/api\/tasks\/([\w-]+)$/, (q, b, a, id) => lessons(a.s, a.s.getTask(id), a.actor)],
    ['PATCH', /^\/api\/tasks\/([\w-]+)$/, (q, b, a, id) => a.s.updateTask(id, { ...b, actor: a.actor })],
    ['DELETE', /^\/api\/tasks\/([\w-]+)$/, (q, b, a, id) => a.s.deleteTask(id, { version: q.has('version') ? Number(q.get('version')) : undefined, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/claim$/, (q, b, a, id) => lessons(a.s, a.s.claimTask(id, { actor: a.actor }), a.actor)],
    ['GET', /^\/api\/guard$/, (q, b, a) => a.s.guardLog({ limit: Number(q.get('limit')) || 50 })],
    ['POST', /^\/api\/notes\/([\w-]+)\/release$/, (q, b, a, id) => { humanOnly(a); return a.s.releaseNote(id, { actor: a.actor }); }],
    ['POST', /^\/api\/notes\/([\w-]+)\/remove$/, (q, b, a, id) => { humanOnly(a); return a.s.releaseNote(id, { actor: a.actor, remove: true }); }],
    ['GET', /^\/api\/inbox$/, (q, b, a) => a.s.inbox({ actor: a.actor, markRead: q.get('markRead') !== 'false' })],
    ['POST', /^\/api\/messages$/, (q, b, a) => a.s.sendMessage({ ...b, actor: a.actor })],
    ['GET', /^\/api\/tasks\/([\w-]+)\/context$/, (q, b, a, id) => { const c = a.s.getContext(id, { actor: a.actor }); return { ...c, lessons: dreams.lessonsFor(a.s, c.task, { agent: a.actor }) }; }],
    ['POST', /^\/api\/tasks\/([\w-]+)\/questions$/, (q, b, a, id) => a.s.askQuestion(id, { ...b, to: b.to || 'anyone', actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/answers$/, (q, b, a, id) => a.s.answerQuestion(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/split$/, (q, b, a, id) => a.s.splitTask(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/resolve$/, (q, b, a, id) => a.s.resolveEscalation(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/lead$/, (q, b, a) => a.s.takeLead({ ...b, actor: a.actor })],
    ['PATCH', /^\/api\/mode$/, (q, b, a) => a.s.setMode({ ...b, actor: a.actor })],
    ['PUT', /^\/api\/goal$/, (q, b, a) => a.s.setGoal({ ...b, actor: a.actor })],
    ['GET', /^\/api\/dreams$/, (q, b, a) => ({ settings: dreams.settingsOf(a.s), lastDreamAt: a.s.getSettings().lastDreamAt || null, dreams: dreams.listDreams(a.s, { limit: Number(q.get('limit')) || 10 }) })],
    ['POST', /^\/api\/dreams$/, (q, b, a) => dreams.dream(a.s)],
    ['GET', /^\/api\/dreams\/digest$/, (q, b, a) => dreams.digest(a.s, { since: q.has('since') ? Number(q.get('since')) : undefined })],
    ['POST', /^\/api\/dreams\/submit$/, (q, b, a) => dreams.recordDream(a.s, { actor: a.actor, summary: b.summary, proposals: b.proposals })],
    ['PATCH', /^\/api\/dreams\/settings$/, (q, b, a) => dreams.setDreamSettings(a.s, b, a.actor)],
    ['GET', /^\/api\/dreams\/prompt$/, () => ({ prompt: dreams.CLAUDE_DREAMER })],
    ['POST', /^\/api\/dreams\/proposals\/([\w-]+)\/apply$/, (q, b, a, id) => dreams.applyProposal(a.s, id, { actor: a.actor })],
    ['POST', /^\/api\/dreams\/proposals\/([\w-]+)\/dismiss$/, (q, b, a, id) => dreams.dismissProposal(a.s, id, { actor: a.actor, reason: b.reason })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/handoff$/, (q, b, a, id) => a.s.handoff(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/progress$/, (q, b, a, id) => a.s.reportProgress(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/criteria$/, (q, b, a, id) => a.s.setCriterion(id, { ...b, criterion: String(b.criterion), actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/submit$/, (q, b, a, id) => checks.submit(a.s, id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/worktree$/, (q, b, a, id) => gitx.createWorktree(a.s, id, { actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/scope$/, (q, b, a, id) => gitx.checkScope(a.s, id, { actor: a.actor, dir: b.dir })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/checks$/, (q, b, a, id) => checks.startChecks(a.s, id, { actor: a.actor })],
    ['GET', /^\/api\/radar$/, (q, b, a) => gitx.radar(a.s)],
    ['GET', /^\/api\/code$/, (q, b, a) => ({ repo: a.s.getSettings().repo || null, ...checks.settingsOf(a.s) })],
    ['PUT', /^\/api\/code\/repo$/, (q, b, a) => gitx.setRepo(a.s, { ...b, actor: a.actor })],
    ['PUT', /^\/api\/code\/checks$/, (q, b, a) => checks.setChecks(a.s, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/review$/, (q, b, a, id) => a.s.reviewTask(id, { ...b, actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/comments$/, (q, b, a, id) => a.s.comment(id, { ...b, actor: a.actor })],
    ['GET', /^\/api\/notes$/, (q, b, a) => a.s.listNotes({ query: q.get('q') || undefined })],
    ['POST', /^\/api\/notes$/, (q, b, a) => a.s.addNote({ ...b, actor: a.actor })],
    ['GET', /^\/api\/claims$/, (q, b, a) => a.s.fileClaims()],
    ['GET', /^\/api\/agents$/, (q, b, a) => a.s.listAgents()],
    ['POST', /^\/api\/agents$/, (q, b, a) => a.s.registerAgent({ ...b, actor: a.actor })],
    ['POST', /^\/api\/heartbeat$/, (q, b, a) => a.s.heartbeat({ ...b, actor: a.actor })],
    ['GET', /^\/api\/stats$/, (q, b, a) => a.s.stats()],
    ['GET', /^\/api\/events$/, (q, b, a) => a.s.events({ since: Number(q.get('since')) || 0, limit: Number(q.get('limit')) || 100 })],
    ['GET', /^\/api\/workspaces$/, () => Store.listWorkspaces(dataDir)],
    ['GET', /^\/api\/activity$/, (q, b, a) => a.s.activity({ limit: Number(q.get('limit')) || 50 })],
    ['GET', /^\/api\/workboard$/, (q, b, a) => {
      const dir = a.s.getSettings().workboardDir || null;
      return { dir, linked: watchers.has(a.s.workspace), inboxHuman: a.s.getSettings().inboxHuman === true, instructions: dir ? workboard.agentInstructions(dir) : null };
    }],
    ['POST', /^\/api\/workboard$/, (q, b, a) => {
      if (typeof b.dir !== 'string' || !path.isAbsolute(b.dir)) throw Object.assign(new Error('dir must be an absolute folder path'), { code: 'INVALID' });
      const dir = path.resolve(b.dir);
      const st = fs.statSync(dir, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) throw Object.assign(new Error(`not a folder: ${dir}`), { code: 'INVALID' });
      fs.mkdirSync(dir, { recursive: true });
      a.s.setSettings({ workboardDir: dir, workboardResults: [] }, a.actor);
      workboard.syncOnce(a.s, dir);
      link(a.s, dir);
      return { dir, linked: true, instructions: workboard.agentInstructions(dir) };
    }],
    ['PATCH', /^\/api\/workboard$/, (q, b, a) => { person(a, 'decides whether "you:" lines in WORKBOARD.md act as the human'); return a.s.setInboxHuman({ actor: a.actor, on: b.inboxHuman }); }],
    ['DELETE', /^\/api\/workboard$/, (q, b, a) => { a.s.setSettings({ workboardDir: null }, a.actor); link(a.s, null); return { linked: false }; }],
    ['GET', /^\/api\/search$/, (q, b, a) => board.searchTasks(a.s, { query: q.get('q') ?? undefined, status: q.get('status') || undefined, limit: q.get('limit') ?? undefined, notes: q.get('notes') ?? undefined })],
    ['GET', /^\/api\/brief$/, (q, b, a) => board.brief(a.s, { actor: a.actor, markSeen: a.asAgent && q.get('peek') !== 'true' })],
    ['GET', /^\/api\/templates$/, (q, b, a) => board.listTemplates(a.s)],
    ['PUT', /^\/api\/templates\/([\w-]+)$/, (q, b, a, name) => { person(a, 'sets task templates'); return board.setTemplate(a.s, { actor: a.actor, name, template: b }); }],
    ['DELETE', /^\/api\/templates\/([\w-]+)$/, (q, b, a, name) => { person(a, 'removes task templates'); return board.setTemplate(a.s, { actor: a.actor, name, template: null }); }],
    // Reservations, stale work, the archive, links, board policy and webhooks.
    ['GET', /^\/api\/reservations$/, (q, b, a) => reservations.list(a.s, { agent: q.get('agent') || undefined })],
    ['POST', /^\/api\/reservations$/, (q, b, a) => reservations.reserve(a.s, { ...b, actor: a.actor })],
    ['POST', /^\/api\/reservations\/release$/, (q, b, a) => reservations.release(a.s, { ...b, actor: a.actor })],
    ['GET', /^\/api\/stale$/, (q, b, a) => stale.staleTasks(a.s, { limit: Number(q.get('limit')) || 20 })],
    ['GET', /^\/api\/archive$/, (q, b, a) => archive.listArchive(a.s, { query: q.get('q') || undefined, id: q.get('id') || undefined, offset: Number(q.get('offset')) || 0, limit: Number(q.get('limit')) || 20 })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/archive$/, (q, b, a, id) => archive.archiveTask(a.s, id, { actor: a.actor })],
    ['POST', /^\/api\/archive\/([\w-]+)\/restore$/, (q, b, a, id) => archive.restoreTask(a.s, id, { actor: a.actor })],
    ['POST', /^\/api\/tasks\/([\w-]+)\/links$/, (q, b, a, id) => links.linkTasks(a.s, id, { to: b.to, type: b.type, remove: b.remove === true, actor: a.actor })],
    ['GET', /^\/api\/policy$/, (q, b, a) => policy.getPolicy(a.s)],
    ['PATCH', /^\/api\/policy$/, (q, b, a) => { person(a, 'changes the board policy'); return policy.setPolicy(a.s, b, a.actor); }],
    ['GET', /^\/api\/webhooks$/, (q, b, a) => { person(a, 'reads the webhooks'); return { webhooks: webhooks.list(a.s), delivery: hookers.get(a.s.workspace)?.status() || null }; }],
    ['PUT', /^\/api\/webhooks$/, (q, b, a) => { person(a, 'sets webhooks'); return webhooks.set(a.s, b.webhooks, a.actor); }],
    ['POST', /^\/api\/webhooks\/([\w-]+)\/test$/, (q, b, a, id) => { person(a, 'tests a webhook'); return (hookers.get(a.s.workspace) || fail('INVALID', 'webhook delivery is off in this server')).ping(id); }],
    // The landing queue: finished work is merged onto the target, checked as merged and landed when green.
    ['GET', /^\/api\/landing$/, (q, b, a) => landing.status(a.s, { limit: q.get('limit') ?? undefined, offset: q.get('offset') ?? undefined })],
    ['POST', /^\/api\/landing$/, (q, b, a) => landing.enqueue(a.s, String(b.task ?? ''), { actor: a.actor, branch: b.branch })],
    ['DELETE', /^\/api\/landing\/([\w-]+)$/, (q, b, a, id) => landing.dequeue(a.s, id, { actor: a.actor })],
    ['POST', /^\/api\/landing\/run$/, (q, b, a) => landing.startRun(a.s, { actor: a.actor })],
    ['GET', /^\/api\/landing\/forecast$/, (q, b, a) => landing.forecast(a.s, { limit: q.get('limit') ?? undefined })],
    ['PATCH', /^\/api\/landing\/settings$/, (q, b, a) => { person(a, 'changes how work lands'); return landing.setLanding(a.s, b, a.actor); }],
  ];
  const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
  // Policy, webhooks, task templates and the "you:" switch are for the person at the dashboard: a request with the agent header is refused, whatever name it carries.
  const person = (a, what) => { if (a.asAgent || a.actor !== human) fail('CONFLICT', `only the person at the dashboard ${what}`); };

  // Server-sent events: one "change" message whenever the workspace file changes.
  function stream(req, res, s) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
    let last = -1;
    const check = () => {
      let m = 0;
      try { m = fs.statSync(s.file).mtimeMs; } catch { /* not created yet */ }
      if (m !== last) { last = m; res.write(`event: change\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`); }
    };
    check();
    const poll = setInterval(check, 500);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(poll); clearInterval(ping); });
  }

  const server = http.createServer((req, res) => {
    const send = (status, body, type = 'application/json', extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'", ...extraHeaders });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    const port = server.address().port;
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!allowedHosts.includes(req.headers.host)) return send(403, { error: 'forbidden host' });
    if (req.method !== 'GET' && req.headers.origin && !allowedHosts.map((h) => `http://${h}`).includes(req.headers.origin)) {
      return send(403, { error: 'forbidden origin' });
    }
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith('/api/')) {
      let s;
      try { s = pick(url.searchParams); } catch (err) { return send(400, { error: err.message }); }
      const header = req.headers['x-agenthaven-agent'];
      if (header !== undefined && !AGENT_RE.test(header)) return send(400, { error: 'X-AgentHaven-Agent may use letters, digits, . _ - @' });
      if (header !== undefined && isReservedKey(header)) return send(400, { error: `X-AgentHaven-Agent "${header}" is a reserved word; pick another name` });
      const ctx = { s, actor: header || human, asAgent: header !== undefined };
      if (url.pathname === '/api/stream' && req.method === 'GET') return stream(req, res, s);
      if (url.pathname === '/api/stream') return send(405, { error: `${req.method} is not allowed on /api/stream; use GET` }, 'application/json', { Allow: 'GET' });
      const allowedMethods = [];
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (!m) continue;
        if (!allowedMethods.includes(method)) allowedMethods.push(method);
        if (method !== req.method) continue;
        let raw = '';
        let size = 0;
        let tooLarge = false;
        req.on('data', (c) => {
          if (tooLarge) return;
          size += c.length;
          if (size > 1e6) {
            tooLarge = true;
            raw = '';
            return send(413, { error: 'request body is too large (max 1 MB)' }, 'application/json', { Connection: 'close' });
          }
          raw += c;
        });
        req.on('end', () => {
          if (tooLarge) return;
          try {
            if (!['GET', 'DELETE'].includes(req.method) && raw && !String(req.headers['content-type']).startsWith('application/json')) return send(415, { error: 'use application/json' });
            const body = raw ? JSON.parse(raw) : {};
            if (typeof body !== 'object' || body === null || Array.isArray(body)) return send(400, { error: 'body must be a JSON object' });
            // A write repeated with the same Idempotency-Key header gets its first answer; nothing is written twice.
            const key = req.method === 'GET' ? undefined : req.headers['idempotency-key'];
            send(req.method === 'POST' ? 201 : 200, idempotency.once(s, { actor: ctx.actor, tool: `${req.method} ${url.pathname}`, requestId: key, args: body }, () => fn(url.searchParams, body, ctx, m[1])));
          } catch (err) {
            const status = STATUS[err.code] || (err instanceof SyntaxError ? 400 : 500);
            send(status, { error: err.message, code: err.code, current: err.current });
          }
        });
        return;
      }
      if (allowedMethods.length) return send(405, { error: `${req.method} is not allowed on ${url.pathname}; use ${allowedMethods.join(', ')}` }, 'application/json', { Allow: allowedMethods.join(', ') });
      return send(404, { error: 'not found' });
    }

    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(UI_DIR, file);
    if (!full.startsWith(UI_DIR + path.sep) || req.method !== 'GET') return send(404, { error: 'not found' });
    fs.readFile(full, (err, data) => (err ? send(404, { error: 'not found' }) : send(200, data, MIME[path.extname(full)] || 'application/octet-stream')));
  });
  server.on('close', () => { for (const h of [...hookers.values(), ...landers.values()]) h.stop(); hookers.clear(); landers.clear(); });
  server.on('close', () => { if (autoTimer) clearInterval(autoTimer); for (const w of [...watchers.values(), ...dreamers.values()]) w.stop(); watchers.clear(); dreamers.clear(); });
  return server;
}

function start({ port = 0, ...opts } = {}) {
  const server = createServer(opts);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

module.exports = { createServer, start };
