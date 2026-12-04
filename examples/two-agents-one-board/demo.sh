#!/usr/bin/env bash
# Replay the shared-file tutorial without touching an existing board.
set -euo pipefail

keep=false
pause=false
for arg in "$@"; do
  case "$arg" in
    --keep) keep=true ;;
    --pause) pause=true ;;
    *) printf 'Usage: bash demo.sh [--keep] [--pause]\n' >&2; exit 2 ;;
  esac
done

repo=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
demo_root=$(mktemp -d "${TMPDIR:-/tmp}/agenthaven-two-agents.XXXXXX")
export AGENTHAVEN_HOME="$demo_root/data"
export AGENTHAVEN_WORKSPACE=default
project="$demo_root/project"
mkdir -p "$project"
cleanup() {
  if "$keep"; then
    printf '\nDemo retained at %s\n' "$demo_root"
  else
    rm -rf -- "$demo_root"
  fi
}
trap cleanup EXIT

cli() { node "$repo/bin/agenthaven.js" "$@"; }
post() {
  printf '%s\n' "$@" >> "$project/WORKBOARD.md"
  cli sync
}
task_id() {
  node - "$1" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const board = JSON.parse(fs.readFileSync(path.join(process.env.AGENTHAVEN_HOME, 'default.json'), 'utf8'));
const task = board.tasks.find((item) => item.title === process.argv[2]);
if (!task) throw new Error(`Missing demo task: ${process.argv[2]}`);
console.log(task.id);
NODE
}
checkpoint() {
  if "$pause"; then
    printf '\n%s\nIn another terminal, open this demo dashboard:\n' "$1"
    printf 'AGENTHAVEN_HOME=%q AGENTHAVEN_WORKSPACE=default node %q serve --port 4778\n' "$AGENTHAVEN_HOME" "$repo/bin/agenthaven.js"
    read -r -p 'Press Enter to continue (stop that dashboard before cleanup). ' _
  fi
}

printf 'Isolated demo: %s\n' "$demo_root"
cli link "$project"
# "you:" lines act as the human only after the person at the keyboard allows it.
cli inbox-human on
printf '\n1. Set a goal, add overlapping tasks and try two claims.\n'
post 'you: goal Demonstrate a safe handover | done when: both demo tasks are done' \
  'you: new P1 Add retry [files: src/fetch.js]' \
  'you: new P2 Add logging [files: src/]' \
  'claude: next' 'codex: next'

node - <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const board = JSON.parse(fs.readFileSync(path.join(process.env.AGENTHAVEN_HOME, 'default.json'), 'utf8'));
const retry = board.tasks.find((task) => task.title === 'Add retry');
const logging = board.tasks.find((task) => task.title === 'Add logging');
assert.equal(board.settings.goal?.text, 'Demonstrate a safe handover');
assert.ok(board.settings.workboardResults.every((result) => result.ok || result.line === 'codex: next'), 'only the overlapping claim is refused');
assert.equal(retry.status, 'doing');
assert.equal(retry.assignee, 'claude');
assert.equal(logging.status, 'todo');
assert.equal(logging.assignee, null);
const refused = board.settings.workboardResults.find((result) => result.line === 'codex: next');
assert.equal(refused.ok, false);
assert.match(refused.message, /being worked on by claude/);
console.log('Verified: claude holds src/fetch.js; codex was refused the overlapping src/ claim.');
NODE
checkpoint 'Refused claim: Add retry is Doing; Add logging is still To do.'

retry=$(task_id 'Add retry')
printf '\n2. Finish the first demo task, then retry the second claim.\n'
post "claude: done $retry Demo retry step complete | verified: observed the conflicting claim refusal" \
  'codex: next'
node - <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const board = JSON.parse(fs.readFileSync(path.join(process.env.AGENTHAVEN_HOME, 'default.json'), 'utf8'));
assert.equal(board.tasks.find((task) => task.title === 'Add retry').status, 'done');
const logging = board.tasks.find((task) => task.title === 'Add logging');
assert.equal(logging.status, 'doing');
assert.equal(logging.assignee, 'codex');
console.log('Verified: the completed claim is released and codex now holds Add logging.');
NODE
checkpoint 'Handover: Add retry is Done; Add logging is Doing, assigned to codex.'

logging=$(task_id 'Add logging')
printf '\n3. Finish the second demo task.\n'
post "codex: done $logging Demo logging step complete | verified: observed the handover after claude finished"
cli status
printf '\nThese were board commands from two named actors, not model runs or edits to src/.\n'
