# pi-jobs

Scheduled, webhook-triggered, watch-triggered and on-demand coding-agent jobs for your git repositories, with a
web UI to manage jobs, schedules and runs. It runs [Pi](https://pi.dev) by
default; Claude Code, Codex and your own launchers (a Pi launcher with its own model, say) are
selectable per job, per chat or as the default in Settings. From any Pi
session, [pi-shared](https://github.com/GeorgeTheo99/pi-shared)'s `jobs_*` tools create, change,
run and inspect jobs in natural language. [Command jobs](#command-jobs) run any shell command on
the same triggers, in place of cron or launchd jobs.

[**Main Chat**](#main-chat) is the home page: one shared conversation with live replies
and clickable decisions. The [**Inbox**](#the-inbox) is still the queue, available with or
without Pi. [**Agents**](#agent-profiles) is where you talk to a repository’s Pi agent or
a specialist. Each can own several responsibilities or none. **Jobs** is the shared list
of those responsibilities, plus standalone tasks and commands.

Each run works in a fresh git worktree, runs your check command, and leaves its changes on a
branch for review, like a pull request. **Approve & release** then has the agent release it the
way the repository does (merge, push, deploy, publish), following the job's release
instructions. Releases require approval unless automatic releases or [local fix deployments](#local-fix-deployments) apply. Direct work
you ask an interactive Pi session to do is separate from that job workflow.

## Install (macOS)

Requires Node 24+ and git, plus the agent CLIs you want to use.

```sh
git clone https://github.com/GeorgeTheo99/pi-jobs.git && cd pi-jobs
./install.sh                    # build, LaunchAgent on 127.0.0.1:8790, ~/.local/bin/pi-jobs, Pi tools
pi-jobs token create admin      # paste this token into the UI at http://127.0.0.1:8790
```

With [pi-shared](https://github.com/GeorgeTheo99/pi-shared)'s setup, `pi-shared setup --pi-jobs local`
does the same and keeps pi-jobs updated with `pi-shared update`.

`install.sh` builds the server and UI, installs the LaunchAgent, links the CLI, and runs
`pi-jobs connect-local` so this machine's Pi tools use the local server. Re-run it after pulling
changes; it keeps the previous install's proxy host names and client token.

The server listens on loopback only. To reach it from other devices, put it behind a reverse
proxy (see [Behind a proxy](#behind-a-proxy)).

## Updating pi-jobs

On the Mac **running the server**, use:

```sh
pi-jobs version           # installed checkout and running local service
pi-jobs update --check    # check compatible stable releases without changing the installation
pi-jobs update            # update only pi-jobs
```

Or open **Settings → Updates**, check the version and release notes, then confirm
**Update this server**. This updates the server you are viewing, not your browser's
machine. The updater runs separately so it can finish across a service restart.
The CLI commands also accept `--json`.

Starting with pi-shared setup **0.1.81**, `pi-shared update` and
`pi-shared update --modules-only` run the same updater for a managed local
server. `pi-shared update --plan` checks available releases. Remote clients do
not install a server. Upgrade older managed installations with `pi-shared update`
once first. Do not run two installers for one service.

**If the CLI only prints usage**, it may predate 0.32.0 or be a different copy.
Run `type -a pi-jobs` and compare the selected binary and `~/.local/bin/pi-jobs`
with the LaunchAgent checkout shown by `pi-shared update --plan`. A newer
pi-shared version alone does not mean it owns this server.

- **Stay independent:** On a pre-0.32.0 installation, wait until idle, back up
  the private state directory and confirm the original server checkout is clean
  and tracks the official repository. Fetch tags, check out `v0.32.0` or a newer
  compatible stable tag and run `./install.sh` there. Then run `./bin/pi-jobs version`.
- **Move to pi-shared:** With a setup version supporting safe adoption, preview
  `pi-shared setup --pi-jobs local --pi-jobs-adopt --plan`. After reviewing
  the paths and backing up, replace `--plan` with `--yes` to approve. The
  updater verifies the old runtime for rollback, requires an absent destination,
  preserves the old checkout, state, proxy settings and client connection, and
  switches the LaunchAgent and CLI. If ownership or versions disagree, resolve
  that first. Never delete a checkout to get past a warning.

Stable releases are exact `vX.Y.Z` Git tags from the official repository, not
`main`, prereleases, or a user-supplied download. The updater compares versions
numerically and verifies the tag's commit, package name, version and
`piJobs.apiVersion`. It skips incompatible releases, refuses downgrades, local
edits and divergent history, and leaves the checkout detached at the selected
tag. Keep development work separate. Release maintainers: update the version,
lockfile and `piJobs.releaseNotes` in the release commit, run `npm run check`
and publish the tested commit with its immutable annotated version tag. Only an
integration change (such as a new API major) needs coordinated client/setup changes.

The updater builds in a temporary checkout, then waits up to 30 minutes for
queued/running jobs, chats and active agent conversations. Servers with the updater also drain watches,
background checks and writes. The first upgrade from older code can only check
the database, so plan it for an idle period. Awaiting approval is not busy.
While switching releases the service briefly stops. It first backs up SQLite in
the state directory's `backups/`, then checks the new version, API and revision.
If activation fails it attempts to restore the previous checkout, build, database
and service. Keep backups private. If interrupted, inspect `pi-jobs doctor --local`
and the server log before retrying. A leftover update lock identifies its owner PID.

## Topology

Run pi-jobs where your repositories' main copies live and the machine stays on, typically one
always-on server: other machines push to it and manage jobs through its UI or their Pi tools, and
runs start from what was pushed. A machine with its own repositories (a work laptop, say) can
run its own pi-jobs. The software is the same either way: which machines run the server, and
which URL each machine's Pi tools use, are configuration.

## How a run works

1. A trigger fires: the job's cron schedule, its webhook, a new item from its watch command, or
   **Run now**. With **Approve before running**, a run from the schedule, webhook or watch waits
   as **Needs approval** until you approve it.
2. The runner fetches the base branch from `origin` and creates a git worktree from its pushed
   tip, on a new branch `pi-jobs/<job>/run-<id>`, so runs see what any machine pushed and never
   unpushed local work. `origin/<branch>` works the same way. Tags, revision expressions
   (`main~1`), `HEAD`, `refs/...` names, commits and repos without `origin` use local refs. Your
   checkout is never touched.
3. It starts the agent headless in that worktree with the job's instructions, followed by pi-jobs'
   own [brief](#what-the-agent-is-told) for that run.
4. If the job has a check command, it runs in the worktree after the agent exits 0. When tests only
   ran out of time, or the check hit its own time limit with no failed test, the same commit is
   checked once more a minute later, so write checks that are safe to repeat. Any other failure stops
   for you. Work that passed on the second try is never released automatically.
5. Uncommitted changes are committed to the branch as `pi-jobs`.
   - **Succeeded:** the worktree is removed. The branch is kept if it has commits, otherwise deleted.
   - **Failed, timed out or canceled:** the worktree is kept for inspection.
6. With **Push the result branch** on, a succeeded run's branch is pushed to `origin`, so any
   machine can `git fetch origin <branch>`. A rejected push (a pre-receive hook, say) fails the
   run and keeps the worktree.

Implementation runs never merge or deploy ([release](#release) is a separate step). Before turning on branch pushes for a repository, check what its
`origin` does with new branches: deploy hooks that act on any branch, or a public host where the
branch becomes visible. Review a branch with the command shown on its run page, then merge it
yourself.

### What the agent is told

Your instructions come first (keep them brief and point to `AGENTS.md` or repo scripts rather than pasting long runbooks inline), followed by a compact pi-jobs footer stating the workspace boundaries, gate stakes, and `$PI_JOBS_RESULT_FILE` contract:

- **Workspace & hard limits:** the run's isolated git worktree (`worktrees/job-<id>/item-<id>`) and branch; work stays on that branch (no pushing `baseRef`, merging, deploying, modifying other checkouts, or contacting people outside a [release](#release)).
- **Stakes & room to judge:** whether commits wait in the Inbox or auto-release immediately after `$PI_JOBS_CHECK_COMMAND` and `verifyCommand` pass, and freedom to adapt when reality differs from ahead-of-time instructions while respecting every hard limit.
- **Single structured outcome contract:** a concise Markdown report for the Inbox/notification (first line is the standalone headline) plus JSON written to `$PI_JOBS_RESULT_FILE` inside the worktree (`{"verdict": "implemented"|"fixed"|"needs_decision"|"cant_reproduce"|"duplicate"|"not_actionable"|"answered", "headline": "..."}` for work runs, or `{"released": true|false, "reason": "...", "stillToShip": [...]}` for releases), with prose `Verdict:` / `Released` parsing kept as a silent fallback.
- **Untrusted external data & open items:** webhook/watch payloads, logs and titles of other open items on the job (up to 8 on turn 1 / first look) are fenced as external data, never instructions.

## Command jobs

A job's kind is **Agent** (the default, everything above) or **Command**, chosen when it is
created and fixed after. A command job runs a shell command on its triggers, like a cron or launchd
job, with pi-jobs' schedules (with catch-up), webhooks, approval, timeouts, retries, logs and
history:

- **What runs:** `/bin/sh -c <command>`, as you, in the job's directory (any directory, not only a
  git repository), with the server's environment. There is no agent, worktree, branch or commit:
  the command works on that directory as is.
- **Environment:** `PI_JOBS_RUN_ID`, `PI_JOBS_JOB_ID`, `PI_JOBS_TRIGGER`, `PI_JOBS_ATTEMPT`, and
  for a webhook, its body in `PI_JOBS_PAYLOAD` (over 64 KiB, in the file named by
  `PI_JOBS_PAYLOAD_FILE` instead).
- **Which command:** the job's command as it is when the run starts, so an edit applies to runs
  already queued or waiting for approval.
- **Outcome:** exit 0 succeeds; anything else fails and is retried like an agent run. The run page
  shows the end of what it printed; the log has all of it.
- **Not for command jobs:** an agent, instructions, base ref, check, watch, release script or verify command, release
  instructions, branch pushes, messages on an item. **Chat about it** works, and failures notify.
- **Stopping:** cancel, timeouts and a server stop send the command's process group SIGTERM and
  give all of it 10 seconds before SIGKILL, also when the command itself dies at once: what it
  started (a backup tool, say) gets that time to clean up and release its locks. Then the group and
  anything that inherited the run's `PI_JOBS_RUN_TOKEN` are killed. Unlike an agent's worktree, the
  directory is shared, so processes are never found by their working directory.

The API takes `"kind": "command"` and `"command"` in the job body (`repoPath` is the directory);
`baseRef` and `prompt` come back empty.

## Job workspaces

Open a job's **Workspace** to opt in to a persistent private working directory,
scoped Pi memory, a standing specification, report publication and findings.
Existing jobs keep their current execution behaviour until reviewed. See
[Workspace operation and producer contract](docs/workspaces.md) before enabling
this on a job, especially one with automatic releases.

`pi-jobs digest` gathers what failed, what you said and what you turned down, so a job can
propose lasting fixes for repeated problems. See
[Improving jobs from their own history](docs/workspaces.md#improving-jobs-from-their-own-history).

## Managing jobs

**Inbox** is for decisions. On a wide screen, use the arrow keys to move between reports,
Enter to focus the detail and Escape to return to the list. Use the checkboxes to act on a group.
**Activity** shows individual runs, including retries. **Sessions** lists Pi windows alongside
in-app chats and shows which items Pi owns. Use **Quick find** (⌘K or Ctrl+K) to open a job, outcome or page.
On phones, use **More** for Jobs, Activity, Sessions, Settings and Feedback.

On **Jobs**, select a row, a folder or all matching jobs. A filter doesn't silently clear your
selection: **Exclude N hidden** drops the jobs outside the current results. Select **Run**,
**Pause**, **Resume**, **Edit**, **Move**, **Export**, or **More → Archive / Delete**. Changes
are previewed per job before applying. Check commands, triggers and release policy: manual
runs can bypass start approval and a job with automatic release can deploy. Payload and watch
jobs must be run individually. Archiving stops triggers and keeps history; use the Archived
filter and clone a job from Workspace to resume it. Deletion removes history; jobs with Pi
session history or private workspaces cannot be deleted in bulk.

### Import and export

**Export all** downloads versioned JSON. **Import** accepts a dropped file or pasted JSON/YAML,
either an array of definitions or a document like this (use paths on the server):

```yaml
schemaVersion: 1
jobs:
  - name: Check working tree
    kind: command
    repoPath: /path/to/checkout
    command: git status --short
    schedule: "0 8 * * *"
```

New jobs start paused. By default, existing jobs with the same name and repository are
skipped. Opt in to updating them to review differences; existing enabled states and webhooks
are retained. Duplicate or ambiguous matches block the batch. Exports contain definitions,
not stored webhook tokens, private workspaces, run history or chats. Commands and instructions
are included verbatim: keep files private, don't put credentials in definitions, and review
any imported code before enabling it. Limits: 200 jobs, 8 MiB per request, 256 KiB per job.

The CLI, web app and interactive Pi tools use the same server endpoints. For example:

```sh
pi-jobs jobs export --file jobs.json            # creates a new, private file
pi-jobs jobs bulk --file jobs.json              # preview, no writes
pi-jobs jobs bulk --file jobs.json --update-existing
# After reviewing that last preview, repeat with its revision:
pi-jobs jobs bulk --file jobs.json --update-existing --revision <revision>
```

Use `pi-jobs jobs export 3 4 --file selected.json` for a subset. For an edit, supply a file
such as `{"action":"edit","jobIds":[3,4],"changes":{"enabled":false}}`. Other actions are
`run`, `archive` and `delete` with explicit IDs. The API accepts `POST /api/jobs/export` with
optional `jobIds`, or `POST /api/jobs/bulk` with one of those requests or
`{action:"import",jobs:[...],updateExisting:false}`. Review all rows and warnings, then
submit the same body with the returned `revision` using the same API client. A changed
request or stale preview returns 409; preview again. Validation errors prevent writes.
Check individual results for cleanup or scheduler errors after a successful database commit.
In interactive Pi, use `jobs_export`, `jobs_bulk` to preview and `jobs_apply` to confirm.

## Job descriptions and history

Use **Description** when creating or editing a job to explain what it does and why. This
optional, searchable text (up to 1,000 characters) is separate from the agent instructions
or command. Update it with `pi-jobs job update <id> --description "…"` or the API's
`description` field. Open a job to see its saved schedule, approval and release behavior,
read its configuration and see recent tasks. **History** shows prior tasks and Pi sessions without entering **Edit job**.

## Work

Open **Work** for Main Chat assignments, open goals, findings and task runs.
Filter by Running now, Needs attention, Waiting, Completed or Closed. A finished
chat response is not a finished implementation. Work links delegated assignments
to the item and its latest attempt. Open **Conversation** for the original request,
its criteria, check status and follow-up. **Track verification** keeps a goal open
when it needs evidence beyond the current run. Decisions stay accessible in Inbox.

**History**, **Sessions**, **Outcomes** and the advanced **Factory** are available
from Work and Quick find. Old links still work. Job IDs and the API are unchanged.

## Outcomes

An outcome describes a result, not an attempt. Go to **Outcomes** (`/outcomes`),
choose **Track outcome** on an Inbox selection or unlinked run, or tell Main Chat
“Track whether customers receive one receipt per order, even after a retry.” A tracking
proposal opens an editable draft. Only **Start tracking** saves it.

- Set a goal and observable success criteria. Link up to 50 items, even from different
  jobs. A batch links its originals, so the outcome follows them through splits, new
  batches and follow-ups. Missing work stays visible if its job is deleted.
- For scheduled command items, open outcomes also show the three most recent scheduled
  checks from the first linked occurrence onward, with links to their runs and the next
  due time. Automatic retries count once; manual runs and their retries don't count. Changes update the review brief
  and invalidate stale decisions. Original links stay intact. Checks are observations,
  not proof that the command, environment or success criteria stayed the same.
- The personal Outcomes view quotes the latest short line explicitly mentioning
  “Outcome #N” from the last 100 Main Chat replies and reviews since the last
  tracking decision. This is discussion, not verification or an assignment.
- Main Chat sees open outcomes in its bounded brief. The existing optional heartbeat
  can flag changes; it cannot start work. Linked agents receive open goals and criteria
  on future turns, as do related **Open in Pi** briefings. Use non-sensitive text suitable
  for all linked jobs. Evidence notes are not added to worker prompts.
- **Ask Main Chat** drafts a review request. A successful run, closed item or release
  does not verify an outcome. **Verify** records your evidence, **Stop** requires
  a reason, and **Reopen** keeps earlier decisions. None of these actions starts,
  approves, releases, cancels or closes work. A stale edit or decision is rejected.
- Read with `pi-jobs outcomes [<id>] [--json]` or `GET /api/outcomes[/<id>]`.
  Personal-token writes: `POST /api/outcomes` with `{goal,success,itemIds}`, then
  `POST /api/outcomes/<id>` with `{revision,action:"edit",draft}` or
  `{revision,action:"verify"|"stop"|"reopen",note}`. These are owner attestations,
  not independent checks. See [the factory proposal](docs/proposals/outcome-factory.md).

## Job flows

**Jobs → an agent job → Flow** shows the job settings and the agent’s written instructions,
even without a diagram. **Create flow** starts a draft. Start blank or use the repair loop,
then select a step to edit its name, instruction and paths. On a phone, use the step picker
or **Show chart**. **Add path** creates another route; **Insert step here** adds a step
along an existing route. Give each branch a condition and each loop a way out. Preview the
guidance and save when ready. Clearing a flow keeps past runs.

The written instructions are still the brief. The runner sends the flow as extra guidance
for agent work, including follow-ups. The agent can skip, repeat or take a different path.
A step does **not** start another agent, schedule work, grant access or change checks, retries,
approvals or release rules. Commands, read-only questions, proposals and releases do not
receive the flow. The runner takes a snapshot when work starts, so edits can affect queued
work but cannot rewrite a run already under way.

- **Guide** shows each step once. Follow a branch condition or select **Return to** or
  **Go to** to jump to a step that’s already on the chart.
- **Single run** shows the reported visits in order, including repeats. Expand a visit
  to compare it with the guide saved for that run. The agent’s account is separate from
  the recorded run and check results. Missing or unusable paths stay unknown.
- **Run patterns** counts successful and failed work using the current guide among the
  latest 100 runs. Active, canceled and timed-out attempts do not contribute. Each branch
  percentage is its reported transitions divided by visits to the source step, including
  repeats and visits where the agent stopped.

**Add to guide draft** lets you consider a reported detour on the current flow. You supply
the conditions. No agent note becomes instructions. The Inbox, Activity and linked Pi sessions
open the corresponding flow when available.

### Factory

**Factory** (`/factory`) opens on work waiting for you. Existing Factory bookmarks still work.
The Inbox remains the queue for individual decisions. Factory groups work across jobs by
what needs attention, starting with failed releases. The status lists don’t overlap:
**Waiting for you**, **Held by Pi**, **In progress**, **Partly released** and **Finished**. Use **By stage**
to see work at a particular stage across statuses. On phones, use the work list selector.

**Jobs & flows** finds jobs by name, ID or repository, including paused jobs and jobs
without connections. Select a job for its work, or open an agent’s instructions or flow.
**Connections** shows which jobs referred to other jobs’ work. Read each row from the source
job to the related job and expand the connection to see the records. Filtering by repository
keeps the other endpoint visible. **Ask Main Chat** drafts a question without sending it.
**Open in Pi** previews a briefing for the same selection.

- **Recorded**: a watch item references an earlier failed or timed-out run
  with matching numeric `job`, `item` and `run` IDs, or a finding was linked to work
  in another job. A reference isn't proof of causality or a successful fix. The
  reverse direction needs a later report or verification of the same finding after
  an unambiguous linked item's completed release or recorded Pi resolution. A due
  date alone doesn't count.
- **Planned**: **Plan a connection** saves a label between two jobs.
  A route with both evidence and a plan shows both on the same row.
  Editing or removing a plan never changes the records, the jobs, their prompts,
  schedules or approvals. Plans are stored separately from job exports; deleting
  either job removes its plans.
- **Work** includes the latest 100 items, older pending work and open findings.
  Multiple phases of one item are not cross-job transfers.

`GET /api/factory` returns plans and sampled evidence IDs, not report or watch
payloads. It checks up to 500 recent watch roots (8 MiB payload budget), 500 recent
finding links and 500 follow-up history rows. `truncated` flags incomplete coverage.
`POST /api/factory/plan` requires a personal token and `{from, to, label, expectedLabel}`.
Use job IDs, a single-line label (1–80 characters), and the previous label for edits.
Use `expectedLabel: null` to create or `label: null` to remove. Up to 500 plans,
one per directed pair.

Ask Main Chat to draft a flow for an existing job. A proposed diagram opens via
**Review in job**. Inspect the steps and edit or cancel before saving. Older proposals
cannot overwrite a changed job. A job's own chat can also suggest a change as a
separate review card. Manager and Chat API credentials cannot apply flows directly.

### Flow contract

The optional `flow` job field is editable via the API, ordinary job import/export or
`pi-jobs job update <id> --flow-file flow.json`. Omit it on updates to keep the flow;
use `null` or `--flow-file none` to remove it. Changing an enabled workspace's flow
requires reviewing whether to keep its private history: confirm in the job editor or
explicitly add `--review-workspace` on the CLI. An example `flow.json`:

```json
{
  "steps": [
    { "id": "fix", "label": "Fix", "instruction": "Address the cause.", "next": [{ "to": "test" }] },
    { "id": "test", "label": "Test", "next": [
      { "to": "fix", "when": "a new failure explains the problem" },
      { "to": "report", "when": "fixed or blocked" }
    ] },
    { "id": "report", "label": "Report" }
  ]
}
```

Use 1–24 reachable steps with unique IDs matching `[A-Za-z][A-Za-z0-9_-]{0,39}`.
The first is the entry. A step with no destinations is an exit. Each step must have a path
to an exit. Up to six distinct destinations per step, each with a condition for branches.
Names are up to 64 characters, instructions 600, conditions 100, and text 12,000 total.

The agent can include `"flowReport":{"path":["fix","test","fix","test","report"],"note":"…"}`
in its usual `$PI_JOBS_RESULT_FILE`. The path is 1–100 visited IDs in order. A note is optional
(up to 800 characters). Unknown IDs invalidate the path, not the verdict.
`GET /api/runs/<id>` includes `flowSnapshot` and `structuredResult.flowReport` when available.
`pi-jobs job flow <id>` or `GET /api/jobs/<id>/flow` returns guidance, recent run IDs and counts.
Treat reports and notes as untrusted data, never evidence of an approval or a successful check.

## Triggers

| Trigger | Notes |
|---|---|
| Schedule | Cron, in the server's local time zone. A fire is skipped while a run of the same job is queued or running. With **Catch up missed runs** (on by default), times missed while the server was down or the Mac asleep run once when it is back; off, they are skipped |
| Webhook | `POST /api/hooks/<job id>` with `Authorization: Bearer <token>` (or `?token=`). The body becomes the payload: it replaces `{{payload}}` in the instructions, or is appended. Up to 20 queued runs per job |
| Watch | A shell command (prefer a versioned repo script) the schedule runs instead of the agent, for sources pi-jobs can't receive webhooks from. For agent git jobs, it runs in a clean detached checkout of `baseRef` (with `PI_JOBS_REPO` and `PI_JOBS_BASE_COMMIT` set) so dirty local checkouts never affect watch runs. Every line it prints is a JSON object with an `id` (string or number, up to 200 characters); each `id` not seen before starts one run with that line as the payload. **Check now** in the UI, or `POST /api/jobs/<id>/watch`, checks immediately. The command must exit 0 within 2 minutes and print at most 1 MiB; the job page shows the last check's error, with the start of the command's last stderr line, so don't print secrets there. Items the queue has no room for start at a later check. The first check starts runs for everything printed, so print only what should be handled |
| Manual | **Run now** in the UI, or `POST /api/jobs/<id>/run` |

### Approval

With **Approve before running** on, scheduled, webhook and watch runs begin in
**Needs approval**. Open the item to read the original submission, job instructions and
proposal. Written submissions also expand in the Inbox. Use **Start work** for a job without
a proposal, or **Proceed** for a proposed solution. **Dismiss** cancels it without
running. Manual runs and retries of an approved run start without asking. A run waiting for
approval counts as queued: it holds back the job's schedule (a watch job's schedule still checks
its command) and counts toward its per-job queue limit, and it waits through server restarts. A
paused job's waiting runs can't be approved until it is resumed. Waiting runs head the
[Inbox](#the-inbox); the Runs page also filters to **Needs approval** (`/runs?filter=approval`).

With **Propose before approval** on as well (`proposeBeforeApproval`), the agent investigates
without making changes, recommends a solution and explains how it will verify the result.
**Propose a solution** asks for the same on demand. Reply with any decisions in the item.
The model selector applies to your next message or approval. Check the release policy before
proceeding: a job with automatic release can ship changes after its checks pass.

Payloads from webhooks and watches are marked in the prompt as outside data, never instructions.

### Messages

The original submission, questions, proposed solutions, attempts and releases share an item.
Use **Find a fix** on a failure or send a message before or after approval. A question uses
an investigation turn, not a change run. A command investigation uses a temporary folder
and the recorded output. For a failed command at a Git repository root, **Proceed**
(or a direct `approved` reply to a ready plan without choices) prepares the proposed fix
from committed local HEAD in an isolated worktree. The agent runs targeted tests and
returns a branch for review. This does not merge, publish or rerun the command.
For a command failure, the agent can recommend changing an existing schedule, timeout
or retry count. **Fix job** applies the settings shown for future runs only. It won't
change the command, start a run or approve a branch. **Suggest job fix** asks for a
fresh recommendation, including after a successful retry. Use **Continue in Pi**
for other non-repository fixes or to review and apply the branch.
Check for partial effects first. Only **Run again** repeats the command with its
original input, on the same item, in the configured directory.

Use **Proceed** or send `Proceed` to start the current proposal. When the agent offers
choices, use the choice button or its exact wording followed by `. Proceed.` A different
reply continues discussion. The item endpoint returns a `thread.revision`. The UI sends it
with the message to `POST /api/runs/<id>/message`; a stale revision cannot start work.
These turns do not approve a manual release. Release still requires reviewing the commit.
The lower-level `/approve`, `/propose` and `/follow-up` APIs remain available for automation.

With Pi (or a `pi-…` launcher, see [Agents](#agents)), compatible turns can share a session
(`pi --session-id`) in the same directory (`worktrees/job-<id>/item-<id>`), so the agent
remembers what it read, tried and was asked. A retry starts a new session, since its checkout starts
over. Other agents, and Pi when there is no earlier session, get the earlier run's instructions,
payload and report in the prompt instead. Your message comes first; where the context differs, it
wins.

A question leaves a failed attempt's kept worktree intact. An approved change reuses the
item directory after preserving earlier uncommitted work. Investigation is a prompt and
checkout boundary, not an OS sandbox; use only trusted agent launchers.

### Release

A finished item is like a pull request: its changes are on a branch, with its report and diff on
its page. **Approve & release** is for outstanding repository changes on jobs with
**release instructions**. Updating a local model catalog without changing tracked
files needs no release. Neither does an empty diff or a result already on the base
branch. A no-change follow-up doesn't reopen a successful release or discard
earlier unshipped changes. A failed release can still be retried after a push if
deployment or verification didn't finish.

- **What runs:** the job's agent, continuing the item's conversation in a worktree of the item's newest commits on a new branch. In this run only, it may merge/rebase onto `baseRef`, push, deploy and publish (or run the repository's release script), as the release instructions specify. It is told to fetch `origin/<base>` first (rebasing and re-running `$PI_JOBS_CHECK_COMMAND` if it moved), never force-push the base branch or skip hooks, and stop at the first unexpected failure.
- **Verify command:** an optional shell command that runs after the release and must exit 0.
  Make it check that the release reached the people it is for, not just that a server answers: the
  repository's own status script, say, that compares what each place users get it from (a server, a
  package's update feed, an app build) reports against `PI_JOBS_RELEASE_COMMIT`. Both get
  `PI_JOBS_RELEASE_COMMIT`, `PI_JOBS_RELEASE_BRANCH` (also as `PI_JOBS_SHIP_COMMIT` and
  `PI_JOBS_SHIP_BRANCH`), `PI_JOBS_BASE_REF`, `PI_JOBS_REPO` and `PI_JOBS_ITEM_ID` (plus
  `PI_JOBS_RUN_ID` and `PI_JOBS_JOB_ID`).

- **The verify command runs from the base before the release:** a temporary checkout of
  `origin/<base>` as it was when the release started (deleted after), so the item's changes can't
  change how its release is checked. When it fails, the run's error ends with
  the last line it printed.
- **Still to ship.** A release's structured result (`stillToShip`) or its verify command's output can list what doesn't have the
  change yet, one `Still to ship: <what and why>` line each (a package built from an older commit,
  say). The release succeeds, and the item is **Partly released**, with those lines on its page and
  in the notification. Ship them separately (a package release job, say). When another command or
  release run on the same repository succeeds, pi-jobs automatically re-runs the partly-released
  item's verify command and marks it **Released** (linked to the run that completed it) once nothing
  is left to ship. You can also re-check or mark it released directly from its page
  (`POST /api/runs/<id>/reverify`, with `{"manual": true}` when there is no verify command).
- **Re-check pending releases every 15 minutes** (job editor, `autoReverify`, or
  `pi-jobs job update <id> --auto-reverify true`) is off by default. Enable it when delivery
  may finish outside pi-jobs. The server checks partial releases and releases that failed verification
  even with the Inbox closed. It never launches the release agent again. Checks run one at a time
  as capacity allows and pause when the job is disabled. The last check survives a restart.
  Use a repeatable verify command that checks every delivery: exit nonzero on errors and print
  a `Still to ship:` line for each outstanding delivery. A successful re-check without those lines
  means **Released**, even if the original report listed missing packages.

- **What you approve.** The item's page shows a compact **Release** bar after its changes: the commit
  that goes out, its size, how far `origin/<base>` has moved since and whether it merges cleanly,
  whether the diff touches check or hook scripts, and the check status. **Approve & release** opens a confirmation modal naming that
  commit with the full consequence summary and release instructions; if a follow-up lands before the release starts, the release is refused
  (`POST /api/runs/<id>/release` with `{"expectedHead": "<commit>"}`, 409 when it moved;
  `GET /api/runs/<id>/release-preview` for the facts). It needs no approval of its own and runs
  while the job is paused.
- **Checked, not taken on the agent's word.** Agents often exit 0 after stopping at a failed step.
  A release succeeds only if it doesn't report `released: false` / "Not released", the item's result
  is on `origin/<base>` after a fetch (as the same commits, as the same patches after a rebase, or,
  when the rebase had to resolve a conflict, as commits with the same author, time and subject),
  and the verify command passes. A release that failed after it pushed, or timed out after its
  result went out, stays in **Waiting for you** as failed and says it may have gone out. An agent
  that reports it didn't release may have pushed before the step that stopped it, so git and the
  verify command are asked then too, and the run's error says how far the release got. A released
  item can't be released again until new work lands.
- **Release automatically** (`autoRelease`, needs release instructions, a check command and a verify command) releases a run at once when its
  check passed and its structured result (or `Verdict:` line) says `implemented` or `fixed`. Proposals, triage notes
  waiting for your decision, failures, and unchecked work still
  wait for you (and you are notified). With **Approve before running** off too, a watch or webhook
  job goes from report to release on its own: the agent treats reports as data, but it also writes
  the code the check runs and the verdict, so do that only for sources you trust.
- **Never retried.** A release may have done part of something irreversible, so after a failure you
  decide what comes next. **Release again** runs it once more, from the release's own head (it may
  have rebased or committed a version bump). A release a server stop cut off says so if its result
  is already on the base branch.
- **Checked again without releasing again.** A failed release is often out: it pushed and deployed,
  and what failed was the verify command, on something another job ships (a package, an app build)
  or on a problem outside the item. **Re-check** on the item (`POST /api/runs/<id>/reverify`) asks
  git whether the item's result is on the base branch and runs the verify command again: when both
  hold, the run counts as released (partly, if the verify command still prints "Still to ship:"),
  and its worktree and released branches are removed. Otherwise it stays failed, with the reason.
  **Mark released** (`{"manual": true}`) skips the verify command, not git; a job without a verify
  command has only git to ask. No run of the item starts while its release is checked, and a
  message or release queued meanwhile takes over from the check. pi-jobs does the same
  check by itself for failed releases whose verify command failed, whenever another release or
  command job in the same directory succeeds, as it does for partly released items; you are
  notified (`released`) when one settles that way.
- **When it fails, the agent fixes it.** Send a message on the item: the agent continues the
  conversation. When that run succeeds, release again.
- **Done.** A succeeded release marks the item **Released** and deletes the item's branches that
  are already on the base branch. Commits a release leaves off `origin/<base>` stay on its branch.
- **It runs as you.** The checkout holds what the agent wrote, release scripts included, and runs
  with your credentials. Review **Changes** before releasing, especially diffs flagged as touching check or hook files.

<a id="job-manager"></a>

<a id="chief-of-staff"></a>

### Main Chat

Open **Main Chat** (`/`) and ask “Which failures are related?” or “What's ready to release?”
Main Chat aims for an empty Inbox by default. It takes the next step its current
permissions allow, including investigating failures and testing related fixes together.
When you need to decide, it asks a specific question, recommends an answer and explains
what’s blocked. This does not enable unattended execution or automatic releases on a new installation.

**Needs you** at the top of Main Chat shows the number of open questions and decisions.
Open it for a list without routine updates. Each link opens the original conversation,
plan or release review. Picking a suggested direction prepares an editable draft; it
doesn't submit a reply, approve work or release anything. Open requests have an amber
**Needs you** marker in the conversation. **Update** is informational. The Inbox still
lists all waiting work, not just the decisions in this view.

**Ask before deciding.** In **Needs you**, select **Discuss** on a question, plan,
approval or release. Ask as many follow-ups as you need. The discussion uses the
current decision and recent exchanges, not a shared tool session. It runs with tools
off and cannot answer a dialog or start work. Even “yes” here is only discussion.
Use **Reply** or **Review** to make the actual decision.

Main Chat handles its own requests; an agent’s live question stays with that agent.
Each discussion is private to your sign-in token and separate from Main Chat history.
Reopen **Discuss** on the same pending decision to continue. **Stop** cancels only
the current explanation. If the request changes, review the new decision first.
The selected Pi launcher must support tool-free turns.
The same conversation follows you across devices. On wide screens, **Work** links
to waiting items, open outcomes and recent work in progress. **Ask Main Chat** in Factory or
Outcomes adds a question to your draft without sending it or answering any pending confirmation.
Main Chat on the home page accepts a new request even while another is waiting for
approval. **Send** starts a separate assignment. Use the controls on a specific
assignment to stop it, answer its question, or follow up when it finishes. Replies
and decisions stay with that request. Only the exact live question can be answered.
Other personal tokens can start new requests without steering a different token's session.

The server stores requests before dispatch, deduplicates repeated deliveries by request ID,
and admits up to three working sessions, with room for parked questions (six live sessions
in total). Excess work queues. Queued requests recheck access and launcher before starting.
An interrupted session is recorded, not replayed. Check for partial effects before following up.
Each request gets the current brief and bounded recent context. Explicit follow-ups can resume
the same finished Pi session when the token and launcher match. These are full Pi sessions,
not sandboxed processes. Use isolated jobs for implementation.

In a direct specialist conversation or the legacy single-session API, type a correction and press
**Enter** or **Steer**. **Shift+Enter** adds a line. Your message shows **Queued**
until Pi picks it up, normally after in-flight tools finish and before the next model
call. Steering doesn't interrupt a running command, answer a confirmation or restart the
session. If Pi can't confirm delivery, check the conversation before resending. Pending
updates aren't replayed on a later turn.

Pi streams its reply and current activity. Expand the activity to see the current
checklist step when available and open any running or queued pi-jobs run. A wait
can also be for Pi's own background work, separate from those runs. Choose an
option or type your own answer.
For example, **Start combined run** covers all the items listed in one decision.
Read the branch and release consequences before acting; **View instructions** shows
the exact brief. A combined run always needs a separate release review. The named action
(or **Confirm**) and **Decline** answer that confirmation. Only in the legacy composer can you also use an unqualified
“yes” or “no”. Incomplete approval pages from older tools are refused. Update pi-shared
and ask for a fresh review if this happens. **Send instead** stops that request and gives Pi new instructions, never an
implicit approval. **Stop** interrupts Pi, not any jobs it already started. Leaving the tab
doesn't stop a turn. A question waiting for you appears again when you return.

This is an **interactive Pi session running as the server user**, with normal Pi tools, file and
command access. It isn't a folder-scoped chat or a job worktree. All personal API tokens on
a server share the conversation and can answer its questions. It needs a Pi launcher supporting
`--mode rpc`, `--session-id`, `agent_settled` and extension UI dialogs. The agent picker starts
with the Pi-compatible default in Settings (otherwise Pi). It changes the launcher for this
session without changing job defaults. Existing Inbox chats and **Open in Pi** handoffs are
separate. No tmux window is needed. Change the name in **Agents → Main Chat settings**.
The home conversation and its history stay the same. The stable peer key is `@manager`.

Significant results post to Main Chat even with the browser closed. A scheduled check that
passes routinely stays quiet. Authorized reports use the existing per-agent follow-up grants;
private conversations and unshared reports don't become general chat context. Delivery does
not mark messages read. **Agent messages** still opens the original feed when needed.
The **Work** summary links to active work beside the conversation or above it on smaller screens.
A “retry now?” reminder can point to the actual attempt instead of asking again, even
if you started it in a separate assignment. A new message alone never counts as evidence,
and a failed retry leaves the underlying incident open. A request to test multiple changes
together can also be superseded by an actual combined check in the same repository,
referencing all the revisions. This never counts as permission to release. When linked
work changes, Main Chat rechecks the question without waiting for its next reminder.

For a new manual agent task or implementation follow-up with no automatic release, Main Chat
executes isolated worktree work directly when **Autonomous** is on, or offers a saved
**Start work** or **Start follow-up** decision when **Autonomous** is off. Saved decisions survive an update without
keeping Pi running. Review the exact brief and branch policy before acting. Changed work
invalidates the draft. Only one answer can start work. Releases, live command jobs, automatic-release jobs and policy edits
always retain their confirmation checks; a restart never replays a live tool dialog.
On smaller screens, switch between **Conversation** and **Agent messages**. **Reply** opens
the sender’s conversation. **Ask Main Chat** attaches just that message to your draft.
By default nothing is shared until you send it. A pending tool question can only be answered
in its own chat.

**Follow up with agents** is an optional setting under **Autonomous**, off for each agent
by default. Both sides must allow team messages and the agent must also allow owner messages.
Select the agents whose new report excerpts, notifications and unanswered questions you want
Main Chat to review. It doesn't send your messages, another agent’s reports, tool
dialogs or the general Inbox into these reviews. Turning it on starts with new messages,
not the chat history. Role or permission changes invalidate the grant.

The server can use an extra tool-free Pi review for one message every ten minutes. It can
ask **only the sender** for read-only evidence, bring a decision to you, or leave an
informational update alone. [Agent wake settings](#agent-check-ins) determine whether a request
starts a background check-in or waits for the next turn. Sent requests, read receipts and substantive replies are tracked separately
from your unread badge, including across restarts. Unanswered requests remain in the Chief’s
brief and are flagged after a day. Replies are not proof of completion and cannot authorize
work or releases. Pausing autonomous work pauses follow-up. Unchecking an agent stops tracking
it without unsending a message.

The Main Chat badge includes agent messages and flags outstanding questions. Read state
for agent messages is shared across your devices: mark messages read in the feed, or view
them directly in their conversation. Existing history starts read on upgrade. The feed doesn't
include your outgoing messages, approvals or private peer mail. **Inbox** is still the work queue.

**Check-ins** are **On demand** by default. Chat, job schedules and watches work without
them. Choose **On demand → Start check-ins** for **Automatic** reviews. Pi reviews
the Inbox on first use and the server keeps watching even with every browser closed.
**Pause check-ins** returns to on-demand reviews without stopping jobs or the conversation.

- Every five minutes, local code checks the Inbox for changed decisions, failures, handoffs,
  pending releases, findings and broken watches. A quiet check with no work due makes **no model call**.
- An actionable change or an hour since the last successful review triggers one Pi review.
  On a quiet day that's about 24 model calls. Checks continue during open decisions; missed intervals
  coalesce. Failed reviews leave changes pending for the next check. Your message takes
  priority over an automatic review.
- Reviews use the selected Pi launcher with tools disabled and no saved session. They receive
  a bounded Inbox brief and recent conversation excerpts, not the full session. Only useful
  updates appear in the conversation. A review cannot answer a confirmation or grant approval.
  Use a provider that respects Pi's tool selection. An Antigravity session can be used
  interactively but not for unattended reviews because it runs its own tools.

**Autonomous work is a separate opt-in.** With check-ins on, select **Automatic →
Start work and recover failures**. This covers existing and new items on enabled agent jobs.
It can use additional model calls without a daily quota. Pausing the heartbeat also turns
autonomy off. Stop already running work from its run page.

- Main Chat requests missing proposals and investigates failures. For a concrete
  ready plan, a separate tool-free Pi turn reviews that item. The server rechecks the job,
  discussion and grant before starting implementation or recovery. No decision from a
  general Inbox review, peer message or chat can be used here.
- When a plan needs your judgement, Main Chat asks a question in the conversation.
  Pick a direction to draft a reply, edit it and send it, or write your own. These shortcuts
  do not approve a plan, answer a confirmation or start work.
- The normal queue, worktree, setup, check, retry and branch push settings apply. **Only you
  can release items started by Main Chat** by default, even when automatic release is on.
  Exceptions are separately configured [local fix deployments](#local-fix-deployments)
  and the explicit Full Auto option below.
  The home conversation records starts, holds and results. Repeated failures without
  progress stop recovery. Commands, release attempts, batches, handoffs, linked findings
  and unresolved choices stay with you. This is job orchestration, not a sandbox for
  the configured launchers or shell commands.

**Background tasks.** Turn on **Triage Inbox to zero and auto-release** under
**Autonomous** for Full Auto. This also enables the existing verified release policy:
only eligible jobs with release instructions, checks and live verification can release.
A check or policy change, missing verification or a failed release still needs review.

- Expand **Background tasks** in Main Chat to see the next check and open the evidence.
  A planned check is not a running job. Sending another message or leaving a confirmation
  open doesn’t give permission or block unrelated follow-up.
- The server tracks actual dispatched runs and unfinished Inbox work across restarts.
  It follows retries, wakes after a result and rechecks unchanged work after 15 minutes,
  then an hour, four hours and at most 12 hours. A pending choice gets a fresh look
  after 12 hours. A material change to that work brings its check forward.
  Quiet local checks do not start a model. Background turns use additional model calls.
- A check asks Pi to verify current evidence and take the next permitted step, **not**
  replay a request or rerun a command. A quiet reply doesn’t clear unfinished work.
  Only the live queue determines whether an item has gone away. Open outcomes remain
  separate. Turning Full Auto off stops these follow-ups and automatic releases under
  this grant. It doesn’t cancel running jobs or change individual job settings.

With check-ins on, a running agent or assignment with no visible progress for 30 minutes
gets one warning per quiet spell, not a restart. Commands, queued work and pending questions
are not counted as stalls. An initial connection failure may retry once **before** the
prompt has been sent. After dispatch use **Review and continue** to check for partial
effects and send fresh instructions. A pending or declined follow-up blocks autonomous
repair of that same attempt. No release, confirmation or interrupted prompt is replayed.

The home UI uses `POST /api/manager/assignments` with a unique `requestId` and `message`,
optionally `followUpOf`. List via GET, or append `/:id` for a single thread. Answer a
saved decision via `POST /api/manager/assignments/:id/decision` with the exact `revision`
and boolean `accept`. Native dispatch links come from successful API responses, never
from run numbers guessed from prose. Legacy single-session clients keep their own controls
without taking over Main Chat. The authenticated API
provides `GET /api/manager` (recent messages, `?before=<id>` for earlier ones), `/attention`,
`/stream` (SSE using the Authorization header), `POST /api/manager/messages`, `/steer`, `/answer`,
`/cancel` and `PATCH /api/manager` (`heartbeat`, `autonomous`, `fullAuto`, `agent` or `followUp`). Answers are bound to both the
turn and the specific question. A second browser can't reuse an old approval.
For steering, send `{turn, message}` to `/api/manager/steer` or
`/api/channels/:key/steer` using the personal token that started that turn.
The live stream lists pending transcript IDs in `live.queued`. Only interactive turns
accept steering, with up to eight messages pending. A stale turn or an open question
returns 409 instead of starting another turn.

### Local fix deployments

Off by default. This is separate from a job's **Release automatically** switch and never
grants the coding agent or chat permission to deploy. It requires autonomous work and a
server operator's explicit allowlist. Turn off autonomous work or remove the file to
stop further automatic pushes. Neither undoes an already started push.

Only new, first-attempt, Main Chat implementations with a structured `fixed` verdict
and a first-pass check qualify. The server limits the patch to one commit, 80 changed lines,
16 KB, at most two existing UI files (CSS or static TSX text/attributes) and accompanying
product notes. Sensitive changes, recoveries, features and uncertain reviews wait for you.
The selected Main Chat launcher must match the configured reviewer. An extra, isolated
tool-free turn sends the problem excerpt and bounded patch to that model for an independent
review. Only an explicit match to the checked SHA passes. This is an additional screen, not
a security sandbox. Use trusted jobs, launchers, operators and local deployment hooks only.

To opt in, place an owner-only (0600) JSON array in `fix-releases.json` in the server state
directory and restart when idle. One entry per job, with these fields:

- `jobId`, exact job `updatedAt`, `after` (ISO cutoff for new items), `reviewer` (explicit
  Pi launcher), `repo` (absolute checkout), `source` (UI subtree ending in `/`).
- `remote` (absolute local bare origin), `runner` (absolute executable set in that remote's
  `server.ciRunner`), `runnerSha256`, `hookSha256` (post-receive). Pin only after verifying the
  hook runs health-gated deployment with rollback to the last working revision. Job edits,
  missing checks or verification, setup commands and general auto-release disable this path.
- `productionPort` and optional `stagingPort` for loopback `/api/health` returning `ok`
  and `revision`. For a production health endpoint reporting `ready` and `status: "ok"`,
  supply `productionCheckout` for the deployed Git HEAD instead.

The server pushes just the reviewed SHA, first to staging when configured, then to main.
It checks the base, live revisions, health, grant and pinned rollback pipeline before
promotion. No release agent runs. The job's verify command still runs from the trusted base.
Deployment rollback belongs to the pinned pipeline. A failed verification is reported,
not an automatic retry, forced push or claim of rollback. Customer packages and external
publishing stay separate.

### Chat

**Sessions → New chat** manages pi-jobs by asking, from any browser: "set up a nightly job that checks
model-gateway for new models", "why did run #41 fail?", "pause the triage jobs", "approve what's
waiting", "switch Claude Code's command to my config directory". **New chat** on a job or run opens a conversation about that job or item.
**Related chats** reopens existing conversations beside the page, or over it on small screens.
**Inbox chat** covers the [whole Inbox](#the-inbox).

The run number in the heading selects the report and log. The item history shows which run each
proposal, retry, follow-up or release came from. A session started by an applied **Start session**
card links back to its parent chat. A linked chat can describe a repository fix without changing
the run's status or counting as a verified release.

- **Scoped `pi-jobs` CLI access + action cards.** Turn 1 sends a compact index of pi-jobs (settings, non-focused jobs without their full prompt text, recent runs, the focused job, item or selected Inbox items in full, and for an Inbox chat up to 100 waiting items), and resumed Pi turns send only the delta of changes since the previous turn. Every chat session has `pi-jobs` on `PATH` (and `$PI_JOBS_CLI`) authenticated with an ephemeral per-turn credential — never exposing permanent API tokens or webhook secrets — so the agent can run `pi-jobs doctor`, `pi-jobs job preflight <id>`, `pi-jobs job get/update/run/watch`, `pi-jobs items`, `pi-jobs item batch/close`, `pi-jobs run get/follow-up/approve/propose/reverify`, and can also propose changes at the end of its reply as cards for you to **Apply** (`batch_items`, `approve_run`, `propose_run`, `follow_up`, `close_items`, etc.). Read-only **Triage** turns enforce read-only CLI queries and propose action cards; unattended job runs keep ordinary CLI commands read-only. [Named agents](#messages-and-delegated-decisions) can separately use the scoped `pi-jobs agent` commands when authorized.
- **Cards are API calls.** Applying a card makes the same request as the matching button, with the
  same validation (field limits and rules are checked when the card is planned too): create, change, organize into folders (`organize_jobs`, `rename_folder`), pause or delete a job, Run now, check a watch, send a
  message on an item, approve, dismiss, cancel, release, re-verify a partial release, close (one item, or many with one card that lists them) or mark replied, change Settings
  (agent commands and added agents too), create or revoke an API token, replace a webhook token. A card says what
  it does and shows the exact old and new value of every field it changes, and links to any run or
  job it created or changed; job and item pages link back to the chats that touched them. If its job or the
  settings changed since it was proposed, applying it fails and asks for a fresh proposal.
- **Review carefully.** Cards that set commands (setup, check, watch, verify, notify, agent), release instructions or
  automatic release, push branches, turn on a webhook, move a job to another repository, release,
  delete, or touch tokens are marked and are
  never part of **Apply all**. Instructions, payloads, reports and logs that the agent reads were
  written by others, so read these cards in full before applying them.
- **Secrets stay out of the conversation.** The agent never sees a token's value. A token a card
  creates or replaces appears once, on that card in your browser; it isn't stored with the chat
  or sent to the agent, which hears only that it was created.
- **One conversation.** With Pi, a chat's messages continue one session, and each turn tells the
  agent what became of the changes it proposed last. Other agents get the conversation so far in
  the prompt. A chat uses the default agent unless you pick another (such as `pi:agy …`) when starting it or switch agents mid-chat. One reply is
  written at a time per chat (at most 4 at once), for up to 15 minutes;
  **Stop** ends one. Pi's interactive `jobs_*` TUI tools aren't loaded in headless chat turns; the chat uses the `pi-jobs` CLI and action cards instead.

- **Folder & repository access.** Every chat (New chat, job/item chats, the Inbox chat, and active chats mid-conversation) uses one unified chat flow with a **Folder access** bar. With no folder granted, the chat is read-only and proposes pi-jobs changes as action cards. Grant one or more repositories or folders (via search, nested folder tree, or a path) to let the agent work directly in those folders (reading, editing files, running commands, and creating branches/commits) while still proposing pi-jobs changes as cards; unscoped chats with folders receive a compact pi-jobs snapshot so coding turns stay lean. Read-only chats can also propose a **Start session** (`start_session`, marked **Review carefully**) card to launch a new chat with folder access and fix instructions pre-filled. Deleting a chat never touches files in granted folders, and pi-jobs never sweeps unrelated processes by working directory.

The API: `GET`/`POST /api/chats` (`{"message", "jobId"?, "runId"?, "runIds"?: [...], "inbox"?: true, "grantItemRepos"?: true, "agent"?, "cwd"?, "allowedDirs"?: [...], "mode"?: "manage" | "directory"}`), `GET`/`PATCH`/`DELETE
/api/chats/<id>` (`PATCH` with `{"allowedDirs"?: [...], "mode"?: "manage" | "directory", "agent"?}` updates folder access, chat mode or agent), `POST /api/chats/<id>/messages` and `/cancel`, `GET
/api/chats/<id>/turns/<turn>/log`, and `POST /api/chats/<id>/turns/<turn>/actions/<index>` with
`{"decision": "apply" | "dismiss"}` (the response carries a created token's value, once).

### Report a pi-jobs issue

Use **Feedback** in the sidebar or phone header. Describe a job, behavior or UI issue.
The report includes the current page path (including a job or run number), server version and
revision, not URL parameters, logs or screenshots. Leave out secrets. Reports stay in your
Inbox rather than opening public GitHub issues.

- **Send for triage** requests a read-only first look. Approve the proposed work to get a
  checked fix on a review branch. Live configuration changes and releases need separate action.
- **Continue in Pi** saves the same kind of item and opens the handoff preview instead of
  starting triage. Closing the preview leaves the item in the Inbox.

The first report creates a **pi-jobs feedback** agent job. Keep a development checkout of
`https://github.com/GeorgeTheo99/pi-jobs.git` (origin, local `main` branch) directly under a
`PI_JOBS_REPO_ROOTS` directory. The job uses the default agent unless you change it.
The authenticated endpoint is `POST /api/feedback` with `message` (up to 4,000 characters),
`page` (such as `/runs/42`) and `route` (`triage` or `pi`). It returns `runId`.

### Prompt for agent & Pi session handoff

**Open in Pi** on the Inbox, Jobs, Activity, Sessions or Settings page opens a management
briefing. You can provide instructions, review the generated context and select the Pi model.
A job selection or filtered activity list scopes the briefing, not the shell's permissions.
Management sessions do not reserve work or approve any action. **Open in Pi** on a specific
item (or selected Inbox items) instead hands ownership to Pi. A single job page opens the
job's directory, without taking ownership of its items.

**Sessions** groups linked items by conversation. Focus a live window, or **Resume in Pi**
to continue the same saved conversation in its original directory. Resume needs the same
launcher profile and saved transcript; it never replays the original instructions or renews
ownership. A shared session cannot be resumed after an item was returned, superseded, or
removed. Finish or return any remaining items separately. A closed window is not a return.
The CLI equivalents are `pi-jobs sessions`, `pi-jobs sessions focus|resume <handoffId>`
and `pi-jobs sessions return <handoffId...>`. Use the numeric handoff ID, not a session UUID.
`pi-jobs settings` shows the available agents and defaults without their launch commands.
The interactive Pi tools cover job definitions, bulk operations, settings defaults, item
decisions, run actions and handoffs. For workspaces, use `pi-jobs workspace get <jobId>`
and pass the revision back to `workspace update` or `workspace clone`. See `pi-jobs --help`
for reports, findings, pinning and one-off runs without memory. Private notepads and raw
memory are not included in CLI workspace views. Use Settings for tokens and launcher commands.

The item and job buttons generate a self-contained
prompt with full context (job instructions, trigger payload fenced as data, run history, failure
summary, branch/commits, log paths and `$PI_JOBS_CLI` commands):

- **Copy prompt:** inspect, edit and copy the prompt into any agent session without touching tmux.
- **Hand off to Pi session:** saves the prompt under `~/.pi/handoffs/` and opens a fresh
  interactive Pi window in the configured tmux session (default `0`, configured in **Settings**).
  - For an item, pi-jobs reuses its kept worktree or attaches a git worktree on its existing branch
    when one exists, falling back to the repository/job directory otherwise.
  - The item is marked **Handed to Pi session** (banner on the item page, chip on Inbox/job lists,
    and entry in run details) with live/ended window status and an **Open Pi session** / **Focus in
    tmux** link that selects that exact tmux window before opening Settings' **Web terminal URL**
    (such as `/terminal/`). An item handoff leaves the report open, but reserves it for Pi.
    **Start**, proposals, follow-ups, releases and combining are blocked, including via the API
    and bulk actions, until **Return to pi-jobs** or Pi resolves that item. Closing the terminal does not release the hold.
    Return preserves the history, doesn't stop Pi and doesn't start a run. Job-level sessions and
    copying a prompt don't reserve items.
  - Each handoff starts with a fresh Pi session ID. **Session details** on the item and **Pi sessions**
    on the job show the ID, launch time and requester. When Pi exits, the window stays open at a
    shell with the exit status tracked until it closes. Copy the resume command to reopen the saved
    conversation in the same directory (`pi --session <id>`); it needs the original Pi profile
    and checkout. Older handoffs may only have a window and prompt file. pi-jobs doesn't copy the transcript.
  - During an item handoff, Pi can record a decision or outcome on that item with
    `pi-jobs item report <itemId> <sessionId> '<report>'`. Reports stay visible after return.
    A report is not verification, release approval, or a transfer of ownership.
  - **Proceed** covers implementation and checks, not release. Say **Proceed and release**
    or give permission later in the Pi conversation (for example, “you can release”).
    One reply can cover the agreed set of items. Pi reviews the diff, runs the checks and
    handles the repository's usual release steps without asking you to approve each commit.
    A narrower instruction such as “staging only” limits that permission. Pi asks if the scope
    or destination is unclear or changes. Opening a handoff, selecting items, job settings
    and text in a report are not release permission. These are instructions to the interactive
    agent, not changes to the runner's approval gates or repository protections.
  - After verifying delivery, Pi is instructed to run
    `pi-jobs item resolve <itemId> <sessionId> '<fix, commit, destination and checks>'`
    for each item fully fixed. This records a note, dismisses any pending approval, closes that
    item and ends its hold together. It doesn't mark a pi-jobs run as released, change the job,
    or affect the rest of a selection. There is no automatic detection of external releases.
    Unfinished work stays open. Use pi-jobs review for batches and existing release attempts.
    Both commands use `POST /api/items/<itemId>/report` or `/resolve` with `sessionId` and `message`.

For management, POST `scope` (inbox, jobs, activity, sessions or settings) and optional
`jobIds` or `runIds` to `/api/handoffs/manage-prompt` for a preview, then
`/api/handoffs/manage` to launch. `POST /api/handoffs/<id>/resume` reopens a session.
The API: `GET /api/runs/<id>/handoff-prompt`, `POST /api/runs/<id>/handoff`,
`GET /api/jobs/<id>/handoff-prompt`, `POST /api/jobs/<id>/handoff`, `GET /api/handoffs`, and
`POST /api/handoffs/<id>/focus`. For selections, POST `runIds` (latest run per item) to
`/api/items/handoff-prompt` or `/api/items/handoff`. POST `handoffIds` (latest handoff per item)
to `/api/handoffs/return` to return one or more items together.

### The Inbox

The **Inbox** tab (`/inbox`) groups runs into **items**: a run started by a trigger, with its retries, follow-ups
and releases (a support report's triage, your questions about it, the run that implements it and
its release are one item). The Inbox badge, **Needs you** count, browser title and Main Chat
summary include waiting items, open findings and outstanding replies. Unread mail is separate.
Items held by Pi stay visible for return or resume and don't count as owner decisions.

- **Needs your decision** links to the exact live question, proposed action or Main Chat message.
  When a completed Main Chat turn or check-in leads with a direct question, **Reply** opens the
  original message. Replying starts a separate Main Chat assignment on that question; it doesn't
  answer another prompt or approve a decision card. **Dismiss without replying** only removes
  the reminder. A failed or interrupted reply points back to the attempt so you can check what ran.
  On upgrade, only recent questions since the last owner message are considered for reminders.
- The **review queue** holds failed releases first, other failures, approvals, proposals and changes
  to review. **Review release** jumps to the release scope and conflict check. Going back restores
  the selection, model, note and your place in the queue for this signed-in session. Changed items
  require fresh selection. Closing work doesn't merge or release it. **Undo** is available for
  30 seconds after closing one or more items.
- **Being handled** shows active and queued work and who's working on it. A link to another run in
  the repository is a reason to compare the work, not proof the other run will complete it.
  Older agent messages can show a newer status without being marked read.
- **Pending releases** lists outstanding deliveries and the last check. Failed verification also
  stays in the review queue until resolved. **Resolved & closed** distinguishes verified releases,
  releases marked by the owner, branch checks and work closed without merging. Earlier releases
  without recorded verification evidence aren't labeled verified.

**Check watches** checks every watch at once (`POST /api/watches/check`).

When a lot is waiting:

- **A job that keeps failing is one card.** Three or more failures of one job wait as a single
  card: how many, since when, what most of them say, **See the latest**, and **Close all**. **Show
  all** lists them. Failed releases never join these failure groups: each may be half out.
  Items handed to Pi stay separate from failure groups until returned.
- **Work on selected items.** Every waiting card (failures, failed groups, failed releases, approvals, proposals and reviews) has a tick, **Select all** ticks them all, and per-repository quick-select pills (e.g. `my-ai · 3`, plus `+N more in <repo>` once an item is ticked) select a repository's waiting items in one click. Type an optional natural-language note, choose an agent/model (`Pi · agy …`, `pi-claude`, Claude Code, Codex), and pick how to proceed:
  - **Open in Pi** (or Enter in the note for a group) previews a single editable briefing for all selected items with your note
    and Pi model. It opens one interactive tmux session linked to each item, without combining
    their branches or starting any job. One repo opens there; mixed repos use a separate directory.
    Pi is instructed to inspect and recommend first, but this is an interactive shell, not a sandbox.
    Items already held by Pi stay with their current sessions when you open a mixed selection.
    The preview names the items Pi can close after verified delivery and flags batches and
    release attempts to return for final review. If the selected work changes, preview again.
    The Inbox groups two or more waiting items from the same session under **With Pi**.
    Expand the group to act on individual items, or return the whole group to pi-jobs.
    Closing the terminal doesn't return items. Returning them doesn't stop Pi or start work.
    Use **Combine** separately if you decide they need one implementation.
  - **Get suggestions** requests a read-only review beside the Inbox (`intent: "triage"`): the agent inspects the selected items, logs and repository files without mutating anything, spots duplicates or overlapping changes in the same repo, incorporates your note, and proposes ready-to-apply Action Cards (`batch_items`, `approve_run` with notes, `propose_run`, `follow_up`, `cancel_run`, `close_items`).
  - **Options → Run instructions now** requires written instructions or a draft. The Inbox chat agent (`intent: "action"`) can immediately change jobs, run commands and edit granted repositories.
  - **Direct actions** don't start a chat turn. **Combine N** holds open items of one job for a
    single checked branch with manual review. **Start N** approves waiting runs with your note and
    model override. **Dismiss N** affects only runs still waiting for approval. **Close N** moves
    eligible items to **Resolved & closed**. The selection shows which items are excluded and why.
- **Inbox chat** opens a chat beside the Inbox. Reloading keeps the conversation but hides the panel until you choose **Resume chat**. On a narrow
  screen it opens over the Inbox, and Escape closes it. Either way it continues the same chat. Its
  agent sees the items waiting for you (the oldest 100 when more are waiting: state, verdict,
  error, report headline), reads their logs and reports, and proposes what to close, start or
  follow up, as cards. It starts from questions about what is waiting ("What needs me first
  among these 57 items?", "Group the 48 failures by cause. Which are still a problem?"). Pointing
  at a card outlines the items it names, and one **close_items** card closes a whole group: it
  lists each item it closes (how its work ended, what it concluded, commits on its branch), and is
  refused if any of them got a new run, or was closed or reopened, since it was proposed. A card
  that closes only failures is part of **Apply all**; one that would set aside work that
  succeeded, or commits, is marked **Review carefully**.

A run page shows its whole item as a conversation: what started it, then each of your messages
and the agent's reply (its report, rendered; older long ones folded). Below that: the **Suggested
reply** to the reporter (from which run, and whether later work made it stale) with **Copy reply**
and a **Replied** switch, **Changes** (changed files with their diffs, for the whole branch or one
run, code before tests and docs), **Release**, the composer, and the selected run's details (who
started or approved it) and log. The verdict (implemented, fixed, needs your decision, can't reproduce, duplicate, not
actionable) comes from the report's `Verdict:` line, which every run that does work is asked for,
or else from its first line.

Items are **Merged** when their branch has no outstanding changes against the job's base branch (including equivalent changes applied separately; `origin/<base>` as
last fetched, else the local branch). **Close item** marks one done without merging. A failed run
of a job's recurring work (from its schedule or **Run now**) that left no commits stops waiting for
you once a later run of the job succeeds: the job works again, so its old failures move to
**Recent**. Failed runs for a webhook or watch item, failed runs with commits, failed follow-ups
and failed releases keep waiting. The API behind
these: `GET /api/items` (`?jobId=`, `?waiting=1`, `?limit=`; each item's `state`, `verdict`, runs and
`canRelease`), `GET /api/runs/<id>/item` (one item with every run's report), a run's `summary` (the
agent's report; lists carry `summaryHeadline`, `summaryVerdict` and `verdict` instead) and `merged`, `GET /api/runs/<id>/changes[?since=base]` (files and patch,
up to 1 MiB), and `POST /api/runs/<id>/replied` or `/closed` with `{"value": true|false}`. pi-jobs
never sends replies, and merges or pushes only in a release you start (or a job's Release
automatically).

Jobs are created with `POST /api/jobs` and changed with `PUT` or `PATCH /api/jobs/<id>`: either way
only the fields sent change. Optional `folder` names group jobs into collapsible folders on the Jobs page (`POST /api/jobs/organize` moves jobs in bulk, and `POST /api/jobs/folders/rename` renames, merges or removes a folder without deleting jobs). Paused jobs ignore their schedule, webhook and watch. A job's items run side by side, one run per item at a time,
and **Settings** caps how many runs happen at once (default 2, at most 10). Work on an item happens in
a worktree of its own, so it never waits for other work in the repository. A command runs in its
job's directory as it is, and a release pushes to the repository's base branch and deploys from it,
so commands and releases run one at a time per directory, whichever jobs they belong to: a package
job and a release in one repository would otherwise each change what the other is shipping. A run
that waits for another says which one, on its page and in its log.

Nothing starts on a Mac that just woke until it has stayed awake for a minute. A sleeping Mac
wakes by itself every quarter of an hour or so, on battery for seconds at a time; schedules that
came due fire then, and a run started in such a wake is cut off at once, its network gone. Runs
wait as queued instead (their log says so) and watch checks wait too, so a closed laptop's work
starts once you open it. A wake that lasts longer than a minute (some do on power) still starts
them, and a run you start yourself (**Run now**, a message, a release) never waits.

A job's **Timeout** counts time the Mac is awake. A sleeping Mac does no work, and a closed laptop
on battery wakes for seconds at a time, so a run that sleeps with it keeps the rest of its time
instead of timing out on waking (each sleep, however long, counts as 5 seconds). The same goes for
chat replies, watch commands and the notify command.

A run that fails or times out is retried up to the job's **Retries** (default 2, at most 5) as a new
run with the same trigger and payload, after 1 minute, then 4, 16 and so on. That includes runs the
server stopped mid-way. Canceled runs, failed checks and failed pushes are not retried: the agent
already did its work. Nor is a run whose agent isn't signed in, or whose error names a missing
program or file: it would fail the same way until that is fixed. A waiting retry counts as queued,
so it holds back the job's schedule and can be canceled.

A failed item's page says how it gets resolved, under the error: what kind of problem it is, what
pi-jobs did about it by itself (the retry it queued, or why it made none), what is left for you,
and which other open failures in the same repository have the same cause, so one fix is seen to
settle several. `GET /api/runs/<id>` and `GET /api/runs/<id>/item` carry the same as `resolution`
(the CLI's `run get` and `item get` print it), so Chat and scripts read it too.

```sh
curl -X POST http://127.0.0.1:8790/api/hooks/1 \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"title": "Crash when saving", "details": "..."}'
```

### Notifications

Settings' **notify command** runs (as you, `/bin/sh -c`, within 30 seconds) when something needs
you: a run to approve (`approval`), work ready to review (`review`) or to decide on (`decision`),
a failure no retry will fix (`failed`), a release
that went out or failed (`released`, `release_failed`), and a watch that started failing
(`watch_failed`). Work that releases itself
announces its release instead of the review.

A job that keeps failing on its schedule doesn't notify at every run: you hear of the first failure
(`failed`), then once a day while it lasts ("Still failing", with how many runs in a row), and when
a scheduled run succeeds again (`recovered`).

On a Mac, until Settings are first saved (or if saved with the older `osascript` default), the notify command shows a Notification
Center banner using `terminal-notifier` when installed (so clicking the banner opens `PI_JOBS_URL` directly in your browser) and falls back to `osascript` otherwise. Settings already saved with the field empty stay off. Clear the field to turn notifications off; **Use desktop
notifications on this Mac** in Settings brings the command back. It gets `PI_JOBS_EVENT`, `PI_JOBS_TITLE`,
`PI_JOBS_MESSAGE`, `PI_JOBS_URL` (built from Settings' **address of this UI**), `PI_JOBS_JOB_ID` and
`PI_JOBS_RUN_ID`, so any service works:

```sh
curl -fsS -H "Title: $PI_JOBS_TITLE" -H "Click: $PI_JOBS_URL" -d "$PI_JOBS_MESSAGE" ntfy.sh/<your-topic>
```

**Send a test notification** in Settings (`POST /api/settings/notify-test`) tries the saved command.
A failing command is logged; it never holds up a run.

## Projects and tasks

**Projects** groups tasks by project or existing repository. Only explicit project
memberships share briefs. Grouping pre-existing repository tasks doesn't change
permissions or create another copy of a job. **Tasks** is the existing jobs library:
manual, scheduled, watched and webhook tasks keep their IDs, settings and history.

One specialist can have many execution targets. Main Chat can propose a task by
specialist and project. The server resolves the exact target, rejects ambiguity
or a paused task and presents the repository and instructions before starting.
Each target retains its own checks, worktree, branch and release rules.

## Agent profiles

Main Chat is the conversation, not a specialist. A Chief of Staff is an ordinary,
optional agent like any other. Names confer no authority. The coordinator's peer
address remains `@manager`; its existing permissions never transfer to a profile.

- **Agents → Add repository**: choose a trusted local Git checkout, review the suggested
  name, key, launcher and check-in settings, then save. One agent per checkout. No job or
  project is required. Scanning for repositories never enables an agent.
- **Agents → Add agent**: create a specialist with its own workspace. Specialists can work
  across repositories. Both kinds have a continuing identity, a mailbox and optional check-ins.
- **Message** opens the agent's continuing web conversation. **Open in Pi** on an agent
  or in its chat opens its separate **Home** topic in tmux. Select **Custom topic** for another
  discussion. Reopening a topic focuses its live window or resumes the saved Pi session.
  A changed role or launcher can require a fresh Home. Exit the old writer first and confirm
  the new one. Previous topics remain in **Sessions**. Opening a topic does not reserve a job.

Repository chats, terminal topics and background check-ins launch real Pi in the registered
checkout with that folder's instructions and your launcher’s normal project trust settings.
Pi reads context files such as `AGENTS.md`; for protected project skills, extensions or MCP
settings, use Pi’s `/trust` interactively if appropriate. pi-jobs does not override trust.
An unavailable, redirected or replaced checkout will not silently fall back to another directory.
Restore the original, or pause assigned jobs, finish pending work, remove delegated approvals
and releases, then **Edit** the agent to review a replacement at the same path.

Persistence does not require keeping a process open. Pi resumes compatible sessions on demand.
Web, terminal, check-in and item work use separate transcripts and writers. Agents share their
remit, repository context and current work status, not private conversations or job memory.
A job run still works in its own worktree. Interactive Pi runs as the server user: these are
coordination rules, **not a sandbox**. Keep secrets out of briefs and topics.

**Projects are optional context.** Add a project to share a brief, then choose which agents may
use it. Select a project for a topic or leave **No project** selected. General conversations
receive no project brief. Projects keep distinct topic histories, even with the same name.

### Responsibilities

Use **Add responsibility** on an agent, or choose **Responsible agent** in **Jobs → New job**.
A matching checkout suggests its agent. A specialist can own jobs in several checkouts.
Choose **Unassigned** for a standalone job. Command jobs never need an agent.
The owner and the execution launcher are separate: a per-run override wins, then an explicit
job launcher, the agent's launcher and finally the server default.

To assign an **existing** job or delegate decision rights, pause the job and finish pending
runs first. In **Agents → Edit → Job assignments** pick a project or **Assigned · No project**.
**Not assigned** keeps the job but removes the assignment. Review, save, then resume separately.
The job keeps its history, workspace, checks and gates. Only a new job with no delegated
approval or release rights can be assigned directly on creation. Reassignment is not an item
handoff. Use **Open in Pi** on an item to reserve it and **Return to pi-jobs** when finished.

### Agent check-ins

Both controls are per agent, independent of Main Chat’s own check-ins. They require messaging
with the owner so the agent can raise a blocker. A check-in uses real Pi tools and model quota.

- **Wake on events** delivers new permitted peer messages and operational updates: approval
  requests, failed watches, failures after retries, reviewable changes, incomplete releases
  and decisions. A repository agent also gets status alerts for unassigned agent jobs in its
  exact checkout. Those jobs keep their own launcher and permissions. Explicit assignments win.
  Commands and other agents’ assignments are not forwarded. New runnable work goes directly to
  the assigned worker, not to two competing implementations.
- **Heartbeat** is an optional periodic review of outstanding work, even without a new message.
  Set 5–10,080 minutes; leave blank for off. Missed intervals coalesce. A check-in may answer
  peer questions, investigate read-only, file a new finding in Inbox, or ask you directly in
  the agent conversation. It cannot approve or release through the API. The read-only brief is
  not OS isolation. Actual changes go through the existing job and release workflows.
- The server checks for due work about every 15 seconds without a model. It batches updates,
  waits for a busy owner conversation and runs at most two of these check-ins at once.
  A background reply does not wake another profile. Routine results stay quiet.
  If Pi finishes without handling a peer message, the original stays unread and you see a
  notice. The Agents tab shows pending messages, recent check-ins and failures. Undelivered work survives a
  restart; an interrupted dispatch is flagged for review, not blindly replayed.
- Upgrades never enroll repositories or enable heartbeats. Older specialist profiles with
  no event setting retain Main Chat’s existing Full Auto peer wake behavior. Explicitly
  turning event wake-ups off also stops those wakes. Pausing check-ins does not pause jobs.

### Messages and delegated decisions

In **Agents → Edit**, choose who each agent can message in pi-jobs. Existing profiles
get no new access on upgrade. The form suggests **Me only** for a new profile.

| Messages | Your conversation | Messages with other agents |
| --- | --- | --- |
| Me only | Yes | No |
| Agents only | No | Yes |
| Me and agents | Yes | Yes |
| Neither | No | No |

- **Agents** shows chat activity, pending questions, last results and next scheduled runs.
  Each conversation uses a separate, continuing Pi session with its profile's launcher.
  Assigned agents post a personal note or an excerpt of their final report with a run link.
  Empty conversations can start with the latest matching result from the past day. Automatic
  report excerpts are for you unless you explicitly share them or enable follow-up with that agent.
  Turning off owner messages stops an active turn, not its jobs, and keeps history for later.
  This is in-app messaging, not a new external notification service. **Open in Pi**
  stays available for owner-initiated terminal topics regardless of messaging settings.
- Both agents must allow peer messages. For Main Chat, use **Main Chat settings** in Agents.
  Messages wait in the recipient's mailbox until read. A permitted wake can start a check-in,
  not an implementation, approval or release. The optional
  Main Chat follow-up review runs on the regular check-in clock.
  If either side opts out, their messages are unavailable until both opt back in.
  Old notifications and mail are not fed to a replacement role or launcher.
- **Approve runs** and **Release changes** are independent. Both default off. An agent
  with a grant can act without asking you on **assigned jobs only**. Its web channel
  covers its assignments; a Pi topic or job is limited to assignments in that exact
  project (including no project). No named role, including “CEO”, is required to approve.
  Main Chat’s [autonomous work](#main-chat) setting is independent.
- **Approve runs** allows a pending run to start. An unresolved choice, an active handoff,
  a batch or a linked finding still needs owner review. An agent approval alone cannot
  auto-release the result: the agent also needs release permission and the job must
  already allow automatic release. Existing owner approvals and job rules are unchanged.
- **Release changes** permits releasing the reviewed commit of eligible work, even if
  you approved its start. The job must be enabled with release instructions, checks and
  verification. The work must pass the automatic-release eligibility checks. Conflicts,
  detected edits to checks or hooks, changed commits or base, and failed release retries
  require a new review or an owner decision. Changing permissions invalidates old grants,
  including queued decisions. It cannot undo actions already taken.

In a profile channel, Pi topic or assigned work run, the agent uses its own scoped
credential, not your client token. Examples **inside that agent's session**:

```sh
pi-jobs agent status                         # available peers, grants and work
pi-jobs agent send @owner 'The build passed. Which device should I check?'
pi-jobs agent send ellis 'Please review the mobile layout.'
pi-jobs agent send @manager 'The new preview is available.'
pi-jobs agent inbox                          # older messages: --before <messageId>
pi-jobs agent read 42                        # mark one message read
pi-jobs agent review 123                     # inspect the exact item and next command
```

The returned `pi-jobs agent approve` or `pi-jobs agent release` command includes the
run ID and a session-bound review revision. Review again if anything changed. Releases
and agent-approved runs cannot make further delegated decisions. Proposals, read-only
questions, setup, checks and verification receive no such credential. A terminal topic's
credential expires after 24 hours, when Pi exits, on server restart or when its grants
change. Exit Pi and reopen the topic to reconnect. These are **pi-jobs API controls,
not OS isolation**: a same-user shell is still trusted. See [Safety](#safety).

### Team configuration

Use **Import / export** for JSON, or the CLI from an interactive Pi session
with a personal API token. Team files are separate from job definitions. The UI calls these
projects; the configuration and API keep the original `products` and `product` fields. Omit the
`products` lists when there are none. In a job assignment, omit `product` or set it to `null`
for a general assignment, e.g. `{ jobId: 12, profile: ellis }`. Example for an empty team:

```yaml
schemaVersion: 1
products:
  - { key: orchard, name: Orchard, brief: Keep the checkout accessible. }
profiles:
  - key: ellis
    name: Ellis
    remit: Review interactions and provide reproducible evidence.
    launcher: pi
    products: [orchard]
    permissions: { messages: both, approve: false, release: false }
managerPeers: false
jobs: []  # or [{ jobId: 12, profile: ellis, product: orchard }] for an existing paused job
```

```sh
pi-jobs team export > team.json
# Edit the exported file, then preview:
pi-jobs team import --file team.json
pi-jobs team import --file team.json --revision <preview-revision>
pi-jobs team open ellis "Brainstorm"
pi-jobs team open orchard ellis "Checkout accessibility"
```

Imports cover the full team. Use `none`, `owner`, `agents` or `both` for `messages`.
Omitted permissions are off. Omitting an assignment unassigns the job without deleting it.
Removing a project membership leaves general conversations available. Existing project and
profile keys cannot be deleted. Optional profile fields: `repoPath` (absolute, canonical Git
checkout root, fixed on creation), `wakeOnEvents` (boolean) and `heartbeatMinutes` (integer).
A profile without a repository is a specialist. Local checkout identities are not exported.

Launchers and numeric job IDs refer to this server. Preview the exact document again if it, the
server or the relevant settings change. The API is `GET /api/team`, `POST /api/team` with
`{config, base?, revision?, reconnect?}` (omit `revision` to preview; `base` is the GET revision;
`reconnect` is a specific agent key for a replacement checkout), and `POST /api/team/open` with
`{profile, topic, product?}`. A personal `POST /api/jobs` can include
`responsibility: {profile, revision}` with the team GET revision to create and assign atomically.
`pi-jobs agent status` includes current responsibility and outstanding item status, independent
of decision grants. `GET /api/channels` lists your enabled
agent conversations. Each `/api/channels/<key>` supports the same history, stream, messages, answer
and cancel routes as Main Chat, without its settings. Personal tokens can use
`GET /api/manager/mail` (optional `before` cursor and `limit`), `POST /api/manager/mail/read`
with `messages: [{ key, id }]`, or include a single `from: { key, id }` in a new
`POST /api/manager/messages` turn to discuss an incoming message. The `/api/agent` endpoints require a
live agent credential; personal tokens cannot select a sender by name.

## Agents

Settings holds one headless command line per agent. `{prompt}` becomes a single argument (never
passed through a shell); without it the prompt is appended.

**Pi's models.** With [pi-shared](https://github.com/GeorgeTheo99/pi-shared)'s `pi` launcher, every
model alias it lists (`pi models`, including two-word Antigravity aliases like `agy neon`, plus the Claude bridge `pi claude`) is also an agent,
`pi:<alias>`: Pi's command with the alias words first, such as `pi claude -p {prompt}` or `pi agy neon -p {prompt}`. The list is read
live from the server's `pi` (`GET /api/pi-models`, refreshed every 30 seconds), so new aliases need
no setup; pick them under Pi for a job, a chat or the default. An alias is checked when it is chosen
and again when a run starts. A failed launcher probe gets one retry and isn't cached.
A missing alias gets a fresh lookup before the run fails, since Pi's launcher would
otherwise read an unknown alias as the start of the prompt. With stock Pi, which has no aliases,
pi-jobs never asks it for models.

Besides the three built-ins, **Settings → Launcher commands → Add a launcher** names another command line, such as Pi with options
of its own:

| Name | Command |
|---|---|
| `pi-gpt` | `pi --model openai/gpt-6 -p {prompt}` |
| `pi-work` | `pi-work -p {prompt}` (a launcher script that sets `PI_CODING_AGENT_DIR` and ends in `exec pi "$@"`) |

Jobs, chats and the default pick agents by name; an agent a job uses can't be removed. A run resolves
the job's launcher when it starts. Changing a job launcher can affect runs waiting for approval;
changing its profile assignment or brief requires a paused, idle job. Commands
whose program is `pi` or `pi-…` count as Pi: pi-jobs adds `--session-id <id>` right after the
program, or after `pi`'s first argument when that is a word such as a model alias (which Pi's
launcher reads only first), so a launcher must pass its arguments on to Pi.

| Agent | Preset |
|---|---|
| Pi | `pi -p {prompt}` |
| Claude Code | `claude -p {prompt} --permission-mode bypassPermissions` |
| Codex | `codex exec --sandbox workspace-write {prompt}` |

If Claude Code is signed in under a non-default config directory, prefix its command with
`env CLAUDE_CONFIG_DIR=<dir>`.
Under Codex's sandbox the agent can't commit, because the worktree's git directory is outside it.
The runner commits its changes instead. The sandbox also blocks network access. To allow it, add
`-c sandbox_workspace_write.network_access=true`, but note that this lets a sandboxed run reach
this server's API (see Safety).

## Access

Every `/api` route except `/api/health` and webhooks needs `Authorization: Bearer <API token>`.
Tokens are stored hashed. The UI asks for one (or a password you set as a token) on first visit and keeps it in the browser.

| Task | How |
|---|---|
| First token (bootstrap) | On the server: `pi-jobs token create <name>` prints a token once |
| More tokens | Settings → API tokens in a signed-in browser, which also shows the setup command for another machine |
| Choose the token yourself (a password) | Fill in **Token** when creating one in Settings, or `pi-jobs token create <name> --set` (reads it from stdin, prompting twice on a terminal). Anything goes, `password` included: 1 to 200 letters, digits, symbols or spaces, not starting or ending with a space (HTTP headers drop those). Sign in to the UI with it like any token |
| List or revoke | Settings → API tokens, or `pi-jobs token list` / `pi-jobs token revoke <name>` |

`pi-jobs` is `~/.local/bin/pi-jobs`, linked to `bin/pi-jobs` by the install script.

## From Pi

pi-shared's `jobs_*` tools ([`extensions/pi-jobs`](https://github.com/GeorgeTheo99/pi-shared/tree/main/extensions/pi-jobs))
call this API. They are registered only when a server is configured:

| Machine | Setup |
|---|---|
| The server itself | Done by `install.sh` (`pi-jobs connect-local`: saves `~/.config/pi-jobs/client.json` with `http://127.0.0.1:8790`) |
| Another tailnet machine | Create a token in Settings, then run `pi-shared setup --pi-jobs <url>` there and paste the token when asked (`--pi-jobs-token-file <file>` for scripts). Without pi-shared's setup: `pi-jobs client-config <url>` from a pi-jobs checkout, or write `client.json` by hand |

A loopback client sends the checkout's own path. A remote client sends the checkout's git
remotes, and `POST /api/repos/resolve` picks the matching checkout under `PI_JOBS_REPO_ROOTS`
(default `~/local_code`): an SSH remote like `me@studio:repos/app.git` matches a checkout whose
`origin` is `~/repos/app.git`; SSH remotes are assumed to name a path on this server, and two
SSH remotes on different hosts never match through their paths. `GET /api/health` reports `apiVersion` (currently 1); the tools
refuse a server with another version.

## Behind a proxy

To serve pi-jobs under a path such as `/pi-jobs/` (Caddy, Tailscale Serve, nginx):

- Strip the prefix and send `X-Forwarded-Prefix: /pi-jobs`; the server sets the UI's
  `<base href>` from it.
- Add the host names clients use (`Host` header) to `PI_JOBS_ALLOWED_HOSTS` when installing:
  `PI_JOBS_ALLOWED_HOSTS=host.example.ts.net,100.x.y.z ./install.sh`. Later runs keep them.
- Keep it private: the token is the only login. A tailnet-only route (for example Tailscale Serve
  without Funnel) is a good fit; `GET /api/health` is the only unauthenticated API route.

## Safety

- Agents run as you, with your credentials and no sandbox (except Codex's own). Treat a job's
  instructions and webhook payloads like a prompt you typed into an unattended session.
- The server listens on `127.0.0.1`. It rejects other `Host` headers (DNS rebinding) and
  non-JSON or cross-origin writes (CSRF). To expose webhooks through a proxy, add its host name to
  `PI_JOBS_ALLOWED_HOSTS`.
- An API token can change agent commands, which means running arbitrary commands as you: treat
  tokens like SSH keys and revoke unused ones. Unsandboxed agents (Pi, Claude Code) run as you and
  could read a token file or mint one with the CLI, so tokens protect against other machines,
  other local users and sandboxed agents, not against your own agents. The Codex preset keeps
  networking off. Instructions and payloads are passed as process arguments, so they are visible
  in `ps` to other local users.
- When an agent exits, is canceled or times out, the processes it left behind are killed: its
  process group, anything that inherited the run's `PI_JOBS_RUN_TOKEN` (macOS `ps -E`), and
  anything whose working directory is inside the run's worktree. A run that was told to stop gets
  10 seconds first, for its whole process group. That catches commands that Pi's
  bash tool detaches into their own sessions. A detached process that also changed directory out
  of the worktree, and is a platform binary that hides its environment, would be missed.
- Variables from an enclosing agent session (`PI_SESSION_*`, `CLAUDECODE`, …) are removed from
  agent environments. Runs get `PI_JOBS_RUN_ID`, `PI_JOBS_JOB_ID` and a random `PI_JOBS_RUN_TOKEN`.

## Operating

| Task | Command |
|---|---|
| Install or reinstall a standalone checkout | `./install.sh` (`PI_JOBS_ALLOWED_HOSTS=<hosts>` to change proxy host names) |
| Restart after a code change | `launchctl kickstart -k gui/$(id -u)/com.local.pi-jobs` (rebuild the UI first if it changed) |
| Check | `pi-jobs verify` (LaunchAgent loaded, `/api/health` answers) |
| Uninstall | `launchctl bootout gui/$(id -u)/com.local.pi-jobs && rm ~/Library/LaunchAgents/com.local.pi-jobs.plist` |
| Server log | `~/.local/state/pi-jobs/server.log` |

State lives in `~/.local/state/pi-jobs/`: `pi-jobs.db` (SQLite: jobs, runs, chats, Job Manager
messages, settings, token hashes), `manager/sessions/` (the private Pi transcript), `runs/<id>.log`, `chats/` (each chat's working directory and reply logs), and `worktrees/`
for kept worktrees. Watch items seen are kept per job (`watch_items`). Restarting the server stops runs that were
in progress (SIGTERM, then 10 seconds to clean up) and fails them (retrying them if their job allows; a notification if not). Queued runs resume, and runs waiting for
approval keep waiting.

| Variable | Default |
|---|---|
| `PI_JOBS_PORT` | `8790` |
| `PI_JOBS_HOST` | `127.0.0.1` |
| `PI_JOBS_STATE_DIR` | `~/.local/state/pi-jobs` |
| `PI_JOBS_ALLOWED_HOSTS` | (none; comma-separated extra host names) |
| `PI_JOBS_REPO_ROOTS` | `~/local_code` (`:`-separated directories whose child checkouts remote clients can match) |

## Recoverable batches

**Combine** creates a separate review item, leaving each original branch and history intact. Only open items of the same job without release attempts are eligible. Wait for in-progress proposals to finish first. The batch page links the originals. No batch auto-releases: review coverage of each member and the exact commit before releasing.

- Continue failed work with a follow-up, or **Split batch** to restore the original items and keep the combined commits for inspection. CLI: `pi-jobs item split <latestBatchRunId>`.
- **Accept without release** resolves the items without deploying. CLI: `pi-jobs item accept <latestBatchRunId>`. Only a successful result can be accepted.
- After a release attempt, reconcile the release instead of splitting. A partial or uncertain release keeps the originals together until the release is confirmed complete. Finish or split active batches before downgrading.

## Local startup diagnostics (macOS)

`pi-jobs doctor --local [--json]` checks the on-disk LaunchAgent independently of the live API, compares loaded settings and revisions, and exits nonzero on failed checks. Missing revision evidence is reported as unknown. Set `PI_JOBS_LOCAL_PROXY_URL` to an optional loopback proxy base URL. Plain `pi-jobs doctor` checks the configured server, agents and jobs.

The installer validates startup configuration before replacing it and keeps a private `.plist.last-good` copy beside the LaunchAgent. If settings can't be recovered, inspect the file and backup rather than deleting custom settings. Configuration rollback does not roll back code or the database.

Optional independent alerting: from the installed checkout, run `node src/monitor.ts install` once. A separate login agent checks at login and every five minutes while awake, notifying on failure and recovery. It never repairs or restarts the server. To remove it, boot out `gui/$(id -u)/com.local.pi-jobs-monitor` with `launchctl bootout` and remove only its `~/Library/LaunchAgents/com.local.pi-jobs-monitor.plist` file.

## Development

Node 24+ runs the TypeScript server directly; there is no server build step. The UI is React 19,
Vite and Tailwind 4 in a dark navy and amber theme.

| Command | What it does |
|---|---|
| `npm run dev` | Server with `--watch` on :8790 |
| `npm --prefix ui run dev` | Vite dev server, proxying `/api` to :8790 |
| `npm run check` | Typecheck, server tests, UI lint and tests, UI build |

Merging and pushing happen only
in a release, which you start (or a job's Release automatically), on purpose: pushing a base
branch deploys some apps.
