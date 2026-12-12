# Proposal: Recover failed work without repeating it

**Status:** Draft for review · **Baseline:** `0.27.1` plus multi-item triage at `2f0f782`

**Decision requested:** Prioritize service diagnostics and durable batches in the next release. Then pilot one check-only retry on a trusted job before expanding automation. Keep release and promotion retries under human control.

A user opening the Inbox should be able to answer three questions: **What finished? What will pi-jobs do next? Do I need to act?** A failed attempt is evidence, not necessarily the outcome of the item.

## Why now

In one 48-hour sample, 77 runs produced 62 successes, eight failures and seven cancellations. These are attempts, not distinct incidents. Use the sample to choose regression tests, not to estimate a long-term failure rate.

| Observation | Design consequence |
| --- | --- |
| A running service had an invalid LaunchAgent on disk. The outage appeared only after reboot. | Check the next startup configuration independently of the running process. |
| Two deployments reached production but a repository-wide check flagged an unrelated outstanding delivery. | Separate evidence that a change landed from evidence that every destination is current. |
| Three checks failed; two summaries showed test duration instead of the failing test. Checks overlapped, but real test defects also needed fixes. | Extract the actual error, measure contention and retry only narrowly defined failures. |
| A server stop interrupted an agent. | Recover from a proven checkpoint, never assume an interrupted command was harmless. |
| Current batching closes or cancels siblings when the combined run is queued. | Treat this as a design risk, not an observed loss. Preserve membership until the outcome is known. |

Keep the existing backoff for transient failures, per-directory command and release queue, Git verification after rebases, and re-checks triggered by successful work in the same repository. Do not build a second scheduler or a separate agent to decide whether something shipped.

## 1. Protect startup and make failures legible — 0.28

### Check the installation even when the API is down

Extend `pi-jobs doctor` in `src/cli.ts` with a local, read-only `--local --json` mode that works without a configured API client. Keep remote diagnostics separate: a laptop's LaunchAgent says nothing about a remote server.

- Validate the plist's type, owner, permissions, label, program arguments, executable, working directory, port and state directory. Parse without writing. Compare with the loaded service, then probe the direct API and optional local proxy separately.
- Compare the package manager's expected revision, installed revision and server revision captured at startup. Report unknown values explicitly. Keep paths and configuration out of public health responses.
- In `install.sh`, write an owner-only temporary file beside the destination, validate it, then rename atomically. Preserve the last validated configuration and custom settings. Refuse replacement if settings cannot be recovered safely. Never stop a healthy service to test a suspect file.
- Run the local check independently of pi-jobs at login and every five minutes while awake. Alert once on a change to unhealthy and once on recovery. Do not reinstall or restart automatically. Keep deeper database, worktree and agent-readiness checks on demand.

**Acceptance:** A scratch HTTP server returns 200 while its fixture plist contains only an argument array. Doctor exits nonzero, identifies the startup failure and leaves the file byte-for-byte unchanged. With the API offline it still reports local findings. An invalid installer candidate leaves the prior file and running process untouched.

### Show the cause, not the footer

In `src/report.ts`, strip terminal formatting before matching failures. Prefer structured errors, then a failing test name and exception, then a bounded fallback. Preserve original phase logs. Use the same sanitized summary in `src/resolution.ts`, the CLI and Inbox.

**Acceptance:** Colored fixtures ending in `Duration` identify the failing test and timeout or assertion. A mixed assertion and timeout is not eligible for an automatic retry.

## 2. Keep combined work recoverable — 0.28 release gate

In `src/store.ts` and `Runner.batchItems`, persist a batch ID, primary item, current combined run and member item IDs with their original run/head references. Create membership and queue work in one transaction. Keep each sibling's original history and branch intact. Enforce one active batch per item and reject stale selections before changing any member.

| Combined outcome | What happens to members |
| --- | --- |
| Queued or running | Show one batch card with linked members. Block independent starts, closes and releases while bundled. |
| Check failed, canceled or interrupted | Keep one actionable card with **Continue batch** and **Split**. Never silently dismiss a member. |
| Ready for review | Show the combined diff and member list. Require confirmation of coverage before release; do not inherit the primary job's auto-release policy. |
| Release uncertain or partial | Keep membership and reconcile first. Prevent splitting into duplicate releases. |
| Verified complete | Resolve members together, linking the release. For work without a release, require explicit acceptance or split. |

Initially allow only compatible jobs with the same repository, base and execution/release policy. On split, restore each member to an actionable state without replaying commands or discarding combined commits. Preserve the combined branch separately if it has diverged. Do not infer historical batch membership from free-text summaries.

**Acceptance:** Replace the immediate-closure expectation in `test/chat.test.ts`. Test a crash across queueing, duplicate requests, failed checks, split after edits, partial release and eventual success. Every input remains reachable; only one combined run starts. If this cannot ship safely, gate **Combine** across API, CLI and UI while retaining multi-select triage.

## 3. Recover only the failed phase — 0.29

Add a durable recovery record keyed by source run, phase and attempt. Store the expected commit, relevant configuration fingerprint, reason, due time and result. Claim work atomically through the existing runner. Deduplicate manual, scheduled and event-triggered checks. A restart must not reset the budget.

| Condition | Policy |
| --- | --- |
| Check timed out with no other known failure | Offer **Run check again**. For jobs explicitly marked safe to repeat, allow one automatic retry after 60 seconds, exclusive within the repository. |
| Assertion failure, unknown error, changed inputs or second failure | Stop and show evidence. Offer a follow-up on the existing branch, not a fresh agent run. |
| Agent interrupted | Preserve work. Resume only a safe pending check after a completed checkpoint; otherwise request review. |
| Release may have landed | Reuse `Runner.reverify`. For repeatable verifiers, add checks at 5, 15 and 30 minutes from failure. Never invoke the release or promotion command. |
| Login, configuration or missing program | Explain the prerequisite. No automatic retry. |

Before a check retry, require the latest unsuperseded item, unchanged job configuration, matching clean checkout and no competing work. Honor pause and cancellation. If an earlier process might still be active, stop for review. Record both attempts. A recovered pass requires review during the pilot, not automatic release.

Git evidence alone does not prove deployment. Show **On base · verification pending** unless the destination was independently verified. Use the existing `Still to ship:` contract for explicitly confirmed partial delivery; a failing verifier alone cannot become success. Escalate when the budget expires.

**Acceptance:** A timeout followed by a pass invokes one agent and two checks. A changed head prevents the second check. A simulated crash after a push, followed by simultaneous manual and scheduled verification, yields one verification and zero additional pushes.

## 4. Schedule expensive work and simplify the Inbox — 0.30–0.31

Pilot one heavy check per canonical repository and two machine-wide. Add an optional exclusive deployment resource shared across jobs targeting the same environment. Preserve existing directory locks. Acquire capacity only for the relevant phase, show the blocker and wait time, and do not charge queue time to the check timeout. Compare wait time and timeouts before changing general agent concurrency.

Derive the Inbox, CLI and API explanation from the same recovery record. **Needs you** contains decisions, blocked prerequisites and exhausted recovery. **In progress** shows the next attempt or blocking run. **Recent** retains successful recovery and the original failure. Keep manual actions available and send one notification per meaningful transition, not per attempt.

> **On base · verification pending**
>
> The change landed. The repository verifier reports an outstanding mobile build.
> Next check in 15 minutes. No release will run again.

**Acceptance:** A third heavy check waits while unrelated lightweight work proceeds. Canceling a waiter frees its place. Restarting the server preserves the next action and does not duplicate notifications.

## Rollout and rollback

1. Use isolated state, fixture repositories, a fake clock and stubbed deployment commands. Run `npm run check` for each implementation change. Test installer failures against scratch paths only.
2. Ship diagnostics first. Record proposed recovery decisions without executing them for one week. Compare them with actual operator decisions. Reconcile the installed revision through the normal pinned release path.
3. Enable retries on one trusted job. Track eligible failures, recovered checks, additional agent calls, queue wait, verification outcomes and manual interventions. Review after a week; report raw counts with denominators.
4. Stop the pilot on any duplicate external action, missing member or bypassed approval. Disable new automatic work, retain evidence and drain or split open batches before downgrading. Keep migrations additive; never roll an older writer back onto active batches it cannot understand.

**Success criteria:** Detect a damaged startup file within one awake monitoring interval. No check-only recovery starts an agent. No automatic recovery repeats a release. Every bundled item remains traceable to its outcome. Expand automation only if interventions fall without hiding real failures.
