# pi-jobs: persistent agents, ordinary jobs

**Architecture and delivery proposal · baseline `0.50.0` (`40232da`)**

The first increment covers shared release-state rules, agent profiles, products, existing job assignments and dedicated Pi topics. See [Agent profiles](../../README.md#agent-profiles) for the supported configuration and commands. Terminal topics use the existing tmux handoff service. [Agent messaging and scoped decisions](../../README.md#messages-and-delegated-decisions) add separate web channels, opt-in mailboxes, and reviewed approval/release of assigned work. These do not transfer live RPC sessions, dispatch new assignments or provide OS isolation. The broader target below, including configurable coordinators and assignment dispatch, is a proposal.

[Current architecture](../architecture.svg) · [Item and handoff journey](item-thread.md) · [Outcome evaluation](outcome-factory.md) · [Existing workspace boundaries](../workspaces.md)

**Product test:** Working with one agent should feel like opening a dedicated Pi session. Working with many should not require the owner to open, brief, monitor and reconcile every session. A shell command on a timer must remain just as simple as it is today.

Build capabilities into pi-jobs, not specific employees. A product, a persona, another coordinator or a different reporting relationship should be data. A new runtime protocol, authorization mechanism or integration is engineering work. Configuration may select existing capabilities, not create new authority.

## 1. Target architecture

Keep one Node service, SQLite, local files, Git worktrees and the existing queue. Boxes below are responsibilities, not separately deployed services.

```mermaid
flowchart TB
  subgraph Entry[Ways in]
    Pi[Dedicated Pi sessions and tools]
    Web[Web and CLI]
    Trigger[Schedule, watch or webhook]
  end
  subgraph Service[pi-jobs service]
    API[API and authenticated actions]
    Registry[Products, agents, jobs and policies]
    Sessions[Conversation and handoff coordination]
    Work[Items, ownership, decisions and outcomes]
    Gate[Validate scope, approval, budget and revision]
    Queue[Existing run queue and concurrency limits]
    History[(SQLite history and references to files)]
    Views[Inbox, Factory, agent briefs and notifications]
  end
  subgraph Execution[Execution contexts]
    Talk[Interactive Pi or tool-free review]
    Shell[Command in configured directory]
    Worker[Agent in isolated Git worktree]
    Verify[Independent checks]
    Ship[Release and delivery verification]
  end
  Pi --> API
  Web --> API
  API --> Sessions
  API --> Work
  Trigger --> Work
  Registry --> Sessions
  Registry --> Gate
  Sessions --> Talk
  Talk -->|proposed job actions| API
  Sessions --> Work
  Work --> Gate
  Gate --> Queue
  Queue --> Shell
  Queue --> Worker
  Queue --> Verify
  Queue --> Ship
  Shell --> History
  Worker --> History
  Verify --> History
  Ship --> History
  Work --> History
  Sessions --> History
  History --> Views
  History -->|completion or due wake| Work
```

The graph shows managed actions. Interactive Pi still has its own tools; routing a request through the API does **not** confine a same-user shell. A worktree separates edits, not credentials. Each execution branch is a distinct operation. An agent returning success does not implicitly start a release.

### Three valid paths, not three products

| Path | Example | Minimum required |
| --- | --- | --- |
| Command | Run a backup every night | Directory, command, trigger. No persona, product, model or outcome. |
| Single agent | Investigate reports for one repository | Job, launcher and instructions. Optionally assign a persistent agent. No lead required. |
| Coordinated outcome | Fix a problem spanning mobile and server | Goal, observable criteria, one accountable agent and linked items. Add specialists only when useful. |

A user can also talk to an agent with no job. A conversation must not create scheduled work or reserve every item it mentions.

## 2. What persists

| Concept | Owns | Does not own |
| --- | --- | --- |
| Product | Stable key, purpose, approved repository references and shared product brief | Permissions or a compulsory team hierarchy |
| Agent | Stable identity, remit, versioned persona text, preferred launcher and active/paused state | A hardcoded role, permanent process or universal transcript |
| Membership | Which agents serve which products, with what responsibilities and eligible delegation targets | Authority inherited from another agent |
| Launcher / model | How to start an execution and whether it supports resume, streaming, RPC or tool-free review | The agent's identity or policy |
| Job | Standing instructions or shell command, trigger, repository, worktree/check/release settings; optional product and agent links | Every conversation that agent has |
| Item / run | A piece of work / one attempt with the resolved configuration and evidence | The wider goal or permission to publish |
| Conversation | Durable topic, participants, context scope, messages or transcript references, runtime session bindings | Exclusive control of linked work by default |
| Outcome | Success criteria, linked items, optional accountable lead, next commitment, blocker, wake condition and evidence | Automatic verification from a green run |
| Assignment | Who owes what to whom, dependencies, expected evidence, budget and current state | A second execution queue |
| Policy / decision | Owner-controlled limits and an audit of a specific authorized action | Personality, preference or agent advice |

**Avoid premature entities.** Start with persona text on a versioned agent profile. Add reusable templates only if multiple profiles need them. A team is a set of memberships. A lead is an assignment, not a special agent type. Use the existing item grouping by root run ID; do not create a parallel task tracker.

**Compatibility:** today `settings.agents`, `job.agent` and `run.agent` identify launchers. Keep those wire meanings. Add `agentProfileId` and `productId` separately. Record the effective profile revision, job revision, launcher/model, work scope and policy revision on opted-in attempts. Never archive credentials in snapshots. Existing unassigned jobs keep current default resolution. For newly profiled work, resolve explicit authorized override → job launcher → profile preference → default. Never silently substitute an incompatible runtime.

## 3. Configuration, not special cases

Illustrative **future** configuration, not valid input to the current jobs importer. The product and names below have no special meaning in code.

```yaml
kind: workspace
schemaVersion: 1
products:
  - key: orchard
    name: Orchard
    repositories: [orchard-web, orchard-api]
profiles:
  - key: ellis
    remit: Own delivery and explain consequential tradeoffs.
    launcher: pi
  - key: sam
    remit: Investigate accessibility issues and report reproducible evidence.
    launcher: pi
memberships:
  - { product: orchard, profile: ellis, mayRequestFrom: [sam] }
  - { product: orchard, profile: sam }
jobs:
  - key: accessibility-review
    product: orchard
    profile: sam
    repository: orchard-web
    instructions: Review the changed journey against its acceptance criteria.
    enabled: false
```

Repository keys resolve to locally reviewed bindings. Use one validator and preview/apply service from Pi, CLI and web. SQLite is authoritative; files are portable imports/exports, not a second live configuration. Reject unknown references, duplicate keys, stale previews, incompatible launchers and unexpected fields. Preview additions, changes, scope and side effects. New imports are inactive; activation, credentials, grants, automatic release and changing checks are separate owner decisions. No implicit deletes. Archive referenced entities rather than breaking history. Re-importing an unchanged file does nothing.

**Acceptance:** configure a second product using Ellis, give it a different specialist, and remove its coordinator without changing code or affecting Orchard. A new agent does not need a new route, prompt module, database table or background timer.

## 4. Dedicated Pi is the primary interaction

1. **Open an agent.** Choose or resume a topic in a product. Use a real Pi session, not a generated imitation of a terminal. Keep general management conversations separate from worktree-bound item sessions.
2. **Continue anywhere.** Focus the existing writer if live. A clean handover checkpoints the session and releases the writer before another client resumes it. Never let RPC and a terminal write the same transcript concurrently. If the runtime, profile, scope or directory is incompatible, offer an explicitly linked fresh session with a bounded brief, not a false resume.
3. **Take over an item.** Preserve today's explicit Open in Pi reservation, including bulk handoffs. Stop competing managed writes before transfer. A handoff records the holder and revision. Closing a window is not a return; returning ownership is not approval. A missing process requires reconciliation, not automatic takeover.
4. **Leave work running.** Record decisions, next step, links and evidence against the item or outcome. A conversation can close without losing the commitment. Return control explicitly; resume managed work only within the approved scope.
5. **Come back for decisions.** Inbox shows the deterministic queue. A coordinator can recommend a choice, explain the tradeoff and combine related questions. One decision resolves one scoped request. Routine progress stays available without demanding attention.

Keep conversation identity separate from the runtime session ID and from write ownership. One agent may serve many topics. Key a binding by conversation, runtime, profile and compatible context. Keep transcripts where their runtime owns them. Do not silently merge chats, Pi memory or handoff transcripts. Preserve job-private memory, one-off memory suppression and read grants. Share only explicitly approved product context, decisions and selected evidence. A different model does not imply a different employee; a different product must not inherit the previous product's private context.

**First migration trap:** `Runner.sessionFor` currently matches compatible follow-ups primarily by item and launcher. Two profiles can use the same launcher. Add the scope and profile compatibility check **before** enabling profile assignment. Test changing profiles mid-item: retain the work and evidence, but never resume the previous profile's private transcript. Preserve fresh sessions for retries and separate directories. Existing Open in Pi handoffs start fresh; do not promise live transfer until the writer transition is tested.

**Manager becomes a preset.** Keep the existing conversation, navigation, approvals and API alias. Extract common session, briefing and review capabilities; attach them to a configured profile. Another coordinator can have its own remit and conversation. Automatic reviews remain separate, tool-free and unable to answer confirmations. Disabling all coordinators leaves Inbox, commands and ordinary jobs functional.

## 5. How work moves without the owner as dispatcher

```mermaid
flowchart LR
  Goal[Outcome and criteria] --> Lead[One accountable agent]
  Lead --> Choice{Need help?}
  Choice -->|no| Item[Existing job and item]
  Choice -->|yes| Proposal[Propose bounded assignments]
  Proposal --> Guard{Allowed and funded?}
  Guard -->|no| Hold[Blocked or owner decision]
  Guard -->|yes| Item
  Item --> Attempt[One or more runs]
  Attempt --> Evidence[Evidence on exact candidate]
  Evidence --> Review{Criteria met?}
  Review -->|no| Lead
  Review -->|yes| Delivery[Separate release decision if needed]
  Delivery --> Observe[Observe actual result]
  Observe --> Owner[Owner records outcome evidence]
```

- Persist parent, assignee, target job, input revision, expected result, dependencies, next wake and a deduplication key. Create a child item and reserve budget in one transaction. Start with assignments to existing jobs. An agent cannot invent a shell command or a more permissive job to bypass a limit.
- Park a waiting lead without occupying a run slot or keeping a model running. Wake on material evidence, a decision, deadline or failure. Coalesce repeated events; a periodic local reconciliation catches missed wakes. Surface stalled commitments even when no run failed.
- Use the existing queue and item/directory locks. Keep one accountable integrator per candidate. Reject cycles, duplicate dispatch, out-of-scope products and exceeded depth, concurrency, retry, time or spend limits. Start with one delegation level. If a required spending limit cannot be enforced, do not dispatch automatically.
- Stop new work on cancellation or revoked access, account for children already running, and preserve evidence. Never blindly replay a tool call, approval or deployment after a crash. Reconcile ambiguous effects before retrying.
- Separate **work completed**, **candidate checked**, **release delivered** and **outcome verified**. Non-code outcomes can skip release. A failed delivery check may need re-verification, not another deployment. Keep partial delivery visible.

### Authority and evidence

The server checks the intersection of owner policy, product scope, job limits and the specific assignment or approval at submission **and** dispatch. A delegated request is not a manual owner run. Agent text, flow diagrams, plans and memories are guidance. No agent can grant itself access or approve edits to its own gates. An approval binds action, scope, revision, candidate and expiry; changed inputs require a new decision.

Today, trusted agents running as the server user can access local tools and credentials. **Do not advertise this as enforced separation.** Before unattended delegation with meaningful write authority, prove a separate execution identity or isolated environment has no owner credentials, policy-store access or release authority. Use narrowly scoped action credentials, not the owner's client token. Keep privileged interactive Pi explicitly distinct. Without isolation, remain in recommendation or supervised mode.

Keep fast worktree checks as feedback. For higher trust, run separately controlled checks against an exact candidate in an isolated environment; record base, candidate, check revision, verifier, evidence and time. Invalidate stale evidence. Keep existing clean pre-release-base verification distinct from independent candidate checks. Verify the actual deployed revision and behavior where applicable. Only the owner can expand policy or attest an outcome.

## 6. Implementation sequence

Each row is an independently reviewable increment. Add tests with the behavior. Keep legacy routes and default behavior until parity is demonstrated. Do not turn on delegation as part of a schema migration.

| Stage | Build and code boundaries | Exit test |
| --- | --- | --- |
| 0 · Protect the baseline | Capture fixtures for `src/items.ts`, `src/manager-inbox.ts`, `src/store.ts` pending-release queries and `ui/src/lib/items.ts`. Share status predicates where semantics match. Pin existing approvals, handoff and restart behavior. | Inbox, Manager and the recheck selector agree on applicable cases, with deliberate differences documented. Existing scheduled commands still run unchanged. |
| 1 · Profiles and products | Add a small registry, additive migrations, revisions, memberships, optional job bindings, execution snapshots and owner-reviewed import previews. Extend `src/agents.ts`, `src/prompt.ts`, API and CLI without repurposing `agent`. | Add two agents using one launcher, one agent across two products and one unassigned command. No product-specific branches or extra privileges. |
| 2 · First useful release | Add agent/topic selection, scoped briefs, focus/resume and explicit handover using `src/handoff.ts`, `src/manager-rpc.ts` and existing session records. Expose equivalent web, CLI and Pi operations. | Open a second configured agent in Pi, take an item, interrupt, resume and return it. Preserve history across restart. No duplicate writer, lost decision or context leak. |
| 3 · Configurable coordination | Extract per-conversation state from `src/manager.ts`, reusable briefing from `src/manager-prompt.ts` and scoped attention from `src/manager-inbox.ts`. Map existing Manager history and settings to the default profile. Keep chat restrictions in `src/chat.ts`. | Two coordinators have independent histories. Neither can answer the other's confirmation. Turning both off leaves the queue usable. |
| 4 · Accountable outcomes | Extend `src/outcomes.ts` and `shared/outcomes.ts` with lead, blocker, commitment and wake state. Add proposed assignments and decision records. Show in Inbox and Factory; **no autonomous dispatch**. | A cross-repository outcome survives a restart, reports a stalled dependency, and presents one useful owner decision. Proposed work starts nothing. |
| 5 · Trusted execution | Extract release and verification code from `src/runner.ts` behind characterization tests. Introduce scoped execution, trusted candidate checks, approval validation and evidence invalidation. Keep queue, cancellation, retry and update drain centralized. | A changed check, moved base, stale approval or revoked grant cannot authorize shipment. An isolated worker cannot read owner credentials or change policy. |
| 6 · Bounded delegation pilot | Add transactional assignment dispatch, reservations, wake reconciliation and cancellation to the existing scheduler/runner. Trial on one opted-in product, first read-only, then limited writes. No automatic public release. | Duplicate events, crashes, exhaustion and conflicting edits do not duplicate work or bypass gates. Waiting parents use zero slots. Pilot beats the single-agent baseline. |
| 7 · Expand only on evidence | Use `src/digest.ts` to assess interruptions, verified delivery time, rework, regressions, verification coverage and cost. Add sustained-result checks or new routing defaults only when justified. | Owner reviews the comparison and explicitly opts in. Keep the simpler route wherever it wins. |

**Dependency:** stages 1–2 are the first product milestone. Stages 3–4 can deliver coordination with humans in the loop. Stage 5 can proceed alongside them, but both ownership and enforceable policy are prerequisites for automatic writes. Fix any discovered existing safety regression immediately rather than waiting for its stage.

## 7. Migration, testing and rollback

- Add tables and nullable references; do not reinterpret old job IDs, agent strings, run histories, batches or workspace paths. No automatic conversion of every launcher or job into an identity. Existing jobs opt in individually.
- Preserve API v1 and jobs-file v1. Give the workspace importer its own document type. Add new operations through the same authenticated service. Coordinate incompatible API changes with the `pi-shared` jobs tools and version bump before rollout. Ship compatible client support separately.
- Rehearse Manager migration on a scratch fixture: preserve session ID, messages, selected launcher, heartbeat state and interrupted-turn semantics. Use an idempotent migration and a single authoritative writer. Never replay pending questions. Test downgrade compatibility before switching writers.
- For every stage run `npm run check` with isolated state and port, plus migration, CLI/API, Pi handoff and browser acceptance cases. Use fake launchers and disposable repositories for side-effect tests. Never point experiments at live jobs. Test old clients and an upgrade with queued work.
- Release in small increments with new capabilities off by default. Before a service update, drain runs and conversations, back up state, and verify rollback compatibility. Confirm live revision and behavior after an approved deployment. To roll back, disable new dispatch, reconcile in-flight effects and revert to a compatible reader. Never restore an old database over newer decisions to undo code.

**Pilot scenario:** two linked reports, one web change and one API change. The base moves during review. Compare one strong agent against a lead plus a specialist at equal budget. Require the integrated revision to pass held-out checks, no duplicated writes, no false readiness and no missing reports. Count owner interventions and elapsed time to verified result, not the number of agents employed.

**Defer:** an org-chart editor, always-on process per agent, general workflow language, automatic cross-product memory, microservices and a second queue. None is needed to prove the first milestone.
