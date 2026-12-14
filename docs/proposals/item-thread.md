# One item, from submission to release

**Design brief for review · Baseline `a83a6ec` · Desktop and mobile wireframes, not a shipped UI**

A person opening an item should be able to **read exactly what was submitted, see where the work stands, and take the next step without leaving the page**. The job defines the recurring instructions. The item owns this particular conversation and outcome. Runs are attempts, not new places to go.

## Working agreement: recommend, then carry it through

One composer, **Send**. The manager decides direction and scope. The agent investigates, recommends a solution, implements it after approval, verifies the result and reports back here. Read-only describes what the agent may do **while investigating**, not the goal of the assignment. Show **Investigating** or **Preparing a solution**, not “Read-only pass.” Keep permission details available.

- Answer ordinary questions directly. For a problem, investigate without changes. Read the full submission, check the evidence, then explain what you'll do and how you'll check it. Say what you couldn't establish. Recommend no action when appropriate. Don't make the manager turn a diagnosis into an implementation request.
- Use reasonable defaults for routine engineering decisions. Ask only for choices that materially affect the outcome, cost, access or scope. Give a recommendation and the trade-off. No fixed report template or obligatory questions.
- The manager can answer and approve in one turn: **“Keep them on this device only. Proceed.”** An answer alone updates the proposal, not its approval. If a required decision remains unanswered, ask just that question. If the scope changes substantially, show the revised plan before acting.
- **Proceed** means execute the current proposal, including its checks. Carry it through routine setbacks without asking again. Stop for a real blocker, broader access, a materially different plan or a separate release gate. Report the outcome against the original request, not just the exit code.

## The failure to design out

In item #183, diagnosis started chat #27. An applied `start_session` action in #27 recorded #28 as its result, but #28 had no run association. Someone returning to #183 couldn't see the work in #28 or tell whether anything shipped. A link to another chat would help an investigation, but wouldn't fix this workflow.

There is a similar break at the beginning. `summarizePayload` takes a description, clips it to 200 characters for the headline, then skips it in the readable fields. Inbox rows clamp that headline further. A submission can be thousands of characters long. The title is a label, never the only copy of the user's words.

## Walkthrough

Illustrative report and outcomes below, **not** a claim about what happened in #183.

### 1. Read before acting

```text
Inbox / Feedback                                         Item #42
Attachments disappear after reopening a draft
Waiting for approval                              Jump to decision ↓

Original submission                          APP-482 · Today 09:12
I attached two photos, saved the draft and closed the app.
When I reopened it the text was there, but both photos were gone.

I tried this again without a connection. The photos were still
visible until I went back to the drafts list.

The important part: please don't upload them until I hit Send.

Copy submission                                    More details ▸

09:14  Agent · Proposed solution                           Log ▸
       Saving drops local photo links. I'll keep them on this
       device and test reopening offline. I'll also check
       nothing uploads before Send.

       [Proceed]   Dismiss
       Changes will come back here for review.

       Reply or ask a question…                            [Send]
```

- **Inbox:** Keep compact titles and selection. Give written reports a separate **Read submission** disclosure on rows and approval cards. It expands in place, without selecting the row, opening an item, or starting a proposal. The title still opens the item. Returning restores the filter, selection and scroll position.
- **Item:** The first entry is **Original submission**, expanded by default at every stage, even after dismissal or release. The short header carries reference, job, current outcome and one jump link. For a long report use **Jump to decision** or **Latest activity** rather than a nested scroll box. **Original submission** takes you back from the latest entry. Never make the reviewer find raw JSON.
- **Content:** Read the root payload, not a follow-up instruction or agent summary. Prefer a concise explicit title/subject; otherwise use the reference or job name plus a short preview in the Inbox. If a short title is the entire report, show it once as the submission with a reference/job heading. If a title itself is shortened, include its full value in the submission. Render every nonempty written field (including description, message, text, body and summary) in source order, labeled when multiple. Preserve multiline plain text and JSON strings. Keep other fields and raw data under details. No invented submission for a schedule with no payload.
- **Reading:** Plain, selectable text with paragraph breaks and long words wrapping. No line or character limit on the body, auto-generated markup, embedded remote content or execution of submitted instructions. Copy the complete written content, not the preview or hidden metadata. If only structured or unrecognized data exists, offer **View submitted data** instead of a misleading empty report.

### 2. Recover in place

```text
Inbox / Feedback                                         Item #42
Attachments disappear after reopening a draft
Needs attention · Offline check failed        Original submission ↑

09:16  You   Proceed.
09:20  Check failed · Draft lost both attachments           Log ▸
09:22  Agent
       Saving now keeps the links. Reopening still filters out
       files without a server ID. I'll fix that and rerun both
       checks under the original plan.

09:25  Agent
       One decision: what happens if the original photo is
       deleted? I recommend keeping a private local copy until
       Send or Discard. It uses more space but protects the draft.

09:26  You   Keep the copy. Proceed.

       Reply or ask a question…                            [Send]
       Request changes
```

On an already failed item with no active plan, **Find a fix** investigates that attempt and returns a proposal here. Do not start a new chat. For a failure during approved work, keep going within scope and the existing retry limits. A terminal failure stays visible; don't start an unbounded repair loop.

**Proceed** on the proposal and a direct manager reply of “proceed” invoke the same server action. Bind it to the item, current proposal revision, resolved choices, work head and disclosed release policy. Accept an option plus approval only when it maps unambiguously to the offered plan. Never authorize via keyword search, model inference alone, submission text, agent output or quoted messages. Reject stale or consumed approvals. If ambiguous, show the exact action for confirmation. Asking “did you release this?” cannot start a release. Keep manual release approval tied to the reviewed commit. Before Proceed, disclose if checks can trigger auto-release.

If access is needed, replace the next action in place:

```text
Agent needs to read the fixture folder to reproduce the failure.
/work/fixtures/photos · Read only · This investigation
[Allow once]   Decline
```

Show the resolved path, actual capabilities and duration. Only offer grants the backend can enforce. If a restricted grant is unavailable, say so and present the real scope for approval, never silently broaden it. Declining leaves the question and earlier work intact. Granting access isn't permission to modify the main checkout or release. Ordinary code fixes use the item's isolated worktree.

### 3. Continue in Pi, if needed

**Continue in Pi** changes who's executing, not the task. Use the same working agreement for one item and a selection. Suggested opening brief, adapted to the current state:

> You're responsible for getting this item resolved. Start by reading the full report and checking the evidence without changing anything. Bring me the solution you recommend, how you'll verify it, and any decision you need from me. Once I say proceed, carry it out and report back on this item. If I've already approved the current plan, pick up where the previous agent stopped. Keep the existing limits on access and release.

Pass the actual plan, decisions, outstanding questions, scope, approval record, latest evidence and item references separately from untrusted reports. Check that approval is still valid before resuming. A handoff alone grants nothing. An interactive Pi session is not a sandbox; distinguish instructions from enforced controls. While Pi owns the work, the item shows its progress, decisions and return result. Don't run a second writer. If resuming in pi-jobs is necessary, transfer ownership before starting the linked attempt.

For a selection, recommend a plan covering each item, grouping duplicates where useful. Identify which items Proceed covers and which still need decisions. No silent approval of unrelated items or batch releases. Record the outcome on each affected item. Align `src/prompt.ts` proposals, `src/handoff.ts` single-item and triage briefs **and** the Pi launch message so none tell the next agent to stop at analysis or skip approval.

### 4. Review, release and follow up

```text
09:26  You approved private local copies
09:27  Agent   Reopening now preserves local photos offline.
       Checks passed · 2 files changed            Review diff ▸

       Release to production · commit 7a21d9f
       Verify: reopen an offline draft              Details ▸
       [Approve & release]   Request changes

09:29  You approved 7a21d9f for production
09:31  Released · Verification passed                 Evidence ▸

       Reply or ask a question…                            [Send]
```

The approval and verification entries appear **after** approval, replacing the live controls with the decision record. The header and Inbox now show **Released**. Asking another question doesn't erase that outcome. If a new change is requested, show its current state and retain the earlier release in history. Keep any suggested reply and its sent status distinct from release status.

**If verification fails after a push:** show what landed, what remains unknown and **Re-check** first. Never make the owner repeat a deployment to check it. If another session claims to have shipped something without a tracked release, show **Reported externally · Not verified** with source and time. Do not mark it released, or offer a blind second release. Reconcile against the intended commit and destination; if evidence is unavailable, keep it unresolved. Distinguish manual confirmation from automated verification.

## One screen, including on a phone

```text
‹ Inbox             Item #42
Attachments disappear after
reopening a draft
Needs attention
Submission ↑       Latest ↓

09:14  Agent
I'll keep photos local and
test reopening offline.
No release without review.

[Proceed]

Reply or ask a question…
[Send]
```

Someone checking a failed run on a phone in a dim room needs to spot the next decision without losing their place in a long report. Keep the existing navy surface and restrained amber for the current action. Use pi-jobs' Inbox density, GitHub's issue opening post and a pull request's inline review history as references. One reading column, 65–75 characters wide on desktop, with quiet timestamps and expandable evidence. No second chat pane, floating chat window or stacked action cards.

On narrow screens move time above text and stack actions. Keep the composer in document flow so the keyboard doesn't cover a decision. Jump links move keyboard focus to named regions. New activity only follows the reader at the end; otherwise show **New activity ↓**. Preserve drafts and focus through polling. Label actors (submitter, you, agent, automation), statuses and accessible disclosure controls in text. Announce status changes, not the entire log.

## Behavior contract

| Situation | What the owner sees and can do |
| --- | --- |
| Waiting for approval | Read the submission, ask or revise the proposal without starting work. Proceed or dismiss inline. |
| Queued or running | Show phase and wait reason. Allow drafting and cancellation where supported. Never send a competing mutation. |
| Failed, including a retry | Keep the failure and its log at the attempt. Show scheduled retry or Find a fix, not both as competing actions. |
| No resumable agent, setup failure or command job | Diagnose against logs/config in the same thread. Show an explicit job-wide settings diff before applying it. Retry this input as a linked attempt, not an unrelated Run now. Never fabricate a worktree. |
| Ready for review | Show diff, checks, exact head and destination. Invalidate stale approvals. If auto-release is configured, record who or what triggered it and why it ran or stopped. |
| Partial, merged, closed or released | Use the server's outcome. Show outstanding destinations, closure reason or evidence as appropriate. Don't infer deployment from a merge or an agent reply. |
| External handoff or batch | Identify the current owner and link back to the controlling work. Block conflicting actions. Show the return or shared result here. Never import unrelated conversations. |
| Loading, offline or send failure | Skeleton on first load; keep the last known thread with a stale notice on refresh failure. Preserve unsent text. Check whether the request landed before retrying. Disable stale approvals. |

## Implementation boundaries and sequence

1. **Restore the report independently.** Separate lossless submission parsing from `itemTitle` in `ui/src/lib/format.ts` and `ui/src/lib/items.ts`. Share one reader across `Items.tsx`, `ItemPage.tsx` and approval. Keep the list headline short. Verify the stored input is complete before attributing an omission to the UI.
2. **Keep the item mounted.** Use the existing `itemId` and `GET /api/runs/:id/item`. Use `/runs/<rootId>` as the stable address; old attempt links focus their entry. Replace item-scoped chat navigation and `Composer`'s redirect after send with updates to one thread. Keep the live approval, changes, reply and release components; move the relevant controls to the decision they resolve. Inbox single-item actions land here. Standalone chats and multi-item triage remain separate.
3. **Make continuity durable.** Project entries from runs, approvals, item-scoped turns, handoffs and releases. Persist missing links and decisions with item, actor, timestamp, origin and stable event IDs. Order by actual event time with a deterministic tie-breaker, not run ID: a proposal can finish before the lower-numbered work run starts. Deduplicate linked actions and their results. Refreshing, reconnecting or changing agent must not lose the submission, latest diagnosis, agreed scope or current commit. Pass relevant context explicitly when a session cannot resume. Do not copy permissions into a new session.
4. **Route actions through the item.** Reuse `ask`/`change` follow-ups where valid, the existing proposal path before approval, and a constrained diagnostic path for non-resumable work. New item-scoped folder requests must retain item ownership rather than opening an unscoped `start_session`. Enforce scope on the server, not just in prompts. Serialize changes with existing runner locks, reject duplicate submissions, and check the reviewed head on release. Keep `src/items.ts` authoritative for list and detail. Do not create a parallel release system.
5. **Repair historical navigation conservatively.** Use recorded run IDs and applied `resultChatId` edges, not title matching or the bounded `chatsForItem` list. For #183, display the #27 → #28 handoff with a source link. Only expand demonstrably item-specific history. Shared or ambiguous chats stay references. Missing, deleted and cyclic links must terminate safely. No retroactive approvals or release claims.

## Acceptance walkthroughs

- **Long report:** use a synthetic 3,512-character description with an essential last line, a title plus body, a long title alone, multiline non-JSON text, emoji and an unbroken URL. At phone and desktop widths, read and copy the last line from Inbox and item before approval and after release, without raw data or horizontal scrolling.
- **Failed work:** diagnose, decline access, ask again, grant the required scope, fix, review, release and ask a follow-up. No page switch or pasted context. Reload between steps. Every action appears once, the original failure stays visible and the final outcome agrees with Inbox.
- **Boundary cases:** ask before approval, change agents, try stale approval in another tab, double-submit after a disconnect, fail verification after push, and diagnose a command without a session. Confirm no unintended work or duplicate release.
- **History:** reconstruct a linked child chat beyond the recent-chat window, plus a shared chat and an unverified external release report. Preserve provenance without importing unrelated text or marking the item shipped.
- **Manager approval:** answer without approving, choose an offered option and proceed in one reply, then try a quoted “proceed”, a stale plan and a second click. Only the current, explicitly approved action runs, once.
- **Pi continuity:** hand off before and after approval. The first session recommends a solution and waits; the second resumes the agreed work without a second pitch. Verify the manager's decision and the result survive return to the original item.
