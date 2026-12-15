# Job workspaces

One job id, one private working directory. Jobs that have never opted in are
unchanged. Opening the page does not allocate storage. Use **Jobs → Workspace**
to review and enable a job. Disabling a configured workspace turns off memory and publication; it does not\nrestore legacy unscoped access. A workspace-only producer may refuse to run.\nDo not enable on a Pi launcher until its profile
loads a version of pi-shared with job-scoped memory. The server cannot enforce
the behaviour of another agent's tools. This is context separation, **not
an OS sandbox**: as with any command or coding agent running as your account,
only use trusted tools and jobs. Use a separate OS identity or VM when needed.

## Control and ownership

* Description explains the job. Its command / agent instructions, checks,
  permissions and release gates remain in job configuration. An optional
  specification records owner requirements, not new capabilities. The approved
  text is versioned in SQLite, projected to specification.md and compared
  before execution. Job chat can propose an `append_requirement` card; apply
  individually. A new check or integration still needs implementation and review.
* Memory is the shared Pi Markdown engine's **job** scope. The extension reads
  the job's own memory.md. No project context by default. Grant read-only
  context or exact section titles only if appropriate for the selected agent.
  Job proposals to improve a project stay in job memory until the owner reviews
  them in a trusted interactive project session. Siblings never share job memory.
  Non-Pi commands do not automatically read either memory. **Run once without
  memory** creates a new item, suppressing Pi's automatic memory for the item
  including retries. It does not disable safety rules, owner instructions or a
  producer's own comparison data. It is a real manual run with normal job effects.
* notepad.md is private working material, not prompt context. Keep sensitive
  information and credentials out of all these documents. A focused chat gets
  bounded report and open-finding headlines plus the brief, not notes, raw
  memory or files. Workspace API routes require the existing owner API token;
  ephemeral chat credentials are not owner credentials.
* Pause preserves everything. Archive pauses the job, disables webhook access,
  stops new execution and retains its history. Clone to resume with copied
  settings and specification, but no project grants, webhook, private data,
  auto-release or branch pushes. Use a fresh job when changing repositories.
  A task change on an enabled workspace requires owner review. Deletion
  requires a separate confirmation covering reports, evidence and private files.
  Export returns JSON documents, revision history, summaries and findings.
  Download evidence separately; export is not a full backup.

## Producer contract

The writable job root is `$PI_JOBS_WORKSPACE` under
`<state>/workspaces/<id>`. Store baselines in `data/`, not Git, not in
curated memory. Each reporting execution gets a separate empty
`$PI_JOBS_OUTPUT_DIR`. Use it for files you intend to publish. Do not
modify settings or the published store. Optional agent reports supplement
the existing `$PI_JOBS_RESULT_FILE`, which still governs the work item.
No manifest means no report. A malformed manifest fails publication.

Write UTF-8 Markdown and any evidence first. Write `manifest.json` last:

```json
{
  "schemaVersion": 1,
  "title": "Upgrade assessment",
  "outcome": "issues",
  "report": "report.md",
  "artifacts": ["after.png"],
  "findings": [{
    "key": "dashboard/upgrade/member/phone/persist",
    "title": "Layout lost during upgrade",
    "detail": "The saved layout was missing after restart.",
    "evidence": ["after.png"]
  }],
  "verified": [],
  "coverage": [{
    "feature": "dashboard", "screen": "Home", "action": "Reload",
    "plane": "web-phone", "role": "member", "scenario": "after upgrade",
    "status": "failed", "reason": "Layout reverted", "evidence": ["after.png"]
  }]
}
```

* Relative regular files only: Markdown, text, JSON, PNG, JPEG or WebP.
  No links, duplicate paths or references outside the manifest. Maximum 8 MiB
  manifest, 1 MiB Markdown report, 20 MiB per attachment, 250 MiB total.
  At most 2,000 artifacts, 200 findings, 2,000 verified keys and 5,000
  optional coverage rows. Use stable producer-defined keys, never a date,
  version, report title or model prose. An attachment is served by authenticated
  name lookup with content checks, not as a directory or arbitrary local path.
* Outcomes: `passed`, `issues`, `incomplete`. The command exit code describes
  execution, not product quality. A completed assessment may report product
  issues and exit zero. A failed command may publish diagnostic evidence but
  never proves resolution. Don't use retries for deterministic product defects.
* Use `verified` only for explicit passing assertions against the applicable
  scope. Do not include stale, skipped or unsupported checks, historical imports
  or model recommendations. Only a successful trusted command with a complete
  report can verify keys. Agent reports cannot resolve findings. A matching new
  failure reopens a verified finding. Decisions and later observations have
  precedence over older reports, even when executions finish out of order.
* Coverage statuses: passed, failed, partial, blocked, skipped, untested,
  unsupported, physical, na. Rows are an inventory, not a test pass rate.
  Applicability, role and evidence requirements belong to the producer.

## Owner decisions and retention

The Inbox displays open findings separately from run items, including after
a successful run. Discuss in focused chat, merge same-job duplicates, defer,
mark expected, request physical verification, dismiss or reopen with reasons.
For implementation, choose **Prepare a task for approval**. Enter an enabled,
approval-gated agent job number (no branch push or automatic release) and
a sanitized task description. Only the finding number and your description
are copied to the new waiting item. Nothing starts until separately approved.
Alternatively link an existing manually released work item. Neither action
verifies a fix. Retest via a supported job run.

Pin or unpin a report via authenticated `POST /api/jobs/:id/workspace/reports/:runId/pin`
with `{"pinned":true}` or `false`. Retention is **not scheduled**. With the server
stopped, preview using `node src/report-retention.ts --state /absolute/state`.
Only after separate confirmation should an operator add
`--delete-expired-evidence`. Retain summaries; routine files expire after 30
days, JSON after 365 days. Open evidence, pinned reports and the 90-day grace
after resolution take precedence. This never removes producer baselines.

## Optional maintenance

[Disabled weekly template](weekly-memory-review.example.json) is a command
job definition, not installed by default. Replace both paths and the allowlisted
job id; repeat `--job ID` and/or `--project /absolute/memory.md` only for
explicitly approved scopes. Supply PI_JOBS_STATE_DIR in the command for a
non-default installation. Keep its own workspace **off**: the reviewer refuses
to run inside a job memory scope. The deterministic weekly command emits only
scope numbers and counts, never memory text, and has no cleanup rights. Review
75% / 90% capacity, duplicate, and 90-day stale candidates with the owner.
Age alone is not proof of obsolescence. Use pi-shared's `pi-memory-review`
outside the job for revision-checked archival of an approved section, preserving
a backup. Archive completed notes manually after review; notepad prose has no
reliable automatic completion signal.
