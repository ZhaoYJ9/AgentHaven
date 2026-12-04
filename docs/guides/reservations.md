# File reservations and the pre-commit guard

A task's `files` already keep other agents off the files you work on. A
**reservation** does the same for files that are not on a task (yet): "I am
about to refactor `src/api/`, keep off for an hour". It always ends by itself.

## Reserve, release, list

| | MCP tool (profile `code`) | CLI (prints JSON) | HTTP |
| --- | --- | --- | --- |
| Reserve | `reserve_files` | `agenthaven reserve "src/api/**" README.md ttl=60 --agent claude` | `POST /api/reservations` |
| Release | `release_files` | `agenthaven release <reservation id \| all \| path ...> --agent claude` | `POST /api/reservations/release` |
| List | `list_reservations` | `agenthaven reservations` | `GET /api/reservations` |

```json
{ "globs": ["src/api/**", "docs/*.md"], "paths": ["README.md"], "ttlMinutes": 60, "task": "task_3f9a1c2b4d5e" }
```

- **Paths** are files or folders relative to the repository. A folder covers
  everything in it.
  They are read like a task's files: `\` and `/` are the same, `./` and `a/../`
  are resolved, an absolute path inside the repository or a task worktree
  becomes relative, and on Windows and macOS `src/Api.js` and `src/api.js` are
  one file. A path outside the project is refused.
- A path or glob with a key or token in it, or one that reads like an
  instruction to other agents, is refused ([Guard](guard.md)): the names are
  shown to every agent.
- **Globs**: `**` spans folders, `*` stays inside one folder, `?` is one
  character. They are matched in linear time, whatever the pattern.
- **`ttlMinutes`** is 1 to 480 (default 30). Calling `reserve_files` again
  with the same files renews the reservation instead of adding a second one.
- **`task`** ties the reservation to a task you hold. It then also ends when
  that task is done, handed off, released because its claim expired, deleted
  or archived. There is nothing to clean up by hand.
- A glob without a folder or a file type (`**`, `*`) reserves the whole
  project. Only a human or the lead may do that.

A reservation is refused when another agent already works on one of the files
(an active task) or reserved it; the answer names the agent and the task or
reservation.

## What a reservation blocks

For every agent except its holder:

1. **Claims.** `claim_task`, `next_task` and a handoff to them are refused for
   a task whose files overlap, with `... is reserved by <agent> until <time>`.
2. **Edits** in editors with hooks (the Claude Code plugin): the pre-tool-use
   hook denies `Edit`/`Write` on a reserved file, as it does for claimed files.
3. **Commits**, with the git hook below.

Overlap between a folder and a glob is judged carefully but on the safe side: a
name without a dot (`src/sub`, `Makefile`) is treated as a possible folder.

`get_context` lists `reservationsNearby` for a task, and every start and end is
in the activity log (`files.reserved`, `files.released`,
`files.reservation_ended` with the reason).

## The pre-commit guard

The editor hook only sees edits made with the editor's tools. A shell command,
a script or an agent without hooks can still change a file someone else holds.
The pre-commit hook stops that change at the commit:

```sh
cd /path/to/your/repository
agenthaven hook install-pre-commit --agent codex   # the board name of the agent that commits here
```

This writes `.git/hooks/pre-commit` (or the folder `core.hooksPath` points to).
It never overwrites a hook it did not write; it then prints the one line to add
to your own hook. With a hook manager, call this from your `pre-commit` step:

```sh
agenthaven hook pre-commit --agent codex || exit 1
```

When a staged file is claimed or reserved by another agent, the commit stops:

```text
AgentHaven: commit refused. These staged files are held by another agent:
  src/a.js: claude is working on src/a.js (task task_3f9a1c2b4d5e "Edit a", doing)
  docs/x.md: reserved by claude until 2026-12-04T11:14:13.092Z (docs/**, reservation res_afa9b72c80f7)
Unstage them (git restore --staged <file>), ask the holder (send_message or comment_task), or wait until they are done.
You commit as: codex.
To commit anyway: git commit --no-verify
```

**Who is committing?** In this order: `--agent` on the hook line, the
`AGENTHAVEN_AGENT` environment variable, the holder of the task whose worktree
(`create_worktree`) you are in, or the one agent with a live MCP session in
this folder. If none of these says who you are, every held file counts as
someone else's, and the message tells you to set `AGENTHAVEN_AGENT`.

**It fails open.** If AgentHaven cannot answer (no git, an unreadable
workspace file), the commit goes ahead and one line on stderr says so. A
person can always skip the hook with `git commit --no-verify`.

Use `--workspace <name>` at install time when the repository belongs to a
workspace other than `default`.
