# Autopilot playbook — the file the automations execute

> **This file IS the automation logic.** Each Cursor Automation is a thin shell:
> pull → run dispatcher → do exactly one action below → stop.
>
> - **Maker** — produces changes; **never merges.**
> - **Checker** — verifies, merges, optional prod guard, reports; **never writes feature code.**

## Every run

```bash
git fetch --all -q && git checkout main -q && git pull --rebase -q
node scripts/autopilot/decide-next-action.mjs --lane <maker|checker>
```

Execute only the returned JSON `action`. If `IDLE`, stop — see §0.

Prefer dependency-free verify commands documented in `docs/AGENT_ENV.md`.

---

## §0 Stop conditions — read before anything else

Automations are meant to stay **switched on permanently**. That only works if
"there is nothing to do" is a cheap, silent, zero-trace outcome. Doing nothing
well is a first-class result, not a failure.

**`IDLE` means: stop immediately and leave no trace.** Specifically, do **not**:

- open a PR, branch, issue, or commit — including to `docs/`
- "helpfully" invent work, scan the codebase for problems, or propose tasks
- write a status comment, log file, or note anywhere
- explain at length why you are idle — one line of output is enough

An idle tick should cost roughly one command. If you find yourself reasoning
about what *could* be done, you have already exceeded your mandate: the queue is
the mandate.

**Stop, changing nothing, in every one of these cases:**

| Condition | What it means | Do |
|---|---|---|
| `action: IDLE` | No actionable work this tick | Stop |
| `reason: no-autopilot-scaffolds` | Repo has no `docs/autopilot/` — never fueled | Stop. **Do not create scaffolds.** Fueling a repo is a founder decision |
| Dispatcher missing / throws / prints nothing | Loop is not installed here, or is broken | Stop. Do not proceed from memory, and do not repair the loop as a side quest |
| `pause-state.json` → `paused: true` | Kill-switch is on | Stop (Checker: only `WATCHDOG` recovery, and only when `by: deploy-watchdog`) |
| Output is not one of the actions below | Unknown state | Stop. Unknown ≠ improvise |

**Pausing and resuming is done in the repo, not in the Cursor UI.** Set
`docs/autopilot/pause-state.json` → `"paused": true` on `main` and both lanes
hold on the next tick; set it back to `false` to resume. This is deliberate: the
switch lives where an agent or a phone can reach it, so nobody has to be at a
desk to stop a loop. Toggling the Automation itself in the UI should be reserved
for retiring a project for good.

**`FORCE_NEEDS_HUMAN` is not a failure state to avoid — it is the loop working
correctly.** Execute the action you were given and stop. Do not investigate
the crash as part of this tick, and do not upgrade a `REVIEW` into an
escalation.

`locks.json.since` is the Maker lease time, not proof that REVIEW ran.
`STALE_LOCK_HOURS` (default 4) still escalates a Maker lock whose task is
still `in_progress`: a normal IMPLEMENT finishes in one tick, so that age
means every run crashed before it could bounce itself. An `in_review` lock
is different. The Checker often first sees that lease ~7h later, which is
already past 4h. That age is not a failed REVIEW. The dispatcher returns
`REVIEW` when REVIEW has not been attempted and the lock is inside the 18h
grace window, and for every low-risk CI-green PR with no unresolved threads.
It returns `FORCE_NEEDS_HUMAN` for high-risk work, for a review attempt that
already failed to clear the lock, and for an unreviewed lock past that grace
window.

---

## MAKER lane actions

### `FORCE_NEEDS_HUMAN` (payload: `taskId`, `ageHours`, `reason`)

On **main**:

1. `backlog.json`: task → `status: needs_human`. Append to `feedback`: one
   entry noting the lock age and that it was auto-escalated (not a bounce from
   a completed run — no run this tick actually touched the task).
2. `locks.json`: remove the `<taskId>` entry entirely.
3. Commit + push to `main`. **Do not** attempt to diagnose or fix the
   underlying task in the same tick — that is a fresh `IMPLEMENT` after a human
   re-approves it, not a continuation of this one.

### `IMPLEMENT` (payload: `taskId`, `task`)

**Lock on `main` first — never only on the feature branch.**

1. `git checkout main && git pull --rebase`.
2. Lease on **main**:
   - `backlog.json`: task `status: in_progress`.
   - `locks.json`: `"locks": { "<taskId>": { "by": "maker", "since": "<ISO>", "branch": null, "pr": null } }`.
   - Commit + **push to `main`**. Only then create a feature branch.
3. `git checkout -b cursor/…` from that tip. Implement per task `description`.
   New user-facing behavior **must** use the task's `flag` (default off).
   Stage only changed files — **never `git add -A`**. Prefer not editing
   backlog/locks on the feature branch.
4. Run every `acceptance` command (+ project base verify). All must exit 0.
   - Green → `gh pr create` with title including **`T-xxxx`**. Draft OK.
     On **main**: `status: in_review`, set lock `pr` + `branch`, append
     `feedback`, push **main**. **Do NOT merge.**
   - Mechanical fail & retries left → on main: clear lock, `ready`,
     increment `retries`, log error, push.
   - Judgment fail / retries exhausted → on main: clear lock,
     `needs_human`, push. Never replan judgment tasks yourself.

### `REPLAN`

Edit **only** `docs/autopilot/*`. No app code / flags / PR merges.

1. `node scripts/autopilot/apply-decision-defaults.mjs` — flip `unblocks` tasks to `ready` when auto-decided.
2. `node scripts/autopilot/queue-status.mjs`.
3. Decompose the next `approved` epic into small `ready` tasks
   (contract → API → thin UI), each with machine-checkable `acceptance`.
   - Reversible → ready tasks (decide-and-log).
   - Direction / contract / compliance → `decisions.json` (options + recommendation;
     `default_if_silent` null only for high-stakes).
   - Never invent direction → `proposed` epic + decision.
4. Optionally append durable patterns to `planner-preferences.md`.
5. Commit + push `docs/autopilot/*` to main (no PR).

**If no epic is `approved`, REPLAN is not offered — you will get `IDLE`.** An
empty roadmap means the founder has not chosen a direction yet; proposing one is
not your job.

### `IDLE`

Stop. See §0.

---

## CHECKER lane actions

> Exclude branches containing `learner` from auto-merge (founder-gated process PRs).
> The dispatcher reviews `in_review` tasks, closes PRs whose task is already `done`,
> and also merges a `ready` task when its PR is already low-risk and CI-green.
> Any other `ready` PR stays with Maker (so bouncing a high-risk PR back to `ready`
> is not immediately escalated again).

### Low risk

A change is **not** low risk when the diff does any of these:

- destructive DB migration or data deletion (`DROP`, `TRUNCATE`, `DELETE FROM`, dropping a column)
- auth, permission, credential, or secret handling
- spending money, or sending an external message in the founder's name
- production config or env changes (host env, deploy secrets)
- deleting repos or cloud resources

Everything else is low risk: docs, tests, internal code, and additive
migrations (`CREATE … IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` only).
The dispatcher sets `risk` from paths plus added lines of `*.sql` files.
The built-in path deny-list covers env files, `deploy/`, auth/oauth/credentials,
secrets, billing/stripe, permissions, and smtp. A project adds its own entry
points in `docs/autopilot/risk-paths.json` (`patterns`). A missing file adds
no extra paths. A file that cannot be read or parsed, or whose `patterns`
is not an array of RegExp sources, leaves `risk` unset — do not auto-merge.
A path that misses both lists is **not** proof of low risk: before any merge, read the diff
against the deny-list above. If the file list or a `*.sql` diff failed to
load, or a later page of files or review threads did not come back, `risk`
or the thread count stays unset — do not auto-merge. If `autoMerge` is false only
because that data was missing, and you have now read the diff, CI on
**this** head is green, and unresolved threads are 0, you may merge. A
deny-list hit means `needs_human` even when `autoMerge` is true.

CI is green when every name in `risk-paths.json` `required_checks` is SUCCESS
on this head and no other check failed or is still running. An empty or
omitted list means `verify` and `e2e-tier-a`.

### `FORCE_NEEDS_HUMAN` (payload: `taskId`, `pr`, `ageHours`, `reason`)

Use this only when the dispatcher returned it (high risk, broken work that
already failed review, or an unreviewed lock past the grace window). On **main**:

1. `backlog.json`: task → `status: needs_human`. Append to `feedback`: one
   entry with the lock age and the dispatcher `reason` (do not claim REVIEW
   failed when the reason says the PR was high risk or past the grace window).
2. `locks.json`: remove the `<taskId>` entry entirely.
3. Commit + push to `main`. **Leave the pull request itself untouched** — do
   not close it, do not merge it. It stays open for a human. Once the task is
   `needs_human`, later PRs get a turn.

### `CLOSE_STALE` (`pr`, `branch`, `taskId?`)

If task is `done` on main or `locks.json` points at another PR for the same
`T-xxxx`: close this PR as superseded. Do not change backlog for the winner.
If `gh pr close` returns 403, add the PR number to `docs/autopilot/pr-skip.json`
(`skip` array), commit that file to main, and stop. Do not retry the same
close on later ticks — the dispatcher drops skipped numbers before REVIEW.

### `REVIEW` (`pr`, `branch`, `autoMerge?`, `rebase?`)

You did not author this PR.

1. Superseded? → `CLOSE_STALE`.
2. On **main**, set `locks[<taskId>].reviewAttempts` to `(reviewAttempts ?? 0) + 1`
   and push. If that push fails, continue this review anyway.
3. **Auto-merge** when `autoMerge` is true, or when all of these hold: the diff
   is low risk (list above), the required GitHub checks are SUCCESS, and
   unresolved review threads are 0 (bot threads count). Then:
   - Do **not** run local `verify-all` when CI for the head you are about to
     merge is already green. A `gh pr comment` 403 must not stop the merge.
   - If `rebase` is true, or `mergeable` is `CONFLICTING`, or
     `mergeStateStatus` is `DIRTY` or `UNKNOWN`: `gh pr view <n> --json mergeable,mergeStateStatus`
     once. If it is still conflicting, check out the PR branch,
     `git fetch origin main && git rebase origin/main`, resolve mechanical
     conflicts, and `git push --force-with-lease` (**the PR branch only**).
     If you cannot resolve without changing behavior, on main clear the lock,
     set the task `ready`, increment `retries`, and stop. Do **not**
     `FORCE_NEEDS_HUMAN` a low-risk PR.
   - After any push that changes the PR head, the previous green CI does **not**
     count. `gh pr checks <n>` (or `gh pr view <n> --json statusCheckRollup,headRefOid`)
     and merge only when the required checks are SUCCESS on **that** head.
     If they are still running, stop this tick without merging and without
     escalating — the next tick reads the new result. If they fail, bounce
     (step 5). Do not use `gh pr merge` on a head whose checks you have not
     seen, and do not pass `--auto` as a substitute for reading those jobs.
   - `gh pr ready` if it is a draft, then `gh pr merge --merge --delete-branch`.
   - On main: task `done`, clear the lock, push. Close duplicate `T-xxxx` PRs.
4. **Not low risk** (the deny-list above), even if CI is green: do not merge.
   On main set `needs_human`, append one feedback line naming the deny-list
   item, clear the lock, push. Leave the PR open.
5. Otherwise check out the PR head and run `node scripts/autopilot/verify-all.mjs`.
   FAIL, or CI not green, or unresolved threads: comment only if `gh` allows
   (a 403 does not abort), then bounce. Retries left → `ready` and increment
   `retries`. Retries exhausted → `needs_human`. Never merge red CI.
   Clear the lock and push main either way.

### `WATCHDOG`

1. Allow deploy time after merge if the project auto-deploys.
2. `node scripts/autopilot/deploy-watchdog.mjs`.
   - PASS → stop.
   - FAIL → pause set (`by=deploy-watchdog`). Revert the bad merge if safe,
     note `needs_human`, re-run watchdog after recovery.

If no `prod_smoke_cmd` is configured, watchdog only records the main sha (see
`project-hooks.json`).

### `REPORT` (`kind` = daily | weekly)

- daily: `node scripts/autopilot/render-report.mjs > docs/autopilot/reports/$(date -u +%F).md`
- weekly: `node scripts/autopilot/weekly-report.mjs > docs/autopilot/reports/weekly-$(date -u +%F).md`
- Commit + push reports. No feature code.

If the project has opted in to hub reporting (`orbita_hub: true` in
`project-hooks.json`), also regenerate the machine-readable report per
`.agents/instructions/portfolio-hub-reporting.md`.

### `IDLE`

Stop. See §0.
