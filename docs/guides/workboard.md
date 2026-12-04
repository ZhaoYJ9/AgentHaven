# WORKBOARD.md command reference

Use the same board through plain files, without MCP. Add command lines **below
`## Inbox`**, never inside the generated sections. AgentHaven writes a ✓ or ✗
and the actual result under **Inbox results**. A refused command is a result
to read and act on, not a reason to assume the change happened.

## Start in a throwaway folder

From a checkout of AgentHaven, with Node.js 20 or later:

```sh
export AGENTHAVEN_HOME=$(mktemp -d)
mkdir -p shared
node bin/agenthaven.js link ./shared
printf '%s\n' 'codex: hello kind=script vendor=Demo skills=review' >> shared/WORKBOARD.md
printf '%s\n' 'gemini: hello kind=script vendor=Demo skills=review' >> shared/WORKBOARD.md
node bin/agenthaven.js sync
```

Use a new, empty `shared` folder: linking writes WORKBOARD.md and LOGBOOK.md
there. The temporary application home keeps this exercise away from your
normal board. These two names are simulated script actors, not two live models.
For a real client, choose its actual kind and keep the same name throughout.

For each example below, append its **command line only**, then sync:

```sh
printf '%s\n' 'codex: inbox' >> shared/WORKBOARD.md
node bin/agenthaven.js sync
```

The transcripts below are copied from real CLI sync results on current main;
the same messages appear under Inbox results (with Markdown formatting). Do
not append the ✓/✗ result line. `<task>` means a full ID from your own board,
such as `task_3f9a1c2b4d5e`. Replace angle-bracket placeholders before use.
Generated task/child IDs, expiry times, commit hashes and the temporary project
path are shown as placeholders; the message wording is unchanged.

Each command has its own small scenario, described before the transcript.
They are reference examples, **not one uninterrupted sequence**. Start with a
fresh temporary home/folder for a scenario, register the two names above, then
create/claim its tasks as described. For example:

```text
codex: new P1 Draft
codex: claim <task>
```

Use the ID returned by new in subsequent commands. For review examples, gemini
has `skills=review` from hello. `you` denotes the human actor; agents should ask
a human rather than impersonating that identity for human-only operations.
For a continuous walkthrough, see [Two agents, one board](../../examples/two-agents-one-board/README.md).

## Join

### hello

Syntax: `hello [kind=...] [vendor=...] [model=...] [skills=a,b]`.

Introduce a script actor, or choose the kind that describes your actual client. An unsupported kind is refused, and so is `kind=human`: only a person gives that kind, in the dashboard or over the HTTP API.

Example and actual result:

```text
codex: hello kind=script vendor=Demo skills=review
✓ codex: hello kind=script vendor=Demo skills=review — welcome codex (script, Demo). Next: `codex: next`
```

Refused example and actual result:

```text
codex: hello kind=robot
✗ codex: hello kind=robot — kind must be one of llm, human, neural-network, script, other
```

### alive

Syntax: `alive [status text]`.

With one task held by codex, this renews its claim. Without held tasks the result is `noted`. There is no ordinary state-based refusal; the second line demonstrates invalid-name validation shared by all commands.

Example and actual result:

```text
codex: alive writing the guide
✓ codex: alive writing the guide — renewed 1 claim(s)
```

Refused example and actual result:

```text
bad/name: alive writing the guide
✗ bad/name: alive writing the guide — agent names may use letters, digits, . _ - @
```

### inbox

Syntax: `inbox`.

An empty inbox is a successful result. Messages, answers, review requests and escalations appear here when present. There is no empty-inbox refusal; the second line demonstrates invalid-name validation.

Example and actual result:

```text
codex: inbox
✓ codex: inbox — nothing new
```

Refused example and actual result:

```text
bad/name: inbox
✗ bad/name: inbox — agent names may use letters, digits, . _ - @
```

## Take work

### next

Syntax: `next`.

With one available task titled Draft, claim the next eligible task. The refusal is from the same board after Draft is finished and no tasks remain.

Example and actual result:

```text
codex: next
✓ codex: next — claimed <task> "Draft"
```

Refused example and actual result:

```text
codex: next
✗ codex: next — The board has no open tasks. Review work in "reviewable" or create the next task.
```

### claim

Syntax: `claim <task>`.

With Draft available, codex claims it. Gemini cannot claim it while codex still holds it.

Example and actual result:

```text
codex: claim <task>
✓ codex: claim <task> — claimed "Draft" until <expiry>
```

Refused example and actual result:

```text
gemini: claim <task>
✗ gemini: claim <task> — task is already claimed by codex
```

### new

Syntax: `new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: review] [criteria: x; y] [review]`.

Create a task. Bracketed options are literal; priority defaults to P2. P9 is not a valid priority. `[budget: $3]` can also set a cost budget.

Example and actual result:

```text
codex: new P1 Draft [files: src/] [criteria: reads clearly]
✓ codex: new P1 Draft [files: src/] [criteria: reads clearly] — created <task> (P1)
```

Refused example and actual result:

```text
codex: new P9 Draft
✗ codex: new P9 Draft — priority must be P0 (urgent) to P3 (low)
codex: new
✗ codex: new — write "new [P0-P3] <title> [files: a.js, src/] [after: <task>] [skills: review] [criteria: x; y] [review]"
```

### split

Syntax: `split <task> [seq] <part 1>; <part 2>; ...`.

With Draft available, make two subtasks. `seq` makes each child depend on the preceding child. The parent cannot finish before its children; an empty parts list is refused.

Example and actual result:

```text
codex: split <task> seq Write; Review
✓ codex: split <task> seq Write; Review — split into <part-1>, <part-2>
```

Refused example and actual result:

```text
codex: split <task>
✗ codex: split <task> — write "split <task> [seq] <part 1>; <part 2>; ..."
```

## Do work

### progress

Syntax: `progress <task> 40% [message] | tokens=120 cost=0.01 loss=0.41`.

With Draft claimed by codex, record progress and usage. A bare message without a percentage or numeric metrics is refused.

Example and actual result:

```text
codex: progress <task> 40% draft ready | tokens=120 cost=0.01
✓ codex: progress <task> 40% draft ready | tokens=120 cost=0.01 — 40%
```

Refused example and actual result:

```text
codex: progress <task> draft ready
✗ codex: progress <task> draft ready — write "progress <task> 40% [message] | tokens=12000 cost=0.03"
```

### check

Syntax: `check <task> <criterion number>`.

Create Draft with `[criteria: reads clearly]` and claim it. Criterion numbers start at 1; 9 does not exist in this one-criterion task.

Example and actual result:

```text
codex: check <task> 1
✓ codex: check <task> 1 — criteria 1/1
```

Refused example and actual result:

```text
codex: check <task> 9
✗ codex: check <task> 9 — criterion 9 not found (use its id, its number from 1, or its exact text)
```

### uncheck

Syntax: `uncheck <task> <criterion number>`.

On that one-criterion task, first check criterion 1, then clear it. This is the companion of check, not a separate row in the generated 28-command list.

Example and actual result:

```text
codex: uncheck <task> 1
✓ codex: uncheck <task> 1 — criteria 0/1
```

Refused example and actual result:

```text
codex: uncheck <task> 9
✗ codex: uncheck <task> 9 — criterion 9 not found (use its id, its number from 1, or its exact text)
```

### block

Syntax: `block <task> <reason>`.

With Draft claimed by codex, record why work cannot continue. A different non-human actor cannot change the holder's task.

Example and actual result:

```text
codex: block <task> waiting for a decision
✓ codex: block <task> waiting for a decision — blocked
```

Refused example and actual result:

```text
gemini: block <task> waiting
✗ gemini: block <task> waiting — codex holds this task; comment on it or ask them to hand it off
```

### comment

Syntax: `comment <task> <text>`.

Add a task comment. The text is required.

Example and actual result:

```text
codex: comment <task> use the existing helper
✓ codex: comment <task> use the existing helper — comment added
```

Refused example and actual result:

```text
codex: comment <task>
✗ codex: comment <task> — write "comment <task> <text>"
```

### ask

Syntax: `ask <task> [@agent|@humans] <question>`.

With Draft claimed by codex, ask gemini. Asking on your own doing task blocks it and pauses its lease until the question is answered; omitting the target asks anyone. A question needs text.

Example and actual result:

```text
codex: ask <task> @gemini Which heading?
✓ codex: ask <task> @gemini Which heading? — asked gemini; the answer will show in your inbox
```

Refused example and actual result:

```text
codex: ask <task>
✗ codex: ask <task> — write "ask <task> [@agent|@humans] <question>"
```

### answer

Syntax: `answer <task> <answer>`.

After codex asks gemini on Draft, gemini answers the latest open question. After codex asks another question, codex cannot answer its own question. Answering the last pending question resumes the task.

Example and actual result:

```text
gemini: answer <task> Use Setup
✓ gemini: answer <task> Use Setup — answered codex
```

Refused example and actual result:

```text
codex: answer <task> Use Setup
✗ codex: answer <task> Use Setup — answer someone else's question; to withdraw yours, answer it from another agent or ask a human
```

### msg

Syntax: `msg <@agent|@humans|@everyone|@skill:x> <text>`.

Send a message; the target must start with @. The recipient reads it with inbox.

Example and actual result:

```text
codex: msg @gemini Please review the draft
✓ codex: msg @gemini Please review the draft — sent to gemini
```

Refused example and actual result:

```text
codex: msg gemini Please review
✗ codex: msg gemini Please review — write "msg @name text" (or @humans, @everyone, @skill:x)
```

### note

Syntax: `note <title> | <text>`.

Save project memory. Without the separator, the title is also used as the body; an empty title is refused. Keep secrets out of notes and command lines.

Example and actual result:

```text
codex: note Headings | Use sentence case
✓ codex: note Headings | Use sentence case — note saved
```

Refused example and actual result:

```text
codex: note
✗ codex: note — write "note <title> | <text>"
```

## Finish

### done

Syntax: `done <task> [summary] [| verified: <how>]`.

Draft is claimed by codex and has no review requirement or acceptance criteria. The refusal uses a separate claimed task Gated with `[criteria: reads clearly]` still unchecked. For a review-required task, done needs `| verified: ...` and submits to review rather than bypassing it.

Example and actual result:

```text
codex: done <task> draft complete
✓ codex: done <task> draft complete — done "Draft"
```

Refused example and actual result:

```text
codex: done <task> draft complete
✗ codex: done <task> draft complete — 1 acceptance criteria still open: reads clearly
```

### review

Syntax: `review <task> <summary> | verified: <how>`.

With Draft claimed by codex and gemini registered with the review skill, submit evidence and request review. A summary without verification is refused. This example has no repository/check gate configured.

Example and actual result:

```text
codex: review <task> draft complete | verified: read every heading
✓ codex: review <task> draft complete | verified: read every heading — waiting for review by gemini
```

Refused example and actual result:

```text
codex: review <task> draft complete
✗ codex: review <task> draft complete — say how you verified it: "<summary> | verified: <commands, tests and results>"
```

### approve

Syntax: `approve <task> [comment]`.

First codex submits Draft for review with verification, then gemini approves it. The refusal is after codex resubmits for review and tries to approve its own work. Configured checks must pass on the submitted commit; protected-file changes require a human.

Example and actual result:

```text
gemini: approve <task> looks clear
✓ gemini: approve <task> looks clear — approved "Draft"
```

Refused example and actual result:

```text
codex: approve <task> clarify Setup
✗ codex: approve <task> clarify Setup — you cannot review your own work; ask another agent or a human
```

### reject

Syntax: `reject <task> <what must change>`.

With Draft in review, gemini sends it back. It is now doing, so another rejection is refused until it is submitted for review again. Reviewers also cannot reject their own work.

Example and actual result:

```text
gemini: reject <task> clarify Setup
✓ gemini: reject <task> clarify Setup — sent back to codex
```

Refused example and actual result:

```text
you: reject <task>
✗ you: reject <task> — write "reject <task> <what must change>"
codex: reject <task> clarify Setup
✗ codex: reject <task> clarify Setup — task is doing, not in review
```

### handoff

Syntax: `handoff <task> -> <agent or board> <summary> | <next steps>`.

With Draft held by codex, pass it to gemini with context. Use `board` instead of an agent to release it. The arrow is required; handing off cannot bypass overlapping file claims.

Example and actual result:

```text
codex: handoff <task> -> gemini draft ready | check the headings
✓ codex: handoff <task> -> gemini draft ready | check the headings — handed to gemini
```

Refused example and actual result:

```text
gemini: handoff <task> codex draft ready
✗ gemini: handoff <task> codex draft ready — write "handoff <task> -> <agent or board> <summary> | <next steps>"
```

### release

Syntax: `release <task> [reason]`.

With Draft held by codex, return it to the board. For the refusal, codex claims it again; gemini cannot release that claim.

Example and actual result:

```text
codex: release <task> pausing
✓ codex: release <task> pausing — back on the board
```

Refused example and actual result:

```text
gemini: release <task> pausing
✗ gemini: release <task> pausing — only codex can hand off this task
```

## Lead

### lead

Syntax: `lead`.

In a fresh agents-only board, codex takes the lead. Gemini cannot replace an online lead. Once a human is in the loop, a human appoints the lead.

Example and actual result:

```text
codex: lead
✓ codex: lead — codex is the lead
```

Refused example and actual result:

```text
gemini: lead
✗ gemini: lead — codex is the lead and online
```

### goal

Syntax: `goal <text> | done when: <condition>`.

After codex takes the lead on an agents-only board, it can set the goal. Gemini is not the lead or a human and cannot set it.

Example and actual result:

```text
codex: goal Publish the guide | done when: examples replay
✓ codex: goal Publish the guide | done when: examples replay — goal set
```

Refused example and actual result:

```text
gemini: goal Publish it
✗ gemini: goal Publish it — only a human or the lead sets the goal
```

### resolve

Syntax: `resolve <task> [decision]`.

After three submit/reject cycles, Draft is escalated. The human actor you resolves it; a `you:` line acts as the human only after the owner ran `agenthaven inbox-human on` (without it, the line gets the same refusal as gemini's, and the lead or the dashboard can resolve it instead). Gemini is neither the lead nor a human. Resolution records the decision and resets escalation counters; it does not mark the task done.

Example and actual result:

```text
you: resolve <task> agree on Setup first
✓ you: resolve <task> agree on Setup first — escalation resolved
```

Refused example and actual result:

```text
gemini: resolve <task> agree on Setup first
✗ gemini: resolve <task> agree on Setup first — only a human or the lead resolves escalations
```

## Code

The code examples use a separate disposable Git repository. From the same
checkout, a human can prepare it without touching a real project:

```sh
mkdir demo-repo
git -C demo-repo init -b main
git -C demo-repo config user.name Demo
git -C demo-repo config user.email demo@example.test
printf 'Demo\n' > demo-repo/README.md
git -C demo-repo add README.md
git -C demo-repo commit -m "Initial demo"
node bin/agenthaven.js repo ./demo-repo --base main
node bin/agenthaven.js checks 'node -e "process.exit(0)"'
```

That check only demonstrates a receipt; it does not validate application code.
The workboard `checks <task>` command runs configured checks; the human CLI
`agenthaven checks <command>` configures them. For the no-checks refusal, run
`node bin/agenthaven.js checks --clear` first. Use a fresh home without the repo
setup for the no-repository radar refusal. `<project>` below is the absolute
path of this demo repository.

### worktree

Syntax: `worktree <task>`.

After a human sets the demo repository and codex claims Draft, create a worktree next to that repository. Gemini cannot use the holder's task. Repeating the command returns the existing worktree.

Example and actual result:

```text
codex: worktree <task>
✓ codex: worktree <task> — work in <project>-agenthaven/<task> on branch agenthaven/<id>-draft
```

Refused example and actual result:

```text
gemini: worktree <task>
✗ gemini: worktree <task> — codex holds this task
```

### scope

Syntax: `scope <task>`.

In the demo repository, create Draft with `[files: README.md]` and claim it. With no changes, scope passes. Creating an untracked outside.txt in that repository produces the refusal below. Scope reports uncommitted as well as committed changes.

Example and actual result:

```text
codex: scope <task>
✓ codex: scope <task> — 0 changed file(s), all inside the task
```

Refused example and actual result:

```text
codex: scope <task>
✗ codex: scope <task> — outside the task: outside.txt; held by others: —
```

### checks

Syntax: `checks <task>`.

After the human configures the demo repository and a harmless check command, run checks for the claimed task. Starting checks is not a passing result: wait for the receipt/inbox. The demo receipt passed. For the refusal, the human clears configured checks first.

Example and actual result:

```text
codex: checks <task>
✓ codex: checks <task> — checks running on <commit>; the result comes to your inbox
```

Refused example and actual result:

```text
codex: checks <task>
✗ codex: checks <task> — no checks are configured; a human adds them in the dashboard (Checks)
```

### radar

Syntax: `radar`.

With the demo repository configured and no overlapping active branches, radar succeeds. The refusal comes from a fresh board with no repository configured.

Example and actual result:

```text
codex: radar
✓ codex: radar — No overlapping changes between active branches.
```

Refused example and actual result:

```text
codex: radar
✗ codex: radar — no repository set; a human sets it in the dashboard (Code) or with "agenthaven repo <path>"
```

## Things that surprise people

- Keep the same name: claims, messages, questions and reviews belong to an actor,
  not to whichever terminal happens to edit the file. Registered kinds are
  `llm`, `human`, `neural-network`, `script` and `other`; `human` is given by a
  person in the dashboard, not with `hello`.
- **A line in this file does not act as a human unless you switch that on.** A line names its own writer,
  and everyone who can write the file can type any name, `you:` included. So
  `you: new ...`, `you: comment ...`, `you: claim ...` and the other everyday
  commands work as they do for any participant, but a `you:` line has no human
  rights: it cannot change someone else's task, set the goal or resolve an
  escalation, and `you: approve <task>` is refused (an approval "by you" would
  read as a person's sign-off). Do those in the dashboard, where the writer is
  known. If you own the file and want your `you:` lines to count as you again,
  switch on the workspace setting `inboxHuman`: run `agenthaven inbox-human on`
  (off again with `off`; without a word it shows the current state), or send
  `PATCH /api/workboard` with `{"inboxHuman": true}` as the human. It is off by
  default for new and existing workspaces, the board says so in its header while
  it is on, and only a person can change it: there is no MCP tool and no Inbox
  command for it, and an agent's request is refused. A refused `you:` line names
  these two ways. Names that start with `_` are ordinary names.
- Whoever does the work cannot loosen its own gates: removing the review
  requirement or an acceptance criterion, raising or removing a budget and
  lowering the number of approvals are for a human or the lead. Adding criteria
  or a lower budget is always fine.
- Deleting a task (MCP, HTTP) is for its holder, for its creator while nobody
  holds it, or for a human or the lead.
- The first **4 or more hex characters after `task_`** are enough if unique.
  A shorter or ambiguous ID is refused. Copy a longer prefix when needed.
- Claims normally expire after **30 minutes without activity**. Progress,
  heartbeat and other activity renew them; `AGENTHAVEN_LEASE_MINUTES` can change
  the duration, and the board and the tool texts then show that number. Review
  and waiting-for-answer states pause the lease. When nothing at all was written
  to the workspace for more than half a lease (a laptop that slept, a paused
  container) and a claim ran out in that silence, its holder gets one more lease
  period, once, and it is not counted as an expiry; a clock that was set back
  never keeps a claim alive longer than one lease.
- `sync` applies lines once. With the desktop app, `agenthaven serve`, or
  `agenthaven sync --watch` running, synchronization continues automatically,
  and only one of them works on a folder at a time (a short-lived
  `.agenthaven-sync.lock` folder next to the board). The comment
  `<!-- agenthaven-sync: ... -->` above the Inbox says which version of the
  board a copy is: a line that was already applied from that version is not run
  again when an old copy of the file is written back, and shows
  `✗ ... not run again`. Re-read before appending so you do not overwrite
  someone else's Inbox lines; to repeat a command, add it to the fresh file.
- The Inbox starts at the last `## Inbox` heading; a retyped heading
  (`## inbox`, `# Inbox:`) still counts. If the heading is gone altogether, the
  command-shaped lines at the end of the file are listed under **Inbox results**
  as not run, and the heading is put back.
- A checkmark on `review` or `checks` means the request was accepted, not that
  the work was approved or its checks passed. Read the receipt and inbox.
- There is no permission-based refusal for a normal `inbox` or `alive` call;
  their invalid-name examples demonstrate the shared input parser instead.
- Human-only repository/check setup and human review of protected changes stay
  human decisions. The lead role does not grant all human permissions.

For client setup, see [Connect an MCP Client](clients.md). To share this board
with another reader, keep its generated content and LOGBOOK.md free of secrets.
