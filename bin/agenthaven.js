#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Store, defaultDataDir } = require('../src/store');

const [cmd = 'help', ...rawArgs] = process.argv.slice(2);
// Flags the CLI understands, split by whether they take a value.
const VALUE_FLAGS = new Set(['port', 'workspace', 'agent', 'tools', 'base']);
const SWITCH_FLAGS = new Set(['list', 'watch', 'clear', 'prompt', 'version', 'help']);
// `--name=value` works the same as `--name value` for every flag.
const args = [];
for (const a of rawArgs) {
  const m = a.match(/^--([A-Za-z][A-Za-z0-9_-]*)=(.*)$/);
  if (m) args.push(`--${m[1]}`, m[2]);
  else args.push(a);
}
const fail = (msg) => { console.error(msg); process.exit(1); };
// The board commands (task, brief, doctor, export, import, templates) parse their
// own options in src/cli.js, with their own --help and exit codes.
const BOARD_COMMANDS = new Set(require('../src/cli').COMMANDS);
// Refuse flags the command does not know, and flags without the value they
// need, before anything is read or written. `hook` stays tolerant: editors
// call it and it must never fail on an extra argument. `--off` keeps its own
// usage error in the `connect` command, and `checks --clear` keeps its own.
if (cmd !== 'hook' && !BOARD_COMMANDS.has(cmd)) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const name = a.slice(2);
    if (!VALUE_FLAGS.has(name) && !SWITCH_FLAGS.has(name) && name !== 'off') fail(`unknown option --${name}; run \`agenthaven help\` for the options this command takes`);
    if (VALUE_FLAGS.has(name) && (i + 1 >= args.length || args[i + 1].startsWith('--'))) {
      if (cmd === 'checks' && args.includes('--clear')) continue;
      fail(`--${name} needs a value; run \`agenthaven help\` for the options this command takes`);
    }
  }
}
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--watch'].includes(args[i - 1])));
const workspace = flag('workspace', process.env.AGENTHAVEN_WORKSPACE || 'default');

// A CLI is not a library: a mistake the user can fix gets one line, a real bug
// keeps its stack trace. The store marks fixable errors with a code (INVALID,
// NOT_FOUND, CONFLICT) and so does the MCP tool-profile parser. Handling this
// at the process boundary also covers async paths (serve, hook, run-checks)
// without reindenting the whole command switch below. Set AGENTHAVEN_DEBUG=1
// to see the stack of a fixable error too.
const EXPECTED_ERROR_CODES = new Set(['INVALID', 'NOT_FOUND', 'CONFLICT', 'DAMAGED']);
const report = (err) => {
  if (err instanceof Error && EXPECTED_ERROR_CODES.has(err.code) && process.env.AGENTHAVEN_DEBUG !== '1') fail(err.message);
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
};
process.on('uncaughtException', report);
process.on('unhandledRejection', report);

const HELP = `AgentHaven — one shared work board for all your AI agents, from any vendor

Usage:
  agenthaven --version                                      print the installed version (also -v or version)
  agenthaven serve        [--port 4777] [--workspace name]   open the local dashboard (also runs linked workboard syncs)
  agenthaven mcp          [--agent name] [--workspace name]  run the MCP agent plugin (stdio) for any MCP client
                          [--tools core,code,review,plan,team,lead,dream|all]  tool profiles (default core)
  agenthaven tools        [profile]                          list MCP tool profiles or describe the tools in one
  agenthaven hook <event> [--agent name]                     editor hook: session-start, pre-tool-use or stop (JSON on stdin)
  agenthaven connect      [client ...] [--list] [--off client]  connect every installed agent app (Claude Desktop,
                                                             Claude Code, Cursor, VS Code, Windsurf, Gemini CLI,
                                                             Codex, LM Studio, Zed), or only the ones named
  agenthaven config       [--agent name] [--workspace name]  print an MCP client config snippet
  agenthaven link <folder> [--workspace name]                share the board as WORKBOARD.md + LOGBOOK.md in a folder,
                                                             so agents without MCP can join by editing a file
  agenthaven unlink       [--workspace name]                 stop sharing the board as files
  agenthaven inbox-human  [on|off] [--workspace name]        let "you:" lines in WORKBOARD.md act as the human (default off)
  agenthaven sync         [--watch] [--workspace name]       apply WORKBOARD.md Inbox commands and rewrite the board
  agenthaven instructions [--workspace name]                 text to paste into AGENTS.md, CLAUDE.md, GEMINI.md, ...
  agenthaven board        [--workspace name]                 print the board as Markdown
  agenthaven status       [--workspace name]                 short summary: goal, counts, who works on what, what waits on a human
  agenthaven repo <path> [--base main]                       human: the git repository this board works on
  agenthaven checks ["<command>" ...] [--workspace name]    list saved checks, or replace them with the commands given
  agenthaven checks --clear [--workspace name]              clear saved checks
  agenthaven radar        [--workspace name]                 files changed on more than one active branch
  agenthaven dream        [--workspace name]                 look back at past mistakes now and propose lessons
  agenthaven dream --prompt                                  print the instructions for a Claude (or other LLM) dreaming agent
  agenthaven task <list|ready|show|search|create|claim|next|progress|check|comment|done|release> [--agent name] [--json]
                                                             work on the board from a shell, no MCP needed (agenthaven task --help)
  agenthaven brief        [--agent name] [--json]            what changed since your last session, what you hold, what is ready
  agenthaven doctor       [--fix] [--json]                   check the workspace and the install; every finding says how to fix it
  agenthaven export       [--format json|jsonl|markdown] [--out file]   back up the board, or print it as Markdown for people
  agenthaven import <file> [--merge|--replace] [--dry-run]   read an export back (validated, Guard applied)
  agenthaven templates    [set <name> ...|remove <name>]     task templates for "task create --template" and create_task
${require('../src/cli-extra').HELP}

Scripts and training jobs can use the HTTP API of "serve" with the header
X-AgentHaven-Agent: <name> (see examples/report_progress.py).

Data is stored in ${defaultDataDir()} (override with AGENTHAVEN_HOME).`;

// `agenthaven <command> --help` (or -h) prints the usage and stops, before the
// command reads or writes anything: people ask for help to learn what a command
// does before they run it (#179). `hook` is left alone, as above.
if (cmd !== 'hook' && !BOARD_COMMANDS.has(cmd) && (has('help') || args.includes('-h'))) {
  console.log(HELP);
  process.exit(0);
}

const store = () => new Store({ workspace });
const linkedDir = (s) => s.getSettings().workboardDir || fail(`workspace "${workspace}" is not linked to a folder; run: agenthaven link <folder>`);
// `status` and `board` only read the board. Without this check a misspelled
// workspace looks exactly like an empty board; commands that may create a
// workspace on purpose keep their current behaviour. `default` is always in
// listWorkspaces(), so a fresh install still shows an empty board (#128).
const requireKnownWorkspace = (name) => {
  const known = Store.listWorkspaces(defaultDataDir());
  if (!known.includes(name)) fail(`no workspace named "${name}"; existing workspaces: ${known.join(', ')}`);
};

// The commands people type, for the "Did you mean" hint on a typo. Keep it in
// step with the switch below; `run-checks` is internal and left out (#209).
const COMMANDS = ['serve', 'mcp', 'tools', 'connect', 'config', 'link', 'unlink', 'inbox-human', 'sync', 'instructions',
  'board', 'status', 'repo', 'checks', 'radar', 'dream', 'hook', 'version', 'help',
  'task', 'brief', 'doctor', 'export', 'import', 'templates',
  ...require('../src/cli-extra').COMMANDS];
// Edit distance where swapping two neighbouring letters counts as one edit, so
// `stauts` is one edit from `status`.
const editDistance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
};
// The closest command, if it is close enough: one edit for short words, two
// for longer ones, so `banana` or `xyz` get no suggestion.
const closestCommand = (typed) => {
  const word = typed.toLowerCase();
  const limit = word.length <= 4 ? 1 : 2;
  let best = null;
  let bestDistance = limit + 1;
  for (const name of COMMANDS) {
    const distance = editDistance(word, name);
    if (distance < bestDistance) { best = name; bestDistance = distance; }
  }
  return best;
};

switch (cmd) {
  case 'mcp':
    require('../src/mcp').serve({ store: store(), agent: flag('agent', process.env.AGENTHAVEN_AGENT), tools: flag('tools', process.env.AGENTHAVEN_TOOLS) });
    break;
  case 'tools': {
    const { PROFILES, TOOLS } = require('../src/mcp');
    const [profile] = positional;
    if (profile === undefined) {
      for (const [name, tools] of Object.entries(PROFILES)) {
        console.log(`${name.padEnd(7)} ${tools.join(', ')}`);
      }
      break;
    }
    if (!Object.hasOwn(PROFILES, profile)) {
      fail(`Unknown tool profile: ${profile}. Use ${Object.keys(PROFILES).join(', ')}.`);
    }
    const descriptions = new Map(TOOLS.map(({ name, description }) => [name, description]));
    for (const name of PROFILES[profile]) {
      console.log(`${name}: ${descriptions.get(name)}`);
    }
    break;
  }
  case 'serve': {
    const portText = String(flag('port', 4777));
    // Only plain digits pass: Number('0x1F90') is 8080, Number('1e1') is 10,
    // and a decimal or a leading sign would silently pick a different port.
    if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
      fail(`--port must be a number from 0 to 65535, got "${portText}"`);
    }
    const port = Number(portText);
    require('../src/server').start({ port, store: store(), onError: (err, ws) => console.error(`[workboard ${ws}] ${err.message}`) })
      .then(({ url }) => console.log(`AgentHaven dashboard: ${url}  (data: ${defaultDataDir()})\nEnjoying AgentHaven? A star on GitHub helps other people find it: https://github.com/laaielichter/AgentHaven`))
      .catch((err) => {
        if (err && err.code === 'EADDRINUSE') {
          const next = port < 65535 ? port + 1 : port - 1;
          fail(`Port ${port} is already in use. AgentHaven may already be running (open http://127.0.0.1:${port}/), or pick another port: agenthaven serve --port ${next}`);
        }
        fail(err.message);
      });
    break;
  }
  case 'connect': {
    const connect = require('../src/connect');
    const entryFor = (agent) => connect.nodeEntryFor(agent, workspace);
    const mark = { connected: '✓ connected', outdated: '↻ outdated', 'not-connected': '○ not connected', plugin: '✓ via plugin', 'broken-config': '! config is not valid JSON', 'not-installed': '· not installed' };
    const list = () => connect.detect({ entryFor }).forEach((c) => console.log(`${c.label.padEnd(20)} ${mark[c.state]}${c.error ? `  ${c.error}` : ''}`));
    const off = flag('off');
    if (has('off') && !off) {
      fail(`usage: agenthaven connect --off <client>\nClients: ${Object.keys(connect.clients()).join(', ')}`);
    }
    if (has('list')) { list(); break; }
    if (off) {
      const all = connect.clients();
      if (!all[off]) fail(`unknown client "${off}"; use one of: ${Object.keys(all).join(', ')}`);
      const c = connect.uninstall(off);
      const prefs = connect.loadPrefs(defaultDataDir());
      connect.savePrefs(defaultDataDir(), { ...prefs, off: [...prefs.off, off] });
      console.log(c.removed ? `Disconnected ${c.label} (${c.file}).` : `${c.label} was not connected (${c.file}); auto-connect will leave it off.`);
      break;
    }
    let results;
    if (positional.length) {
      const all = connect.clients();
      results = positional.map((id) => {
        if (!all[id]) fail(`unknown client "${id}"; use one of: ${Object.keys(all).join(', ')}`);
        try { connect.install(id, entryFor(all[id].agent)); return { label: all[id].label, action: 'connected' }; } catch (err) { return { label: all[id].label, action: 'error', error: err.message }; }
      });
    } else {
      results = connect.autoConnect({ entryFor });
    }
    for (const r of results) console.log(r.action === 'error' ? `! ${r.label}: ${r.error}` : `✓ ${r.label}: ${r.action}`);
    if (!results.length) console.log('Every installed agent app is already connected.');
    else if (results.some((r) => r.action !== 'error')) console.log('\nRestart those apps once to load the AgentHaven tools.');
    console.log('');
    list();
    if (results.some((r) => r.action === 'error')) process.exitCode = 1;
    break;
  }
  case 'config': {
    const agent = flag('agent', 'claude');
    console.log(JSON.stringify({ mcpServers: { agenthaven: {
      command: process.execPath,
      args: [path.resolve(__filename), 'mcp', '--agent', agent, '--workspace', workspace],
    } } }, null, 2));
    break;
  }
  case 'link': {
    const dir = positional[0] || fail('usage: agenthaven link <folder>');
    const wb = require('../src/workboard');
    const s = store();
    const abs = path.resolve(dir);
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) fail(`not a folder: ${abs}`);
    // One folder is one shared board. A second workspace linking the same
    // folder would rewrite WORKBOARD.md for everyone already using it (#269).
    const dataDir = defaultDataDir();
    for (const name of Store.listWorkspaces(dataDir)) {
      if (name === workspace) continue;
      const otherDir = new Store({ dataDir, workspace: name }).getSettings().workboardDir;
      if (otherDir && path.resolve(otherDir) === abs) {
        fail(`folder ${abs} is already shared by workspace "${name}"; run "agenthaven unlink --workspace ${name}" first`);
      }
    }
    s.setSettings({ workboardDir: abs, workboardResults: [] });
    const r = wb.syncOnce(s, abs);
    console.log(`Linked workspace "${workspace}" to ${r.file}\nKeep "agenthaven serve" or the desktop app running to sync automatically, or run "agenthaven sync --watch".\n\nAdd this to AGENTS.md / CLAUDE.md / GEMINI.md so every agent knows:\n\n${wb.agentInstructions(abs)}`);
    break;
  }
  case 'unlink': {
    requireKnownWorkspace(workspace);
    const s = store();
    if (!s.getSettings().workboardDir) {
      console.log(`Workspace "${workspace}" is not linked to a folder.`);
      break;
    }
    s.setSettings({ workboardDir: null });
    console.log(`Workspace "${workspace}" is no longer shared as files.`);
    break;
  }
  case 'inbox-human': {
    // Run by the person at the keyboard: whether "you:" lines in WORKBOARD.md act as the human.
    requireKnownWorkspace(workspace);
    const s = store();
    const want = (positional[0] || '').toLowerCase();
    if (want && !['on', 'off'].includes(want)) fail('usage: agenthaven inbox-human [on|off]');
    if (want) s.setInboxHuman({ actor: 'you', on: want === 'on' });
    const on = s.getSettings().inboxHuman === true;
    console.log(on
      ? `"you:" lines in the WORKBOARD.md of workspace "${workspace}" act as the human. Everyone who can write that file can type "you:"; switch it off with "agenthaven inbox-human off".`
      : `"you:" lines in the WORKBOARD.md of workspace "${workspace}" do not act as the human (the default). Switch it on with "agenthaven inbox-human on".`);
    break;
  }
  case 'sync': {
    requireKnownWorkspace(workspace);
    const wb = require('../src/workboard');
    const s = store();
    const dir = linkedDir(s);
    if (!has('watch')) {
      const r = wb.syncOnce(s, dir);
      console.log(`${r.applied} command(s) applied, ${r.logged} logbook line(s) → ${r.file}`);
      for (const x of r.results) console.log(`${x.ok ? '✓' : '✗'} ${x.line} — ${x.message}`);
      break;
    }
    console.log(`Watching ${path.join(dir, wb.BOARD)} (Ctrl+C to stop)`);
    const w = wb.watch(s, dir, { onSync: (r) => r.results.forEach((x) => console.log(`${x.ok ? '✓' : '✗'} ${x.line} — ${x.message}`)), onError: (err) => console.error(err.message) });
    process.on('SIGINT', () => { w.stop(); process.exit(0); });
    setInterval(() => {}, 1 << 30);
    break;
  }
  case 'instructions': {
    requireKnownWorkspace(workspace);
    console.log(require('../src/workboard').agentInstructions(linkedDir(store())));
    break;
  }
  case 'board': {
    const s = store(); // validates the workspace name before anything else
    requireKnownWorkspace(workspace);
    console.log(require('../src/workboard').renderBoard(s));
    break;
  }
  case 'status': {
    const s = store();
    requireKnownWorkspace(workspace);
    const st = s.stats();
    const c = st.counts;
    const lines = [];
    if (st.goal) lines.push(`Goal: ${st.goal.text}${st.goal.doneWhen ? ` (done when: ${st.goal.doneWhen})` : ''}`);
    lines.push(`Board: ${c.todo} to do, ${c.doing} doing, ${c.blocked} blocked, ${c.review} in review, ${c.done} done.`);
    if (!st.total) lines.push('The board is empty.');
    else if (st.complete) lines.push('Every task is done.');
    const working = s.listAgents().filter((a) => a.tasks.length)
      .map((a) => `${a.name} → ${a.tasks.map((t) => `"${t.title}" (${t.status})`).join(', ')}`);
    lines.push(working.length ? `Working:\n  ${working.join('\n  ')}` : 'Nobody holds a task.');
    const waiting = [];
    for (const t of s.listTasks()) {
      if (t.status === 'done') continue;
      for (const q of t.questions) if (!q.answer && q.to === 'humans') waiting.push(`❓ ${t.id} "${t.title}" — question to humans: ${q.text}`);
      if (t.escalated) waiting.push(`⚠ ${t.id} "${t.title}" — escalated: ${t.escalated.reason}`);
      if (t.status === 'review') waiting.push(`⏳ ${t.id} "${t.title}" — ${t.reviewer ? `in review with ${t.reviewer}` : 'in review, waiting for a reviewer'}`);
    }
    lines.push(waiting.length ? `Waiting on a human:\n  ${waiting.join('\n  ')}` : 'Nothing waits on a human.');
    console.log(lines.join('\n'));
    break;
  }
  case 'repo': {
    const r = require('../src/git').setRepo(store(), { actor: 'you', dir: path.resolve(positional[0] || fail('usage: agenthaven repo <path>')), base: flag('base') });
    console.log(`Repository: ${r.path} (base ${r.base})`);
    break;
  }
  case 'checks': {
    const clear = has('clear');
    if (clear && args.length !== (flag('workspace') ? 3 : 1)) fail('usage: agenthaven checks --clear [--workspace name]');
    const { settingsOf, setChecks } = require('../src/checks');
    const s = store();
    const list = positional.map((command, i) => ({ name: positional.length > 1 ? `check ${i + 1}` : 'checks', command }));
    const { checks } = clear || list.length ? setChecks(s, { actor: 'you', checks: list }) : settingsOf(s);
    console.log(checks.length ? checks.map((c) => `- ${c.name}: ${c.command}`).join('\n') : 'No checks.');
    break;
  }
  case 'radar':
    requireKnownWorkspace(workspace);
    console.log(JSON.stringify(require('../src/git').radar(store()), null, 2));
    break;
  case 'run-checks': // started by AgentHaven itself in the background
    require('../src/checks').runReceipt(store(), positional[0], positional[1]).catch((err) => fail(err.message));
    break;
  case 'dream': {
    const dreams = require('../src/dream');
    if (has('prompt')) { console.log(dreams.CLAUDE_DREAMER); break; }
    requireKnownWorkspace(workspace);
    const d = dreams.dream(store());
    console.log(d.summary);
    for (const p of d.proposals) console.log(`- [${p.status}] ${p.kind}: ${p.title}`);
    if (d.proposals.some((p) => p.status === 'proposed')) console.log('\nReview them in the dashboard (Dreams), or turn on auto-apply there.');
    break;
  }
  case '--version': case '-v': case 'version':
    console.log(require('../package.json').version);
    break;
  case 'hook': // called by editor hooks (the Claude Code plugin); reads JSON on stdin
    require('../src/hooks').run(positional[0], { store, agent: flag('agent', process.env.AGENTHAVEN_AGENT || 'claude-code'), explicitAgent: flag('agent', process.env.AGENTHAVEN_AGENT), workspace })
      .then((code) => { process.exitCode = code; });
    break;
  case 'task': case 'brief': case 'doctor': case 'export': case 'import': case 'templates':
    process.exitCode = require('../src/cli').run(cmd, rawArgs);
    break;
  // Reservations, stale work, archive, links, policy, webhooks and landing (src/cli-extra.js); all print JSON.
  case 'reserve': case 'release': case 'reservations': case 'stale': case 'archive': case 'restore': case 'relate': case 'policy': case 'dod': case 'webhooks': case 'land':
    Promise.resolve().then(() => require('../src/cli-extra').run(cmd, positional, { store, agent: flag('agent', process.env.AGENTHAVEN_AGENT) }))
      .then((out) => { console.log(JSON.stringify(out, null, 2)); if (out && out.ok === false) process.exitCode = 1; }, report);
    break;
  case 'help': case '--help': case '-h':
    console.log(HELP);
    break;
  default: {
    const suggestion = closestCommand(cmd);
    console.error(`Unknown command "${cmd}".${suggestion ? ` Did you mean "${suggestion}"?` : ''}`);
    console.error('Run "agenthaven --help" for all commands.');
    process.exit(1);
  }
}
