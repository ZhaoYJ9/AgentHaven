# Landing: from "done" to merged, without a broken target

Worktrees keep agents out of each other's folders. They do not put the work
together. Five agents finish five branches, and then somebody has to merge
them onto a target that keeps moving, find out which merge broke the tests,
and tell the right agent. Two branches that each pass their own checks can
fail together without a single merge conflict.

The **landing queue** does that step:

1. A finished task (done, and approved when it needs review) enters the queue.
2. AgentHaven merges each queued branch onto the current tip in a scratch
   worktree of its own. It never merges in the folder you work in, and never
   in an agent's worktree.
3. The checks a person configured (`agenthaven checks "npm test"`) run on the
   **merged result**, once for the whole stack. When they fail, the stack is
   bisected to the first merge that breaks them.
4. Only green results land: on the landing branch `agenthaven/landed`, and on
   the target branch too when a person chose `fast-forward`.
5. A merge conflict or a failing check goes back to the agent whose work it is,
   as a task with the exact context.

The **forecast** answers the question before anyone merges: which branches in
flight will collide, how, and who should land first.

| | MCP tool (profile `code`) | CLI (prints JSON) | HTTP |
| --- | --- | --- | --- |
| Queue a task | `land_task` | `agenthaven land <task id> --agent claude` | `POST /api/landing` |
| Take it out | `land_task` with `remove: true` | `agenthaven land remove <task id> --agent claude` | `DELETE /api/landing/:id` |
| Run the queue | `run_landing` | `agenthaven land run` | `POST /api/landing/run` |
| Read the queue | `landing_queue` | `agenthaven land status` | `GET /api/landing` |
| Forecast | `landing_forecast` | `agenthaven land forecast` | `GET /api/landing/forecast` |
| Settings (a person) | none | `agenthaven land config mode=fast-forward` | `PATCH /api/landing/settings` |

The prompt `land` (`/agenthaven:land` in the Claude Code plugin) walks an
agent through all of it.

## A run, start to finish

Three agents worked in three worktrees. Gemini renamed `fmt` to `formatMoney`,
Claude added a file that calls `fmt`, Codex added an unrelated file. Each
branch passes the checks on its own, and git merges all three without a
conflict.

```console
$ agenthaven land forecast
```

```json
{
  "pairs": [{
    "a": { "title": "Add receipt lines", "agent": "claude" },
    "b": { "title": "Rename fmt to formatMoney", "agent": "gemini" },
    "kind": "breaks", "risk": "high",
    "breaks": [{ "symbol": "fmt", "file": "src/price.js", "changedBy": "task_f93d4a6e89bb", "usedBy": "task_0da3e7dce32b" }],
    "first": { "id": "task_f93d4a6e89bb", "why": "it changes fmt, which the other one uses: the user adapts to the new shape once" }
  }],
  "order": ["Add tax", "Rename fmt to formatMoney", "Add receipt lines"],
  "advice": "1 pair(s) will not combine as they are. Land in the order given; ..."
}
```

(The answer is shortened here: every row also has the task id and status, and
`branches` lists each branch with its size and what it conflicts with on the
target.)

Nobody listens, all three are queued, and the queue runs:

```console
$ agenthaven land task_f93d --agent gemini
$ agenthaven land task_0da3 --agent claude
$ agenthaven land task_b883 --agent codex
$ agenthaven land run
```

```json
{
  "ok": false,
  "checks": 4,
  "landed": [
    { "title": "Rename fmt to formatMoney", "agent": "gemini", "commit": "f2b84aef…" },
    { "title": "Add tax", "agent": "codex", "commit": "85bcdd36…" }
  ],
  "failed": [{
    "title": "Add receipt lines", "agent": "claude",
    "detail": "checks fails once it is merged (exit 1)",
    "check": { "name": "checks", "command": "node test.js", "exitCode": 1, "tail": "… TypeError: fmt is not a function …" },
    "fixTask": "task_e671fffcf1a3"
  }],
  "published": { "branch": "agenthaven/landed", "moved": true },
  "take": "git merge --ff-only agenthaven/landed   (in /work/shop, on main)"
}
```

The checks ran four times: once on the stack of three (red), twice to bisect
it, once on the stack without the culprit. `main` did not move and the folder
you work in was not touched. The history is one merge commit per task on top
of the agents' own commits:

```console
$ git log --oneline --graph agenthaven/landed
*   85bcdd3 Land "Add tax" (task_b8832097c1cf)
|\
| * 29808b5 Add tax
* |   f2b84ae Land "Rename fmt to formatMoney" (task_f93d4a6e89bb)
|\ \
| |/
|/|
| * 8a71f84 Rename fmt to formatMoney
|/
* da4e41a init
```

Claude finds a message in its inbox and a task, *Fix failing check after
merge: Add receipt lines*, with the command, the end of its output, and what
to do: `git merge agenthaven/landed` in its own worktree, fix, commit. The
task carries the same worktree and branch, so `submit_for_review` and the
checks work as for any task. When it is done, `land_task` on the fix task
lands the repaired branch, and the original task is marked landed with it.

A conflict comes back the same way, as *Resolve merge conflict: …*, with each
conflicted file, the line in the merged file, both sides of the first
conflict, and the tasks and commits that changed the file on the target.

## What may enter the queue

- The task is **done**. With review on, that means approved; with checks
  configured, that means AgentHaven's own passing run on the commit.
- The agent who did the task, the lead or a person queues it.
- The branch is the one of the task's worktree (`create_worktree`), and its
  head is still the commit that was verified: the one a reviewer approved,
  else the newest one AgentHaven's checks passed on. A commit added after that
  is refused when you queue it, and again when the queue reaches it
  (`skipped`, status `moved`): submit the new commits first. With no checks
  and no review, the commit the branch was at when it was queued is the one
  that may land.
- A task without a worktree can land a branch given by name (`branch`), when
  the lead or a person queues it, or when the branch head is the commit that
  was submitted for review.

Queueing a task that is already queued answers with its place and changes
nothing.

## What a run does, exactly

- **One run at a time** per repository. A second `run_landing` (and `POST
  /api/landing/run`) answers `started: false, running: true`; `agenthaven land
  run` then prints `ok: false`. A run whose process died does not count as
  running: its lock is cleaned up by the next run, and the scheduler starts
  that run as usual.
- **A run that fails** (the target branch is gone, git itself fails) is
  recorded in `landing_queue` with `stopped: "error"`, and the people on the
  board get a message.
- **Where it starts.** From the landing branch when it is ahead of the target,
  otherwise from the target. When the target got commits of its own in the
  meantime, they are merged into the landing branch first (`Sync main into
  agenthaven/landed`). If that merge conflicts, the run stops with
  `stopped.reason: "diverged"` and a person decides.
- **Batches.** Up to `batch` tasks (8 by default) are merged on top of each
  other, in queue order, and checked together. A branch that does not merge is
  set aside as a conflict; the others go on. A branch that is already in the
  checked tip counts as landed; one that only an unchecked merge of the batch
  contains is judged with that merge, by the checks and the bisect.
- **Bisecting.** When the stack is red, the checks run on the middle of it
  until the first merge that breaks them is found. Everything before it lands.
  Everything after it, and every conflict that was found on top of it, is
  judged again without it in the same run.
- **A red target is not the task's fault.** When the very first merge fails,
  the checks run once on the starting commit itself. If that is red too, the
  run stops with `stopped.reason: "target-broken"`, the tasks keep their place
  in the queue, and the people on the board get a message.
- **No checks configured?** Then a clean merge is all the queue can verify,
  and the report says `"checks": "none configured"`.
- **Check commands** run in the scratch worktree: a fresh checkout of the
  repository for every run, without `node_modules` or build output. Make the command self-contained
  (`npm ci && npm test`). `AGENTHAVEN_LANDING=1` and `CI=1` are set.
- **Git** is called with argument lists, never a shell, with hooks switched
  off and without signing; the merge commits are made by `AgentHaven
  <agenthaven@localhost>`. The agents' own commits stay as they are, under
  their names.

## Where green work goes

A person chooses, with `agenthaven land config` or `PATCH
/api/landing/settings`. Agents and the lead cannot change it.

| Setting | Default | Meaning |
| --- | --- | --- |
| `mode` | `branch` | `branch`: green work waits on the landing branch; you take it with `git merge --ff-only agenthaven/landed`. `fast-forward`: the target branch moves too. |
| `branch` | `agenthaven/landed` | The landing branch. |
| `batch` | `8` | How many tasks are checked together (1 to 20). 1 checks every task on its own. |
| `auto` | `off` | `on`: a worktree task that becomes done enters the queue by itself, and the dashboard server (`agenthaven serve`, or the desktop app) runs the queue while something waits in it. After a run that stopped, it waits until the target, the landing branch or the queue changes; a run that could not publish or that failed is also tried again after ten minutes. |

In `fast-forward` mode a target branch that nobody has checked out moves with
a compare-and-swap on the ref. A target that is checked out (usually your own
folder) is fast-forwarded there by `git merge --ff-only`, which keeps your
uncommitted edits and refuses, changing nothing, when one of them is in a file
the landed work changes. Git would replace a file it ignores there (`.env`,
local settings) without asking, so AgentHaven first compares the incoming
files with the folder and refuses when the landed work would write over
anything git does not track there, ignored or not. The report then says
`targetMoved.moved: false` with the reason (and `blocked`, the paths in the
way), and the work waits on the landing branch until the next run. The same
holds for the landing branch when someone has it checked out. Branches only
ever move forward; nothing is force-updated.

## The forecast

`landing_forecast` looks at every task that has a worktree and is not landed
yet (20 at most, the most recently active first), **including edits that are
not committed**: `git stash create` makes a commit object of them without
changing the files, what is staged or the stash list. New files that are not
added yet (not ignored ones) count with their contents too, through an index
of AgentHaven's own: up to 200 files per branch, 512 KB each and 4 MB in all;
beyond that a new file counts by its name only.

For every pair of branches it reports the strongest of:

| Kind | Risk | Meaning |
| --- | --- | --- |
| `conflict` | high | A trial merge of the two fails; `conflicts` lists the files. |
| `breaks` | high | One removes or renames a function or class that the other one's new lines use. Git merges this without a word. |
| `signature` | medium | One changes the declaration line of a symbol that the other one's new lines use. |
| `same-symbol` | medium | Both change the same function or class (`file#Class.method`), and the merge is clean. |
| `same-file` | low | Both change the file, in different places. |

`first` says who of the two should land first and why: the task the other one
depends on; the one that changes the symbol; the one further along (done,
then review, then doing); the smaller change; the higher priority. `order` is
one landing order that honours every pair. `branches` also says what already
conflicts with the target (`conflictsWithTarget`) and how far each is behind.

Trial merges use `git merge-tree --write-tree` (git 2.38 or newer), which
touches no folder; an older git gets a real trial merge in a scratch worktree.

The symbols come from a small outline of each changed file: declarations are
recognised line by line and a body ends where the indentation says so. It
knows JavaScript and TypeScript, Python, Go, Rust, Ruby, Java, Kotlin, C#,
Swift, PHP and Scala. For other languages the forecast works on files and
trial merges only. Per branch the first 60 changed source files are outlined,
each up to 512 KB and 2,000 declarations; a larger change is compared by file
beyond that.

## What it does not do

- It does not push, and it does not open pull requests. Everything happens in
  the local repository a person set with `agenthaven repo`.
- It does not resolve conflicts. The agent whose work it is does that, with
  the context in its task.
- `breaks` and `signature` compare names, not types or scopes. A use of
  another `fmt` with the same name is reported too; a renamed method that is
  only reached through a variable of unknown type is not. The checks on the
  merged result remain the judge.
- Bisecting assumes that a stack stays red once a merge broke it. Two tasks
  that only fail together are attributed to the later one.
- A check that needs more than its `timeoutSec` is stopped and counts as
  failed, as for `run_checks`.
- The dashboard does not show the queue yet; use `agenthaven land status` or
  `GET /api/landing`.
