'use strict';
// One import for the board features that live in their own files.
module.exports = {
  reservations: require('./reservations'),
  stale: require('./stale'),
  archive: require('./archive'),
  links: require('./links'),
  policy: require('./policy'),
  webhooks: require('./webhooks'),
  idempotency: require('./idempotency'),
  precommit: require('./precommit'),
  landing: require('./landing'),
};
