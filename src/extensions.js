'use strict';
// Board features that live in their own files and plug into the Store:
// reservations, stale-work recovery, the archive, typed links, the
// Definition of Done and the landing queue. `install` runs once, from the end of store.js.
//
// The reaper (`Store.reap`, run inside every locked write) gains their sweeps;
// `hasExpired` learns when one of them has work, so reads (`fresh`) trigger it.
function install(Store) {
  const stale = require('./stale');
  const reservations = require('./reservations');
  const archive = require('./archive');
  const sweeps = [stale, reservations, archive, require('./landing')];

  const reap = Store.prototype.reap;
  Store.prototype.reap = function reapAndSweep(data) {
    reap.call(this, data);
    for (const s of sweeps) s.sweep(this, data);
  };
  const hasExpired = Store.prototype.hasExpired;
  Store.prototype.hasExpired = function hasExpiredOrDue(data) {
    return hasExpired.call(this, data) || sweeps.some((s) => s.due(this, data));
  };

  reservations.install(Store);
  require('./links').install(Store);
  require('./policy').install(Store);
}

module.exports = { install };
