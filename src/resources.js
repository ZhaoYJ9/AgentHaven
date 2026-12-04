'use strict';
// MCP resources with subscriptions, so an agent's inbox is pushed instead of
// polled:
//
//   agenthaven://inbox       what needs this agent (same as the inbox tool, nothing is marked read)
//   agenthaven://board       counts and the open tasks, compact
//   agenthaven://task/<id>   one task in full
//
// After `resources/subscribe`, the server watches the workspace file and sends
// `notifications/resources/updated` for a resource only when that resource's
// content changed: a heartbeat of another agent does not wake every inbox.
const fs = require('node:fs');
const crypto = require('node:crypto');

const SCHEME = 'agenthaven://';
const TASK_RE = /^agenthaven:\/\/task\/([\w-]{1,80})$/;
const MAX_SUBSCRIPTIONS = 50;
const BOARD_TASKS = 100;
const TITLE_SINCE = '2025-06-18'; // resources got a display title in this protocol version
const ORDER = ['doing', 'review', 'blocked', 'todo'];

const rpcError = (code, message) => Object.assign(new Error(message), { rpc: code });

function boardOf(store) {
  const data = store.fresh();
  const counts = { todo: 0, doing: 0, blocked: 0, review: 0, done: 0 };
  for (const t of data.tasks) counts[t.status] += 1;
  const open = data.tasks.filter((t) => t.status !== 'done')
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.priority - b.priority || String(a.createdAt).localeCompare(String(b.createdAt)));
  return {
    workspace: store.workspace, goal: data.settings.goal || null, lead: data.settings.lead || null, counts, total: data.tasks.length,
    complete: data.tasks.length > 0 && counts.done === data.tasks.length,
    tasks: open.slice(0, BOARD_TASKS).map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee, priority: t.priority, progress: t.progress,
      files: t.files.slice(0, 5), escalated: Boolean(t.escalated) || undefined, parent: t.parent || undefined })),
    more: Math.max(0, open.length - BOARD_TASKS),
  };
}

function create({ store, actor, notify = () => {}, protocol = () => TITLE_SINCE, watch = true } = {}) {
  const subs = new Map(); // uri -> hash of the content last announced
  let listener = null;

  const content = (uri) => {
    if (uri === `${SCHEME}inbox`) return store.inbox({ actor: actor(), markRead: false });
    if (uri === `${SCHEME}board`) return boardOf(store);
    const m = typeof uri === 'string' && uri.match(TASK_RE);
    if (!m) throw rpcError(-32002, `Resource not found: ${String(uri).slice(0, 200)}`);
    try { return store.getTask(m[1]); } catch (err) {
      if (err.code === 'NOT_FOUND') throw rpcError(-32002, `Resource not found: ${uri}`);
      throw err;
    }
  };
  // A renewed lease is not news; everything else is.
  const hashOf = (uri) => {
    let value;
    try { value = content(uri); } catch (err) { if (err.rpc !== -32002) throw err; value = { gone: true }; }
    return crypto.createHash('sha256').update(JSON.stringify(value, (k, v) => (k === 'leaseUntil' ? undefined : v))).digest('hex');
  };

  const describe = (uri, name, title, description) => ({ uri, name, ...(protocol() >= TITLE_SINCE ? { title } : {}), description, mimeType: 'application/json' });

  function poll() {
    const changed = [];
    for (const [uri, old] of subs) {
      let h;
      try { h = hashOf(uri); } catch { continue; } // unreadable right now: try at the next change
      if (h === old) continue;
      subs.set(uri, h);
      changed.push(uri);
      notify({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
    }
    return changed;
  }

  const startWatching = () => {
    if (listener || !watch) return;
    listener = () => { try { poll(); } catch { /* the next change tries again */ } };
    fs.watchFile(store.file, { interval: 1000, persistent: false }, listener);
  };
  const stopWatching = () => {
    if (!listener) return;
    fs.unwatchFile(store.file, listener);
    listener = null;
  };

  function handle(method, params = {}) {
    switch (method) {
      case 'resources/list': {
        const me = actor();
        const mine = store.fresh().tasks.filter((t) => t.assignee === me && t.status !== 'done').slice(0, 20);
        return { resources: [
          describe(`${SCHEME}inbox`, 'inbox', 'Your inbox', 'Messages, questions, answers, reviews and escalations that need you. Subscribe to be told when it changes.'),
          describe(`${SCHEME}board`, 'board', 'The board', 'Counts per status and the open tasks, compact.'),
          ...mine.map((t) => describe(`${SCHEME}task/${t.id}`, `task ${t.id}`, t.title, `A task you hold (${t.status}), in full.`)),
        ] };
      }
      case 'resources/templates/list':
        return { resourceTemplates: [{ uriTemplate: `${SCHEME}task/{id}`, name: 'task', ...(protocol() >= TITLE_SINCE ? { title: 'A task' } : {}),
          description: 'One task in full: description, criteria, comments, handoffs and links.', mimeType: 'application/json' }] };
      case 'resources/read':
        return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(content(params.uri)) }] };
      case 'resources/subscribe': {
        const uri = params.uri;
        content(uri); // refuses a uri that is not ours, or a task that does not exist
        const h = hashOf(uri);
        if (!subs.has(uri) && subs.size >= MAX_SUBSCRIPTIONS) throw rpcError(-32602, `at most ${MAX_SUBSCRIPTIONS} subscriptions per session; unsubscribe from some first`);
        subs.set(uri, h);
        startWatching();
        return {};
      }
      case 'resources/unsubscribe':
        subs.delete(params.uri);
        if (!subs.size) stopWatching();
        return {};
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  return { handle, poll, close: () => { subs.clear(); stopWatching(); }, subscriptions: () => [...subs.keys()], capability: { subscribe: true } };
}

module.exports = { create, boardOf, METHODS: ['resources/list', 'resources/templates/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe'] };
