'use strict';
// Idempotency keys for writes. An agent whose call timed out cannot know
// whether the write happened; sending it again would post the comment twice or
// add the usage twice. With a `requestId`, the repeat gets the first answer
// and nothing is written again.
//
// The last 500 keys live in the workspace file (`data.requests`), per agent. A
// key that comes back with different arguments is refused: it is a new write
// and needs a new key.
const crypto = require('node:crypto');
const { ConflictError, ValidationError } = require('./store');

const KEEP = 500;
const MAX_RESULT = 4096; // bytes of JSON kept per answer; larger answers are kept as a pointer
const PENDING_MS = 60000; // a call that never finished (a crash) may be tried again after this
const KEY_RE = /^[\w.:-]{1,100}$/;

// JSON with sorted keys, so the same arguments always hash the same.
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const hashOf = (tool, args) => crypto.createHash('sha256').update(`${tool}\n${stable(args)}`).digest('hex').slice(0, 24);

// Runs `fn` once per (actor, requestId). Without a requestId it just runs it.
function once(store, { actor, tool, requestId, args = {} }, fn) {
  if (requestId === undefined || requestId === null) return fn();
  if (typeof requestId !== 'string' || !KEY_RE.test(requestId)) throw new ValidationError('requestId must be 1 to 100 characters: letters, digits, . _ : -');
  const hash = hashOf(tool, args);
  const mine = (r) => r.key === requestId && r.actor === actor;
  const first = store.withLock((data) => {
    const list = data.requests ||= [];
    const hit = list.find(mine);
    if (hit) {
      if (hit.hash !== hash) throw new ConflictError(`requestId ${requestId} was already used for another ${hit.tool} call; a new write needs a new requestId`);
      if (!hit.pending) return hit;
      if (Date.now() - Date.parse(hit.at) < PENDING_MS) throw new ConflictError(`the first call with requestId ${requestId} is still running; ask again in a moment`);
      hit.at = new Date().toISOString();
      return null;
    }
    list.push({ key: requestId, actor, tool, hash, at: new Date().toISOString(), pending: true });
    if (list.length > KEEP) list.splice(0, list.length - KEEP);
    return null;
  });
  if (first) return first.result;
  let result;
  try {
    result = fn();
  } catch (err) {
    // A refused write changed nothing, so the same key may be used to try again.
    try { store.withLock((data) => { data.requests = (data.requests || []).filter((r) => !mine(r)); }); } catch { /* the pending mark times out by itself */ }
    throw err;
  }
  const json = JSON.stringify(result ?? null);
  const kept = json.length <= MAX_RESULT ? JSON.parse(json)
    : { replayed: true, requestId, tool, id: result?.id || result?.task?.id || result?.parent || null,
      note: 'This write was already done with this requestId. Its first answer was too large to keep; read the task for the current state.' };
  store.withLock((data) => {
    const hit = (data.requests || []).find(mine);
    if (hit) { delete hit.pending; hit.result = kept; }
  });
  return result;
}

module.exports = { once, KEEP, MAX_RESULT };
