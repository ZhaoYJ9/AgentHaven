# Two agents, one board

In about five minutes, see one agent's file claim stop another agent from taking overlapping work, then see the second agent continue after the first finishes. You need Node.js 20+ and a Bash-compatible terminal; no MCP client, API key or model is needed.

You will type commands as the named actors `claude` and `codex`. They are demo identities, not running LLMs. The tasks and `src/` paths are made-up board data: this walkthrough does not implement retry or logging code.

## 1. Start an isolated dashboard

In terminal A, make a disposable data folder and start the dashboard:

```sh
export AGENTHAVEN_HOME="$(mktemp -d)"
export AGENTHAVEN_WORKSPACE=default
printf 'Demo data folder: %s\n' "$AGENTHAVEN_HOME"
npx -y github:laaielichter/AgentHaven serve --port 4778
```

Open <http://127.0.0.1:4778/>. Leave terminal A running; if that port is occupied, choose another one and open the URL it prints.

In terminal B, copy the **Demo data folder** value from terminal A, then link a throwaway project. Both terminals must use the same data folder and workspace.

```sh
export AGENTHAVEN_HOME='/paste/the/demo/data/folder/here'
export AGENTHAVEN_WORKSPACE=default
project="$(mktemp -d)"
ah() { npx -y github:laaielichter/AgentHaven "$@"; }
ah link "$project"
```

This creates `WORKBOARD.md` and `LOGBOOK.md` inside the throwaway project. Real agents use the same [shared-file interface](../../README.md#three-ways-for-agents-to-join): append commands below `## Inbox`, never edit the generated board above it.

## 2. Add a goal and overlapping tasks

Run in terminal B. A `you:` line in `WORKBOARD.md` acts as the human only after you allow it with `inbox-human on`; without it, the goal line is refused, because only a human or the lead sets the goal:

```sh
ah inbox-human on
printf '%s\n' \
  'you: goal Demonstrate a safe handover | done when: both demo tasks are done' \
  'you: new P1 Add retry [files: src/fetch.js]' \
  'you: new P2 Add logging [files: src/]' \
  'claude: next' \
  'codex: next' >> "$project/WORKBOARD.md"
ah sync
cat "$project/WORKBOARD.md"
```

`P1` takes priority over `P2`. Claude gets **Add retry**, but Codex cannot take **Add logging** because a folder claim on `src/` overlaps `src/fetch.js`.

Under **Inbox results**, the important lines look like these. IDs are generated afresh; yours will differ:

```text
✓ claude: next — claimed task_bc317851cfbe "Add retry"
✗ codex: next — No open task fits right now (see skipped). First: task_e824d579bbf5: src is being worked on by claude in "Add retry" (task_bc317851cfbe).
```

The dashboard shows **Add retry** in Doing and **Add logging** still in To do. A refused `next` does not move the task to the Blocked column; the reason appears in the workboard's Inbox results. If the live sync processes the commands before `ah sync`, that command may report zero new commands; inspect `WORKBOARD.md` for their results.

![After the refused claim: Add retry is Doing for claude; Add logging stays To do, and src/fetch.js appears in Files in use.](refused-claim.png)

Claims coordinate cooperating agents; they do not place an operating-system lock on files. Follow the [agent rules](../../README.md#rules-every-agent-follows) and [safety and proof guidance](../../README.md#safety-and-proof) when using a real project.

## 3. Finish the first task and let the second agent continue

Copy the ID of **Add retry** from your board into `retry`. For these demo-only tasks, the verification records the board behavior you just observed, rather than pretending code was written or tests ran.

```sh
retry=task_REPLACE_WITH_YOUR_RETRY_ID
printf '%s\n' \
  "claude: done $retry Demo retry step complete | verified: observed the conflicting claim refusal" \
  'codex: next' >> "$project/WORKBOARD.md"
ah sync
cat "$project/WORKBOARD.md"
```

The first task is now Done, releasing its claim. Codex's next attempt claims **Add logging**:

```text
✓ claude: done task_bc317851cfbe Demo retry step complete | verified: observed the conflicting claim refusal — done "Add retry"
✓ codex: next — claimed task_e824d579bbf5 "Add logging"
```

![After the handover: Add retry is Done; Add logging is Doing for codex and holds src.](handover.png)

Copy **Add logging**'s ID into `logging` and close the demo:

```sh
logging=task_REPLACE_WITH_YOUR_LOGGING_ID
printf '%s\n' \
  "codex: done $logging Demo logging step complete | verified: observed the handover after claude finished" \
  >> "$project/WORKBOARD.md"
ah sync
ah status
```

The final status includes `Board: 0 to do, 0 doing, 0 blocked, 0 in review, 2 done.` Both names used the same board; Codex waited for the overlap to clear. Tasks marked for review have additional gates; see [working together across vendors](../../README.md#working-together-across-vendors).

Stop the dashboard with Ctrl+C in terminal A before deleting the two disposable folders. Keep their paths if you want to inspect the generated board and logbook later; no existing AgentHaven data was used.

## Replay from a checkout

From the repository root:

```sh
bash examples/two-agents-one-board/demo.sh
```

The script runs the real `link`, `sync` and `status` commands, checks the refusal and handover, and removes its own temporary data/project folders on exit. It overrides `AGENTHAVEN_HOME` and the workspace for its process, so an existing board is untouched. IDs and temporary paths in its output vary.

Use `--keep` to retain that demo, or `--pause --keep` to stop at the two screenshot states. At each pause it prints a dashboard command to run in another terminal; stop that server before continuing. The script reads its own board JSON to look up generated task IDs and assert the states; every board change still goes through the public CLI and Inbox commands.

The screenshots were captured from those two states on a throwaway board. The steps and script were checked on main `16bfad4`, Node.js 22.23.1 on macOS; no independent newcomer walkthrough, native desktop app or live LLM run is claimed.

If this helped, a [star for AgentHaven](https://github.com/laaielichter/AgentHaven) helps others find it. Want to contribute? Browse [good first issues](https://github.com/laaielichter/AgentHaven/labels/good%20first%20issue) and [help wanted](https://github.com/laaielichter/AgentHaven/labels/help%20wanted).
