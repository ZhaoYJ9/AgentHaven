---
description: Put finished tasks through the landing queue: see what will collide, merge, check the merged result, and pick up what came back.
---
Land finished work on the AgentHaven board, using the agenthaven tools (enable_tools with "code" shows them).

1. Call landing_forecast. For a pair marked conflict or breaks that involves your branch and is not finished yet, tell the other agent (send_message) who lands first and why; the second one merges the landing branch into its own branch after the first has landed.
2. For each task of yours that is done (approved when it needs review), call land_task. Do not merge branches into the target yourself, and do not push.
3. Call run_landing. It merges the queue in a scratch worktree, runs the checks on the merged result and lands only what is green. Then read landing_queue and your inbox.
4. If your work came back (a merge conflict or a check that fails once it is merged), there is a task with the exact context: claim it, do what it says in the worktree it names (git merge the landing branch, resolve, run the tests, commit), submit it, and when it is done call land_task on that task and run_landing again.
5. If the queue stopped because the target itself fails the checks, or the target and the landing branch no longer merge, do not work around it: tell your user what landing_queue says.
