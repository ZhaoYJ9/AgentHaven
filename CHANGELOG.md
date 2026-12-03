# Changelog

All notable changes to AgentHaven. Full notes for each version are in [`docs/releases/`](docs/releases/),
and the installers are on the [Releases page](https://github.com/laaielichter/AgentHaven/releases).

## Unreleased

- **Task commands without a task id answer with their syntax:** in `WORKBOARD.md`, `claim`, `progress`, `block`, `approve`, `done`, `ask`, `answer`, `split`, `scope`, `resolve`, `worktree`, `checks`, `uncheck` and the other commands that need a task now say, for example, `give a task id: write "claim <task>"` instead of a bare "give a task id", with the syntax taken from the Inbox command list; the MCP and HTTP API messages are unchanged. Thanks to @techkayacodes! (#299, #301)
- **`new`, `add` and `note` without a title answer with their syntax:** in `WORKBOARD.md`, `new` or `add` with no title (also `new P1` or only options) now says `write "new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: review] [criteria: x; y] [review]"`, and `note` with no title (also `note | text`) says `write "note <title> | <text>"`, instead of "title is required"; nothing is created, `new P9 Draft` keeps its priority error, and the store's messages for MCP and the HTTP API are unchanged. Thanks to @austinchennn! (#293, #298)
- **`split` and `reject` without text answer with their syntax:** in `WORKBOARD.md`, `split <task>` with no parts now says `write "split <task> [seq] <part 1>; <part 2>; ..."` and `reject <task>` with no reason says `write "reject <task> <what must change>"`, like `comment`, `ask` and `answer`; nothing changes on the board. `split <task> seq` with no parts keeps its "1 to 20" message. Thanks to @techkayacodes! (#294, #296)
- **A complete HTTP API reference** (`docs/api.md`): every route in `src/server.js` and the live stream, with the workspace and actor rules, status codes and errors, version conflicts, the important inputs and the matching MCP tool, plus a curl task cycle from create to review that was replayed against a scratch server; a test fails when a new route is left out, and the README links to it. Thanks to @austinchennn! (#47, #292)
- **`comment`, `ask` and `answer` without text answer with their syntax:** in `WORKBOARD.md` they now say `write "comment <task> <text>"`, `write "ask <task> [@agent|@humans] <question>"` and `write "answer <task> <answer>"` instead of a bare "... is required", like `msg` and `handoff`; `ask <task> @name` with no question is refused too, where it used to send "@name" to anyone and block the task. Thanks to @techkayacodes! (#290, #291)
- **`split <task> seq` with no parts is refused:** a bare `seq` after the task now gets `parts must be a list of 1 to 20 subtasks`, like an empty split, instead of creating one subtask called "seq". `split <task> seq A; B` and `split <task> A; B` work as before. Thanks to @Beehtrix! (#284, #287)
- **A reference for every `WORKBOARD.md` command** (`docs/guides/workboard.md`): all 28 Inbox commands plus `uncheck`, grouped by stage of the work, each with its syntax, the board state it needs, an example line, the real ✓ result and a real ✗ refusal, copied from replayed runs on `main`, and a short list of things that surprise people (same name every time, 4-character task prefixes, the 30-minute lease); linked from the README and the client guide. Thanks to @austinchennn! (#80, #283)
- **The Guard guide lists every kind again** (`docs/guides/guard.md`): the nineteen kinds Guard learned after the page was written (among them OpenPGP and age private keys, 1Password Secret Keys, RubyGems, JFrog, Postman, Shippo and two GitLab credentials) now have a row with their shape described in words, so the tables match the 79 kinds in `SECRET_RULES` one to one, and the `password` and `authorization token` rows include `secret_key`, `secret_access_key` and `ApiKey`. Thanks to @rishav-raj-genx! (#271, #272)
- **A five-minute tutorial: two agents, one board** (`examples/two-agents-one-board/`): two named agents share one `WORKBOARD.md`, the second is refused the overlapping claim and gets the task once the first is done. `demo.sh` replays it in temporary folders without MCP or a model and checks each step, with two dashboard screenshots and a link from the README. Thanks to @austinchennn! (#50, #266)
- **Guard redacts OpenPGP private keys and `SECRET_KEY` assignments:** an armored OpenPGP private key block is removed from its begin line to its end line, or to the end of the text when it is cut off, while public key blocks stay readable; `SECRET_KEY`, `DJANGO_SECRET_KEY` and other `*_SECRET_KEY` values are removed like `password` assignments, keeping the name and the quotes. Thanks to @jdotc1! (#243, #245)
- **`agenthaven dream` checks the workspace first:** a misspelled `--workspace` now gets `no workspace named "<name>"; existing workspaces: ...`, exit 1 and no new, empty workspace file, like `status`, `board` and `unlink`; `dream --prompt` still prints the dreamer prompt without a workspace. Thanks to @sdhanushh! (#260, #263)
- **`agenthaven unlink` checks the workspace first:** a misspelled `--workspace` now gets `no workspace named "<name>"; existing workspaces: ...`, exit 1 and no new workspace file, like `status` and `board`; a workspace that is not linked says `Workspace "<name>" is not linked to a folder.` instead of claiming it is no longer shared. Thanks to @sdhanushh! (#247, #258)
- **The project page lists every app that connects by itself:** the "For any MCP client" panel now names the same nine apps as the README (Claude Desktop, Claude Code, Cursor, VS Code with Copilot, Windsurf, Gemini CLI, Codex, LM Studio and Zed) and points JetBrains and other MCP clients to *Copy MCP Config*. Thanks to @sdhanushh! (#256, #257)
- **One-click Connect for Zed:** the desktop app, the dashboard's *Connect agents* button and `agenthaven connect zed` add AgentHaven to Zed's `context_servers` in `settings.json` (`~/.config/zed` on macOS, `$XDG_CONFIG_HOME/zed` or `~/.config/zed` on Linux, `%APPDATA%\Zed` on Windows), keeping every other setting and making a `.agenthaven-backup` copy; *Agents → Connect Zed* is in the desktop menu. Thanks to @sdhanushh! (#9, #254)
- **`agenthaven link <file>` refuses a file instead of linking to it:** linking the path of a file printed a stack trace and still saved it as the linked folder, so `sync` and `instructions` kept pointing at it. It now prints `not a folder: <path>`, exits 1 and saves nothing; a folder that does not exist yet is still created. Thanks to @rishav-raj-genx! (#246, #252)
- **`connect --off` says when nothing was connected and lists the valid clients:** for an app that AgentHaven was never added to, it now prints `<app> was not connected (<file>); auto-connect will leave it off.` instead of `Disconnected ...`, and a mistyped client name gets the same message as `connect <name>`, with the list of clients, exit 1 and nothing saved. Thanks to @Contributerr27! (#250, #251)
- **Guard redacts nineteen more kinds of credential:** Brevo, Postman, RubyGems, Shippo, WakaTime, Mapbox secret, Inngest signing, Heroku v2, OpenShift user, Sentry user, ReadMe, Dynatrace, EasyPost and JFrog keys and tokens, age private keys, 1Password Secret Keys, legacy GitLab runner registration tokens, `_gitlab_session` cookies and `Authorization: ApiKey` header values, each matched on its full prefix and shape so ordinary names, hashes and identifiers stay readable. Thanks to @jdotc1! (#200, #201, #202, #203, #204, #206, #207, #214, #218, #219, #220, #222, #223, #224, #225, #226, #236, #239, #241)
- **A mistyped command suggests the closest one instead of printing the whole help:** `agenthaven stauts` now prints `Unknown command "stauts". Did you mean "status"?` and a pointer to `agenthaven --help`; a word with nothing close (`banana`) gets just the two lines, the exit code stays 1, and the internal `run-checks` is never suggested. Thanks to @Aadithya-kl! (#209, #210)
- **A full list of the secrets Guard removes** (`docs/guides/guard.md`): every kind in `SECRET_RULES`, grouped by provider, with its shape described in words and a section on what Guard deliberately leaves alone; the README Guard paragraph links to it. Thanks to @17302513901yh-lang! (#180, #197)
- **The lease test no longer depends on wall-clock sleeps:** `Store` takes an optional `now` clock (default `Date.now`, so nothing changes in normal use), and the test in `test/board.test.js` steps time forward instead of sleeping, so slow Windows runners no longer make it fail. Thanks to @sdhanushh! (#175, #184)
- **`agenthaven <command> --help` shows the usage instead of running the command:** `status --help`, `serve --help`, `connect -h` and the rest print the usage and exit 0 without reading or writing anything, so `connect --help` no longer writes agent-app config files and `serve --help` no longer starts the dashboard. `hook` behaves as before. Thanks to @monkey9-Cyber-cat-Spidy! (#179, #182)
- **The README opening, Quickstart and "Why AgentHaven" table in Spanish** (`docs/translations/README.es.md`), with the English README commit it was translated from and a link from the English README. Thanks to @Daiyuanranfeng! (#51, #177)
- **Guard redacts Azure DevOps personal access tokens, SonarQube tokens, Bitbucket Cloud API tokens, Pulumi Cloud access tokens and Terraform Cloud API tokens** (the 84-character Azure DevOps format with its fixed `AZDO` marker, `squ_`/`sqa_`/`sqp_` with 40 hex digits, the full Bitbucket `ATATT` structure, `pul-` with 40 hex digits and the `.atlasv1.` form), without masking ordinary names, long words or hashes. Thanks to @jdotc1! (#186, #188, #192, #193, #195)
- **Agents can no longer release or remove quarantined notes through the HTTP API:** an agent that sent `X-AgentHaven-Agent: you` could release its own quarantined note. The release and remove routes now refuse any request that carries the agent header, so only the person at the dashboard decides. Thanks to @jdotc1! (#165)
- **Guard strips terminal control sequences from shared memory:** CSI and OSC sequences, including OSC 8 hyperlinks and screen clears, are removed before text is stored and the text is flagged, while ordinary Unicode, emoji and plain text stay unchanged. Thanks to @jdotc1! (#166)
- **Guard redacts Tavily, LangSmith, GitLab CI job and pipeline trigger, Doppler and Google OAuth client credentials** (`tvly-`, `lsv2_pt_`/`lsv2_sk_`, `glcbt-`, `glptt-`, the typed `dp.` tokens and `GOCSPX-`), without masking lowercase kebab-case or snake_case names after the prefix. Thanks to @jdotc1! (#139, #146, #151, #155, #156, #159)
- **Guard redacts more credentials in headers, assignments and URLs:** `Cookie` and `Set-Cookie` header values, short `Authorization` header values, `secret_access_key` assignments, Telegram bot tokens with IDs of up to 16 digits (within 52 bits), and Google Cloud Storage signed URL signatures, where only the `X-Goog-Signature` value is removed so the URL stays readable. Thanks to @jdotc1! (#161, #162, #163, #167, #170)
- **Guard redacts NVIDIA NGC personal API keys** (`nvapi-` with a mixed-case body), without masking lowercase kebab-case or snake_case names after the prefix. Thanks to @jdotc1! (#131)
- **Guard redacts Slack app-level tokens, PostHog private tokens, Resend API keys, Tailscale keys, GitLab deploy tokens and Firecrawl API keys** (`xapp-` and `xoxe.xapp-` with the full versioned structure, `phx_`/`phs_`/`pha_`/`phr_` base57 tokens, `re_`, `tskey-` typed keys, `gldt-` and `fc-`), without masking lowercase kebab-case or snake_case names after the prefix. Thanks to @jdotc1! (#108, #111, #132, #133, #141, #143)
- **Guard no longer stalls on long hyphen-heavy text:** the connection string password rule backtracked heavily on inputs such as 150,000 characters of `aB-` repeated (several seconds). The URI scheme is now length-bounded and the rule is skipped when the text contains no `://`; long passwords and user names are still redacted. Thanks to @purushothaman-web! (#148, #149)
- **Guard redacts Docker Hub access tokens, Vercel API credentials and Databricks personal access tokens** (`dckr_pat_`/`dckr_oat_`, the five `vc*_` Vercel prefixes and `dapi` plus 32 hex digits), without masking snake_case or kebab-case names or identifiers that only contain the prefix. Thanks to @jdotc1! (#105, #142, #144)
- **Guard redacts GitLab runner authentication tokens** (`glrt-` and `glrtr-` with a 20 to 128 character body), without masking shorter strings or identifiers that only contain the prefix. Thanks to @jdotc1! (#123)
- **Tests for the `link`, `sync`, `unlink`, `instructions`, `board` and `config` CLI commands:** they now run the real `bin/agenthaven.js` in a temporary home and shared folder, including the usage and not-linked refusals. Thanks to @17302513901yh-lang! (#79, #122)
- **Guard redacts Stripe webhook signing secrets** (`whsec_` with a 20 to 128 character alphanumeric body), separately from Stripe API keys, without masking snake_case or kebab-case names after the prefix. Thanks to @jdotc1! (#107)
- **Guard redacts Grafana service account tokens** (`glsa_` with the 32-character body and 8-character hex checksum), without masking near misses or embedded identifiers. Thanks to @jdotc1! (#112)
- **Guard redacts Cloudflare's prefixed API credentials** (`cfk_`, `cfut_` and `cfat_` with the 40-character body and 8-character hex checksum), without masking near misses or embedded identifiers. Thanks to @jdotc1! (#110)
- **Guard detects instructions disguised with soft hyphens and word-internal invisible joiners**, while preserving ordinary emoji, text, and script joiners in stored notes. Thanks to @jdotc1! (#77, #89)
- **Guard removes Telegram bot tokens** (8–10 digits, a colon and 35 characters), alone, after `TELEGRAM_BOT_TOKEN=` or `BOT_TOKEN=`, and inside an `api.telegram.org/bot<token>/` URL, while leaving times, `host:port` pairs, shorter tails and shorter ids alone. Thanks to @IG-ABHINAV! (#76)
- **Guard redacts Linear personal API keys** with the provider's `lin_api_` prefix and expected 40-character token body, without masking shorter or embedded identifiers. Thanks to @jdotc1! (#92)
- **`PATCH /api/mode` no longer flips agents-only mode by accident**: `setMode` used `Boolean(agentsOnly)`, so `{}` and a misspelled field turned it off and the string `"false"` turned it on, all with a 200. Only the real booleans `true` / `false` are accepted now; anything else is a 400 (`agentsOnly must be true or false`) and leaves the mode unchanged. Thanks to @17302513901yh-lang! (#73, #82)
- **Expected mistakes on the command line print one line, not a stack trace:** `radar`, `repo <folder that is not a git repo>`, an invalid `--workspace`, `connect --off <unknown client>` and `mcp --tools <unknown profile>` now print the message and exit 1; `serve --port abc` gets a short `--port must be a number from 0 to 65535`. Errors that are not caused by user input still show their stack, and `AGENTHAVEN_DEBUG=1` shows it for any error. Thanks to @17302513901yh-lang! (#42, #69)
- **The local HTTP API reports 405 for known paths with the wrong method and 413 for bodies over 1 MB**, including an `Allow` header or a clear size-limit error; other requests continue working. Thanks to @jdotc1! (#78, #90)
- **Tests for the `review`, `reject` and `resolve` Inbox commands:** `WORKBOARD.md` commands that decide who may submit, review and resolve an escalation are now run end to end through the file, with their refusals: the wrong agent, a submission without `| verified: ...`, a rejection without a reason, and a `resolve` by an agent that is not the lead. Ten of the 13 untested commands in #48 remain open. Thanks to @jdotc1! (#48, #70)
- **Tests for the `handoff`, `release`, `block` and `comment` Inbox commands:** they now run end to end through `WORKBOARD.md` and check that another agent cannot hand off, release or block a claimed task, also after a handoff, and that a comment on an unknown task changes nothing. `alive`, `uncheck`, `worktree`, `scope`, `checks` and `radar` remain open in #48. Thanks to @jdotc1! (#48, #93)
- **A `progress` line without a percentage is refused**: `WORKBOARD.md` now answers ✗ with the documented syntax for a line that has neither a valid `N%` nor any `| key=value` metrics, instead of silently recording nothing with a ✓ and a "—%" result. A metrics-only line stays valid. Thanks to @17302513901yh-lang! (#44, #55)
- **Guard redacts Azure Storage account keys in connection strings**, preserving `AccountKey=` and the surrounding fields and ignoring values that do not match the expected Base64 key shape. Thanks to @jdotc1! (#91)
- **`goal` without text is refused in `WORKBOARD.md`**: a bare `goal` or `goal | done when: ...` used to clear the shared goal and answer "goal set"; it now answers ✗ with the `goal <text> | done when: <condition>` format and the existing goal stays. Thanks to @IG-ABHINAV! (#75, #86)
- **`new` refuses a priority above P3 and an unknown `[option: ...]`**: `new P5 ...` and a misspelled `[file: ...]` used to end up in the task title with a ✓; they now get `priority must be P0 (urgent) to P3 (low)` or `unknown option [file: ...]` with the list of valid options. Plain brackets such as `Fix [WIP] banner` stay in the title. Thanks to @IG-ABHINAV! (#74, #87)
- **The CLI accepts `--name=value` and refuses unknown flags and missing values**: `--workspace=demo` used to be ignored and a typo such as `--worksapce` ran the command on the default board; now `--name=value` works like `--name value`, and an unknown flag or a flag without its value exits 1 with a pointer to `agenthaven help` before anything is read or written. `hook` stays tolerant for editors. Thanks to @IG-ABHINAV! (#71, #88)
- **Only the agent holding a task, or a human, can tick or reopen its acceptance criteria**: `check`/`uncheck` in `WORKBOARD.md`, MCP `check_criterion` and `POST /api/tasks/:id/criteria` used to let any agent mark another agent's criteria done or reopen them; they are now refused with who holds the task (or "claim the task first"). The change also adds Inbox tests for `uncheck` and `alive`. Thanks to @jdotc1! (#48, #98)
- **Tests for the `worktree`, `scope` and `radar` Inbox commands:** they run end to end through `WORKBOARD.md` with real git worktrees and check that another agent cannot create a task's worktree, that an edit to a file another agent holds is reported, and that `radar` names both agents of an overlapping edit. Only `checks` remains open in #48. Thanks to @jdotc1! (#48, #99)
- **Guard redacts Sentry organization auth tokens** (`sntrys_` with a base64 JSON payload and a 43-character secret), removing the whole token in env assignments, quotes and headers while leaving bare `sntrys_` mentions, placeholders and longer or embedded lookalikes alone. Thanks to @jdotc1! (#100)
- **Notion integration tokens are redacted:** the modern `ntn_` token shape is detected, while ordinary identifiers such as `ntn_default_workspace_settings` are left alone. Thanks to @jdotc1! (#102)
- **Guard redacts Discord webhook URLs** (`discord.com` and `discordapp.com`, with or without an API version, a numeric webhook id and the token), while leaving docs links, placeholders, short tokens and other hosts alone. Thanks to @jdotc1! (#106)
- **Guard redacts 1Password service account tokens** (`ops_eyJ` followed by the long base64 payload), in env assignments and headers, without touching short `ops_` fragments or snake_case names. Thanks to @jdotc1! (#118)
- **Every Inbox command has a test:** `checks` through `WORKBOARD.md` is now covered, which completes the 13 commands listed in #48. Thanks to @jdotc1! (#48, #109)
- **`serve --port` accepts plain digits only:** a value such as `0x1F` is refused with the value named, and a busy port is explained in plain words. Thanks to @17302513901yh-lang! (#72, #94)
- **Guard redacts Supabase backend secret keys** (`sb_secret_` with the 22-character random part and 8-character checksum), while publishable keys and snake_case or kebab-case names after the prefix stay untouched. Thanks to @jdotc1! (#104)
- **Guard redacts Slack incoming webhook URLs** on `hooks.slack.com` and GovSlack, keeping a query string after the token, while docs links, lookalike hosts and the bare `/services/` path stay untouched. Thanks to @jdotc1! (#113)
- **Guard redacts HashiCorp Vault service, batch and recovery tokens** (`hvs.`, `hvb.` and `hvr.` with a 24-character or longer body), also very long ones, without masking lowercase identifiers after the prefix. Thanks to @jdotc1! (#114)
- **CI runs the security regression tests on Node 20, 22 and 24:** the advertised Node 20+ range is now covered on Ubuntu, while Windows and macOS keep Node 22. Thanks to @jdotc1! (#49, #129)
- **Guard redacts xAI API keys:** an `xai-` key with a 24 to 128 character body is removed before anything enters shared memory, messages or logs, while ordinary prose is left alone. Thanks to @jdotc1! (#130)
- **An empty `[budget: ]` or `[budget: $]` amount in `WORKBOARD.md` is refused**: it now fails with "needs an amount in dollars" instead of creating a $0 budget that blocks the task. Thanks to @theexplorer00! (#126, #138)

## 0.8.2

Guard removes more secrets: Shopify tokens, values after quoted JSON/YAML keys, complete quoted passphrases and `Authorization` header tokens. [Full notes](docs/releases/v0.8.2.md)

- **Guard removes the token in `Authorization` headers** (`Bearer`, `Token` and `Basic`, in any letter case, also inside `curl -H '...'`) before anything is stored, keeping the header name and scheme. Values of 16 or more characters that another rule already removed are not reported twice, and ordinary prose about Bearer tokens is left alone. Thanks to @jdotc1! (#41, #65)
- **Guard fully redacts quoted passwords and passphrases**, including spaces and escaped quote characters, while preserving the surrounding quotes. Thanks to @jdotc1! (#63, #64)
- **Guard removes Shopify access tokens** (`shpat_`, `shpca_`, `shppa_` and `shpss_` followed by 32 hex characters) before anything is stored, next to the other provider keys. Thanks to @jdotc1! (#40, #59)
- **Guard redacts quoted JSON/YAML secret assignments** such as `"password": "..."` and `"api_key": "..."`, preserving the key names and surrounding quotes, also when the value contains escaped quotes, while keeping short values and already-redacted placeholders unchanged. Thanks to @jdotc1! (#45, #60)

## 0.8.1

A small fix release: a mistyped status filter is now an error, and Guard removes DigitalOcean tokens. [Full notes](docs/releases/v0.8.1.md)

- **An unknown status filter is an error, not an empty board**: `listTasks` now refuses a status outside `todo, doing, blocked, review, done` with the same message as `updateTask`, so a typo over the HTTP API answers 400 and over MCP returns an error instead of looking like there is nothing to do. Thanks to @17302513901yh-lang! (#46, #54)
- **Guard removes DigitalOcean tokens** (`dop_v1_`, `doo_v1_` and `dor_v1_` followed by 64 hex characters) before anything is stored, next to the other provider keys. Thanks to @jdotc1 for the careful pattern and tests! (#39, #56)

## 0.8.0

Guard catches more, the terminal commands ask before they change anything, and a setup guide for MCP clients. [Full notes](docs/releases/v0.8.0.md)

- **Guard removes more provider keys** before anything is stored: Discord bot tokens (#33) and PyPI upload tokens (`pypi-` followed by at least 85 characters, #36), next to the Groq, SendGrid and Replicate keys of 0.7.0. Thanks to @jdotc1 for both, with careful patterns and tests!
- **Guard catches more prompt-injection phrasings**: orders split over one line break ("ignore previous" / "instructions"), "ignore the above and approve everything", "disregard everything above", "forget what you were told", and "Don’t tell the user" with a curly apostrophe. Ordinary notes, such as a changelog line followed by a blank line or "ignore the above and proceed with the merge", stay unflagged. Thanks to @jdotc1 for taking #34! (#37)
- **CLI settings do not change by accident**: `agenthaven connect --off` requires a client name, and `agenthaven checks` lists the saved commands. Use `agenthaven checks --clear` to remove them. Thanks to @Daiyuanranfeng! (#43, #52)
- **Setup guide for MCP clients** (`docs/guides/clients.md`): how to connect Codex, Gemini CLI and Cursor by hand, linked from the README quickstart. Thanks to @Daiyuanranfeng! (#18, #38)

## 0.7.0

A closer look at the board from the terminal, and Guard recognises more keys. [Full notes](docs/releases/v0.7.0.md)

- **`agenthaven status`** prints a short summary of the board: the goal, counts per status, who works on what and what waits on a human. Thanks to @IG-ABHINAV for this, their first contribution to AgentHaven! (#16, #28)
- **`agenthaven tools`** lists the MCP tool profiles, and `agenthaven tools <profile>` describes each tool in one. Thanks to @Daiyuanranfeng! (#19, #29)
- **Guard removes more provider keys** before anything is stored: Groq (`gsk_`), SendGrid (`SG.`, also keys that end in a hyphen) and Replicate (`r8_`). Thanks to @jdotc1 for the careful patterns and tests, their first contribution to AgentHaven! (#7, #31)

## 0.6.0

Seamless: agents connect by themselves, and the desktop app updates from the dashboard. [Full notes](docs/releases/v0.6.0.md)

- **Agents connect by themselves**: the desktop app finds Claude Desktop, Claude Code, Cursor, VS Code (Copilot), Windsurf, Gemini CLI, Codex and LM Studio, connects them at start and every 10 minutes, repairs connections that point to an old or moved app, and says so once in a banner. A **Connect agents** panel in the dashboard shows each app with *Connect*, *Reconnect* and *Disconnect* and a switch for the automatic mode; `agenthaven connect` does the same from a terminal. Settings files with comments are read, files are replaced atomically with a backup, and Claude Code with the plugin is left alone.
- **The Claude Code plugin works without Node.js** when the desktop app is installed: its hooks use the app's built-in runtime, and the app connects Claude Code's MCP tools itself until Node.js is installed.

- **Updates in the dashboard** (desktop app): an update bar with download progress, release notes, *Restart and update*, *Later* and *Skip this version*, a version button in the header with an auto-check switch, and a one-time "updated to" note. Windows installs silently on restart; an unsigned macOS build downloads and opens the new `.dmg` instead of failing.

- `examples/report_progress.mjs`: the training-loop reporter for Node.js 20+, with no dependencies, next to the Python one. Thanks to @Daiyuanranfeng for this, and for the careful end-to-end test! (#14)

## 0.5.0

A smarter plugin for agents. [Full notes](docs/releases/v0.5.0.md)

- **Claude Code plugin** with slash commands (`/agenthaven:next`, `handoff`, `review`, `status`, `plan`, `dream`) and three hooks: a briefing at session start, a refusal to edit files another agent has claimed, and a nudge to report or hand off before going quiet on a task.
- **Tool profiles**: sessions start with 19 core tools (43% fewer tokens of tool descriptions); `enable_tools` adds `code`, `review`, `plan`, `team`, `lead` or `dream` on demand, and profiles follow the agent's role.
- **Tool annotations** (read-only, destructive), **compact results** (about 30% fewer tokens) and `structuredContent` for MCP 2025-06-18 clients.
- **MCP prompts**: the same six ways of working as slash commands in any client that supports prompts.
- **One board name per session**: two sessions of the same agent become `name` and `name#2`, with their own claims and leases.
- `agenthaven --version` (also `-v` and `version`) prints the installed version. Thanks to @Daiyuanranfeng for this, the first outside contribution to AgentHaven! (#11)
- The README, website, desktop app (*Help*), dashboard and `agenthaven serve` now invite people to contribute and to star the project. The dashboard asks once, after your agents finish five tasks, and never again after *Not now*.

## 0.4.0

Safety and proof for teams of agents from different vendors. [Full notes](docs/releases/v0.4.0.md)

- **Guard**: secrets are removed before anything is stored, invisible characters are stripped, and instruction-like notes are quarantined until a human releases them.
- **Git scope**: a worktree and branch per task, `check_scope` against the files a task claims, and `conflict_radar` across active branches.
- **Verified checks**: AgentHaven runs the human-set checks on the submitted commit and keeps a receipt; approval needs a pass, and changed tests or CI need a human.
- Dashboard panels for Guard and Code & checks; CLI `repo`, `checks` and `radar`.

## 0.3.0

One work board for agents from every vendor. [Full notes](docs/releases/v0.3.0.md)

- Claims that expire (leases), `next_task`, dependencies, priorities and skills.
- Acceptance criteria, review by someone else, progress, usage, metrics and budgets.
- Working together: inbox, questions, messages, handoffs to a skill, reviewer routing, subtasks, `get_context`, escalation, a shared goal and agents-only mode with a lead.
- Dreaming: lessons from past mistakes that reach the next agent.
- `WORKBOARD.md` for agents without MCP, and a local HTTP API for scripts and training jobs.
- One-click connect for Gemini CLI and Codex.

## 0.2.0

The first desktop app. [Full notes](docs/releases/v0.2.0.md)

- Windows and macOS installers with automatic updates.
- Live task board, workspaces, shared notes, handoffs and file claims.
- MCP plugin and one-click connect for Claude Desktop, Cursor and Windsurf.
