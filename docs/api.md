# HTTP API reference

The local HTTP API lets scripts and agents use the same Store rules as MCP and
WORKBOARD.md. Start it with `npm run serve`; the default base URL is
`http://127.0.0.1:4777`. This reference describes `src/server.js`; the matching
[MCP tools](../src/mcp.js) provide their input schemas and descriptions.

## Conventions

- Select a workspace with `?workspace=name` on **each** request. Without it the
  normal server uses `default`. Workspace data is separate; connection preferences
  and the list of workspaces are shared across the application home.
- Send `X-AgentHaven-Agent: worker` to act as that agent. Names are 1–100 ASCII
  letters, digits, `_`, `.`, `-` or `@`. Omitting the header acts as the dashboard
  human (`you` by default). Even a header containing `you` is still an agent
  request for the connection/quarantine HTTP guards. This is a local actor selector,
  not authentication for an internet-facing service.
- Bodies are JSON objects; send `Content-Type: application/json` for nonempty
  POST/PUT/PATCH bodies. The limit is 1 MB. GET filters use query parameters.
  POST success normally returns **201**, other route success **200**. SSE is
  different. Unsupported methods on a known path return **405** with `Allow`.
- Read a task's `version` before PATCH or DELETE. PATCH takes `version` in its
  body; DELETE uses `?version=N` (or `&version=N` after a workspace query).
  On **409**, inspect `current` when present, reread and reconsider the change.
  Other operations can also return 409 for ownership, dependencies or review rules;
  do not blindly retry a refused action.
- Store errors normally return `{ "error": "message", "code": "CONFLICT",
  "current": { ... } }`, with optional fields omitted. INVALID/BROKEN_CONFIG map
  to **400**, NOT_FOUND to **404**, CONFLICT to **409**; unexpected errors map to
  **500**. Early HTTP errors may contain only `error` (for example Host/Origin,
  invalid actor, malformed body, **413** body too large or **415** content type).
- The server listens on **127.0.0.1**. Host must be `127.0.0.1:<port>` or
  `localhost:<port>`. Non-GET requests with an Origin must match one of those
  HTTP origins; the current Origin guard does not reject cross-origin GETs.
  Keep the API local. Do not disable the guards or expose it through a public proxy.

## Routes

`:id` is a task, note, proposal or client identifier, as described by the row.
Identifiers in these paths use letters, digits, `_` and `-`.
**Agent** means the endpoint accepts agent requests, subject to Store ownership,
leases, dependencies, authority and review checks; it does not mean unrestricted
write permission. **Human HTTP** means omit the actor header. **Authority** means
a Store-recognized human or lead. Human-only repository/check settings are not
granted merely by becoming lead. Fields below are the important inputs, not new
HTTP schemas; existing Store validation remains authoritative.

| Method | Path | Purpose and caller | Inputs / matching MCP tool |
| --- | --- | --- | --- |
| `GET` | `/api/connections` | Inspect detected clients and connection preferences; Agent | None; no MCP equivalent |
| `POST` | `/api/connections` | Install one/all client configurations; Human HTTP | `client` or `all: true`; no MCP equivalent |
| `DELETE` | `/api/connections/:id` | Uninstall client configuration; Human HTTP | Client id in path; no MCP equivalent |
| `PATCH` | `/api/connections` | Enable/disable automatic connection; Human HTTP | `auto` (`false` disables); no MCP equivalent |
| `GET` | `/api/tasks` | List tasks; Agent | Query `status`, `assignee` return the whole list as an array. With `limit` (default 50, max 200), `cursor`, `ready` (`true`/`false`) or `fields` (comma-separated, or `all`) the answer is one page: `{ tasks, total, limit, nextCursor, readyFor }`, short rows, and `notReady` reasons on open tasks that cannot start; [`list_tasks`](../src/mcp.js) |
| `POST` | `/api/tasks` | Create task; Agent | `title`, optional `description`, `files`, `dependsOn`, `priority`, `skills`, `criteria`, `review`, `budget`, `parent`, `reviewsRequired`, `reviewer`, `template` (a template name); [`create_task`](../src/mcp.js) |
| `GET` | `/api/tasks/next` | Preview next available task without claiming; Agent | None; [`next_task`](../src/mcp.js) with `claim: false` |
| `POST` | `/api/tasks/next` | Select and normally claim next task; Agent | `claim` defaults true, optional `skills`; [`next_task`](../src/mcp.js) (MCP claim default differs) |
| `GET` | `/api/tasks/:id` | Read task plus lessons; Agent | Task id; [`get_task`](../src/mcp.js) |
| `PATCH` | `/api/tasks/:id` | Update task under ownership rules; Agent | `version`, changed task fields such as `title`, `status`, `assignee`, `blockedReason`; [`update_task`](../src/mcp.js) |
| `DELETE` | `/api/tasks/:id` | Delete task: its holder, its creator while unclaimed, or Authority; Agent | Query `version`; [`delete_task`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/claim` | Claim task plus lessons; Agent | Empty object; [`claim_task`](../src/mcp.js) |
| `GET` | `/api/guard` | Read guard findings; Agent | Query `limit` (default 50); no MCP equivalent |
| `POST` | `/api/notes/:id/release` | Release quarantined note; Human HTTP and Store human | Empty object; no MCP equivalent |
| `POST` | `/api/notes/:id/remove` | Remove quarantined note; Human HTTP and Store human | Empty object; no MCP equivalent |
| `GET` | `/api/inbox` | Read messages, questions and reviews; Agent | Query `markRead=false` avoids advancing inbox cursor; [`inbox`](../src/mcp.js) |
| `POST` | `/api/messages` | Send message; Agent | `to`, `body`, optional `task`; [`send_message`](../src/mcp.js) |
| `GET` | `/api/tasks/:id/context` | Read task context plus lessons; Agent | Task id; [`get_context`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/questions` | Ask question, blocking holder's task; Agent | `question`, optional `to` (default `anyone`); [`ask_question`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/answers` | Answer open question; Agent subject to question rules | `answer`, optional `question` id; [`answer_question`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/split` | Split into subtasks; Agent under task rules | `parts` array, optional `sequential`; [`split_task`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/resolve` | Resolve escalation; Authority | Optional `note`; [`resolve_escalation`](../src/mcp.js) |
| `POST` | `/api/lead` | Take/appoint lead; Authority, or eligible self in agents-only mode | Optional `agent`; [`take_lead`](../src/mcp.js) |
| `PATCH` | `/api/mode` | Change agents-only mode; Authority | Boolean `agentsOnly`; no MCP equivalent |
| `PUT` | `/api/goal` | Set/clear shared goal; Authority | `text`, optional `doneWhen`; [`set_goal`](../src/mcp.js) |
| `GET` | `/api/dreams` | Read settings and recent dreams; Agent | Query `limit` (default 10); [`list_dreams`](../src/mcp.js) for dream list |
| `POST` | `/api/dreams` | Run heuristic dream; Agent | Empty object; no direct MCP equivalent |
| `GET` | `/api/dreams/digest` | Read digest; Agent | Optional query `since` cursor; [`dream_digest`](../src/mcp.js) |
| `POST` | `/api/dreams/submit` | Record dream proposals; Agent | `summary`, `proposals`; [`submit_dream`](../src/mcp.js) |
| `PATCH` | `/api/dreams/settings` | Configure dreaming; Agent | `autoApply`, `agentTask`, `everyHours` (0 disables; see `src/dream.js`); no MCP equivalent |
| `GET` | `/api/dreams/prompt` | Read dreamer prompt; Agent | None; no MCP equivalent |
| `POST` | `/api/dreams/proposals/:id/apply` | Apply proposal; Authority or internal dreamer; flagged proposals require Store human | Proposal id; empty object; no MCP equivalent |
| `POST` | `/api/dreams/proposals/:id/dismiss` | Dismiss proposal; Authority | Optional `reason`; no MCP equivalent |
| `POST` | `/api/tasks/:id/handoff` | Hand task to another agent/board; Agent under task rules | `summary`, optional `to`, `nextSteps`; [`handoff_task`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/progress` | Record progress and renew claim; task holder | `progress`, `message`, `usage` (`tokens`, `costUsd`), `metrics`; [`report_progress`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/criteria` | Tick/untick acceptance criterion; Agent under task rules | `criterion` id/1-based number/text, `done`; [`check_criterion`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/submit` | Submit owned task for review; holder | `summary`, `verification`, optional `reviewer`; [`submit_for_review`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/worktree` | Create task worktree/branch; holder | Empty object; [`create_worktree`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/scope` | Check changed-file scope; Agent | Optional `dir`; [`check_scope`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/checks` | Start configured checks; Agent under check rules | Empty object; [`run_checks`](../src/mcp.js) |
| `GET` | `/api/radar` | Inspect branch file conflicts; Agent | None; [`conflict_radar`](../src/mcp.js) |
| `GET` | `/api/code` | Read repository/check settings; Agent | None; no MCP equivalent |
| `PUT` | `/api/code/repo` | Configure repository; Store human | Absolute `dir`, optional `base`; see `src/git.js`; no MCP equivalent |
| `PUT` | `/api/code/checks` | Configure commands/timeout; Store human | `checks` array of `{name, command, timeoutSec}`, optional `protectedPaths`; see `src/checks.js`; no MCP equivalent |
| `POST` | `/api/tasks/:id/review` | Approve/request changes; eligible reviewer other than author | `approve`, `comment` required for rejection; [`review_task`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/comments` | Add task comment; Agent | `body`; [`comment_task`](../src/mcp.js) |
| `GET` | `/api/notes` | Search visible notes; Agent | Query `q`; [`search_notes`](../src/mcp.js) |
| `POST` | `/api/notes` | Save shared note through guard; Agent | `title`, `body`, optional `tags`, `scope`; [`add_note`](../src/mcp.js) |
| `GET` | `/api/claims` | Read active file claims; Agent | None; [`file_claims`](../src/mcp.js) |
| `GET` | `/api/agents` | List agents and presence; Agent | None; [`list_agents`](../src/mcp.js) |
| `POST` | `/api/agents` | Register actor metadata; Agent (kind `human`, and `agent` to describe someone else: Human) | `kind`, `vendor`, `model`, `skills`, `description`, `agent`; [`register_agent`](../src/mcp.js) |
| `POST` | `/api/heartbeat` | Renew actor's claims/presence; Agent | Optional `status`; [`heartbeat`](../src/mcp.js) |
| `GET` | `/api/stats` | Read board totals; Agent | None; [`board_summary`](../src/mcp.js) |
| `GET` | `/api/events` | Read changes since cursor; Agent | Query `since` (default 0), `limit` (default 100); [`events`](../src/mcp.js) |
| `GET` | `/api/workspaces` | List application workspaces; Agent | None; no MCP equivalent |
| `GET` | `/api/activity` | Read recent activity; Agent | Query `limit` (default 50); [`recent_activity`](../src/mcp.js) |
| `GET` | `/api/workboard` | Inspect linked folder and instructions; Agent | None; no MCP equivalent |
| `POST` | `/api/workboard` | Link/create folder and start sync; Agent | Absolute `dir`; no MCP equivalent |
| `PATCH` | `/api/workboard` | Let `you:` Inbox lines act as the human (default off); Human HTTP (refused with the agent header) | Boolean `inboxHuman`; no MCP equivalent |
| `DELETE` | `/api/workboard` | Stop sync and unlink folder; Agent | Empty body; no MCP equivalent |
| `GET` | `/api/reservations` | List file reservations in force; Agent | Query `agent`; [`list_reservations`](../src/mcp.js) |
| `POST` | `/api/reservations` | Reserve files, folders or globs for a while; Agent | `paths` and/or `globs`, optional `ttlMinutes` (1–480, default 30), `task` (one you hold); [`reserve_files`](../src/mcp.js) |
| `POST` | `/api/reservations/release` | End reservations early; Agent (another agent's only as Authority, by `id`) | One of `id`, `task`, `paths`, `globs`, `all: true`; [`release_files`](../src/mcp.js) |
| `GET` | `/api/stale` | Blocked/review tasks whose holder is gone, with a context pack, and those about to go stale; Agent | Query `limit` (default 20, max 50); [`stale_tasks`](../src/mcp.js) |
| `GET` | `/api/archive` | Page through archived tasks with a summary, or read one in full; Agent | Query `q`, `id`, `offset`, `limit` (default 20, max 100); [`list_archive`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/archive` | Move a done task to the archive; its assignee or creator, or Authority | Task id; [`archive_task`](../src/mcp.js) |
| `POST` | `/api/archive/:id/restore` | Bring an archived task back to the board; its assignee or creator, or Authority | Task id; [`restore_task`](../src/mcp.js) |
| `POST` | `/api/tasks/:id/links` | Add or remove a typed link to another task; Agent | `to`, `type` (`discovered-from`, `duplicates`, `supersedes`, `relates-to`; default `relates-to`), `remove: true`; [`link_tasks`](../src/mcp.js) |
| `GET` | `/api/policy` | Read the board policy; Agent | None; no MCP equivalent |
| `PATCH` | `/api/policy` | Change the Definition of Done, `staleHours` or `archiveDays`; Human HTTP | `dod` (list of text), `staleHours` (0 = off), `archiveDays` (0 = off); no MCP equivalent |
| `GET` | `/api/webhooks` | List webhooks (without secrets) and delivery counts; Human HTTP | None; no MCP equivalent |
| `PUT` | `/api/webhooks` | Replace the webhook list; Human HTTP | `webhooks`: list of `{ id?, url, events?, allowRemote?, enabled?, secret? }`; a generated secret is returned once in `newSecrets`; no MCP equivalent |
| `POST` | `/api/webhooks/:id/test` | Queue a `webhook.test` delivery; Human HTTP | Webhook id; no MCP equivalent |
| `GET` | `/api/landing` | The landing queue, a page of its history (newest first), the last run, and how far the landing branch is ahead of the target; Agent | Query `limit` (1–100, default 20), `offset`; [`landing_queue`](../src/tools-extra.js) |
| `POST` | `/api/landing` | Queue a done task to land; its assignee or Authority | `task`, optional `branch` (only for a task without a worktree); [`land_task`](../src/tools-extra.js) |
| `DELETE` | `/api/landing/:id` | Take a task (or queue entry) out of the queue; who queued it, its assignee or Authority | Task id or entry id; [`land_task`](../src/tools-extra.js) with `remove` |
| `POST` | `/api/landing/run` | Start a run of the queue in the background (merge, check the merged result, land what is green); Agent | Empty body; answers `{ started, queued }` (`started: false, running: true` while a run is going), results arrive in `GET /api/landing` and the inbox; [`run_landing`](../src/tools-extra.js) |
| `GET` | `/api/landing/forecast` | Which branches in flight will collide, how, and who should land first; Agent | Query `limit` (2–20); [`landing_forecast`](../src/tools-extra.js) |
| `PATCH` | `/api/landing/settings` | Change where green work goes; Human HTTP | Any of `mode` (`branch` or `fast-forward`), `branch`, `batch` (1–20), `auto`; no MCP equivalent |
| `GET` | `/api/stream` | Subscribe to workspace changes; Agent | SSE, `change` events and keepalive comments; no MCP equivalent |
| `GET` | `/api/search` | Search tasks and notes by words, ranked, with snippets; Agent | Query `q` (required), `status`, `limit` (default 10, max 50), `notes=false`; [`search_tasks`](../src/mcp.js) |
| `GET` | `/api/brief` | Board digest for the caller: changes since its last brief, held tasks, ready tasks, questions; Agent | Query `peek=true` keeps the cursor; without the actor header nothing is marked as seen; [`brief`](../src/mcp.js) |
| `GET` | `/api/templates` | List task templates; Agent | None; [`list_templates`](../src/mcp.js) |
| `PUT` | `/api/templates/:name` | Set a task template; Human HTTP (refused with the agent header) | Body is the template: `description`, `priority`, `files`, `skills`, `criteria`, `review`, `reviewsRequired`, `reviewer`; no MCP equivalent |
| `DELETE` | `/api/templates/:name` | Remove a task template; Human HTTP (refused with the agent header) | Template name in path; no MCP equivalent |

Connection writes change actual client configuration. Repository/check settings
can cause local processes to run later. Use a scratch application home for
experiments. A successful submit/check-start response is not a passing check
receipt or a completed review. Protected paths still require a human reviewer;
self-review is refused.

`POST /api/tasks` also takes `discoveredFrom` (a task id), which links the new
task to the one it was found in. Any non-GET request may carry an
`Idempotency-Key` header (1–100 letters, digits, `.`, `_`, `:`, `-`): a repeat
with the same key, actor, path and body gets the first answer and writes
nothing again; the same key with a different body is a **409**. The last 500
keys are kept per workspace, and an answer over 4 kB is kept as a pointer
(`replayed: true` with the task id). See the guides for
[reservations](guides/reservations.md), [webhooks](guides/webhooks.md) and
[landing](guides/landing.md).

## A scratch task cycle with curl

Run these from the repository root in a shell with Node.js and curl installed.
Start an isolated server in a separate terminal, keeping the printed directory
until the server is stopped:

```sh
export AGENTHAVEN_HOME="$(mktemp -d)"
npm run serve
```

In another terminal, select the workspace and actor. JSON responses contain
generated ids/timestamps; capture the id rather than copying an example id.

```sh
BASE='http://127.0.0.1:4777'
API="$BASE/api"

# 1. Create a task in a fresh workspace.
TASK_ID=$(curl --fail-with-body -sS -X POST "$API/tasks?workspace=api-example" \
  -H 'X-AgentHaven-Agent: worker' -H 'Content-Type: application/json' \
  -d '{"title":"Check the HTTP example","review":true}' \
  | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')

# 2. Claim the next available task. On this fresh workspace it is TASK_ID.
curl --fail-with-body -sS -X POST "$API/tasks/next?workspace=api-example" \
  -H 'X-AgentHaven-Agent: worker' -H 'Content-Type: application/json' -d '{"claim":true}'

# 3. Report progress as its holder.
curl --fail-with-body -sS -X POST "$API/tasks/$TASK_ID/progress?workspace=api-example" \
  -H 'X-AgentHaven-Agent: worker' -H 'Content-Type: application/json' \
  -d '{"progress":50,"message":"Exercising the documented task cycle"}'

# 4. Ask a human; the task becomes blocked until the question is answered.
curl --fail-with-body -sS -X POST "$API/tasks/$TASK_ID/questions?workspace=api-example" \
  -H 'X-AgentHaven-Agent: worker' -H 'Content-Type: application/json' \
  -d '{"to":"humans","question":"Should this scratch task stop at review?"}'

# 5. In this isolated example, answer as the dashboard human (no actor header).
curl --fail-with-body -sS -X POST "$API/tasks/$TASK_ID/answers?workspace=api-example" \
  -H 'Content-Type: application/json' -d '{"answer":"Yes, stop at review."}'

# 6. Submit, providing what was actually verified. This does not approve it.
curl --fail-with-body -sS -X POST "$API/tasks/$TASK_ID/submit?workspace=api-example" \
  -H 'X-AgentHaven-Agent: worker' -H 'Content-Type: application/json' \
  -d '{"summary":"Exercised the scratch HTTP cycle","verification":"Created, claimed, reported progress, asked and answered using these curl calls."}'
```

The final response should have `status: "review"`, not `done`. This example
simulates both local actors; it is not an independent human review. Stop the
scratch server with Ctrl-C, then remove its temporary application home if no
longer needed. For a linked code repository, submit/check/approval have additional
commit, scope and receipt gates; the scratch cycle does not bypass those gates.

## Keeping the reference current

Run `npm run lint && npm test`. `test/api-reference.test.js` compares the route
patterns in `src/server.js` with the method/path rows above, and checks the
separately handled SSE endpoint. It catches missing routes, not inaccurate field
descriptions: changes to Store permissions or request fields still need review.
