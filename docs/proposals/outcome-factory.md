# From runs to accountable outcomes

**Decision:** agents own the agreed result within their authority. The owner sets direction, resolves ambiguity and taste, makes product tradeoffs, and retains decisions that require approval. A job is a standing responsibility. An item is a piece of work. A run is one attempt. An outcome says why those attempts matter and what would convince the owner they worked.

## Example: prepare one tested release candidate

Seven reports span two batches. Both pass their own checks, but the base advances and the branches conflict. The outcome is **one candidate covering all seven on the current base**, not seven successful runs, and not a public release. Preserve the reports and evidence through regrouping. An engineering lead should own integration, identify stale evidence, and commission a fresh check of the combined revision. It must not ask the owner to choose Git mechanics. If a product tradeoff emerges — for example, whether to delay Mac delivery for iOS — explain the impact, recommend a choice and say exactly what the answer would authorize.

## What ships in the first slice

- An owner-reviewed goal, observable success criteria, stable item links, and a history of decisions. The Factory view follows the original items as runs change, including through batch splits and recombinations. Owner verification records evidence against the criteria and run IDs at that decision. Closing or releasing work never substitutes for verification.
- Job Manager can propose an editable draft and review open outcomes alongside the Inbox. Its existing heartbeat remains optional and tool-free. Linked agents and Open in Pi receive relevant goal context, not new authority. No automatic dispatch, grants, independent verification or ongoing monitoring is implied.
- Personal-token changes only. A stale decision fails rather than silently applying to changed work. Stopping tracking is separate from cancelling work. Job flows remain guidance, and planned job connections do not become executable.

## Recommended delivery order from here

| Capability | What to add | Acceptance test |
| --- | --- | --- |
| 1. Accountable lead | Give each outcome one responsible role, initially Engineering under the Factory Manager. Store its remit, scope, next commitment, blocker, next wake condition and resumable session. Give the owner direct access to the lead, including Open in Pi. | Closing the browser or restarting between runs preserves ownership. A stalled outcome with an empty Inbox remains visible. |
| 2. Bounded delegation | Add child assignments linked to the outcome, parent, dependency, input revision and expected evidence. Let the lead request work; have the server validate the request, reserve a shared budget and dispatch through the existing queue. A parked parent uses no worker slot. | A duplicate event or restart cannot dispatch a second copy. Conflicting edits have one integrator. A blocked dependency, exhausted budget or cancellation prevents new work. |
| 3. Independent verification | Record each claim with the exact base, candidate, test environment, verifier and evidence. Run separately owned checks and user scenarios. Separate author, reviewer and authority to publish. | Move the base or change the candidate: invalidate affected checks, retain old evidence, and refuse to sign off on the new candidate. An author cannot approve its own work or relax its gates. |
| 4. Owner decisions and taste | Keep the question, recommendation, alternatives, consequences, scope and expiry with the outcome. Distinguish owner-wide preferences from project decisions and one-off exceptions. Let the owner correct or retire them. | A routine retry within existing permission needs no new product decision. A scope expansion, new cost or change of product behaviour returns to the owner. A preference is never permission. |
| 5. Sustained results | After delivery, wake a verifier on a suitable signal or date. Record observed recovery separately from deployment. Flag contrary evidence and recommend reopening. | A green backup job followed by a failed test restore cannot be reported as a healthy backup. A quiet wait does not consume model calls. |
| 6. Earned autonomy | Use the digest to evaluate delivery time, owner interruptions, rework, regressions, verification coverage and total cost per verified outcome. Trial new routing rules in observation-only mode. Add roles such as Product or Marketing only when they own distinct decisions or evidence. | Replay historical work before changing policy. Only the owner can expand permissions or change verification/release rules. No agent inherits permission to publish, contact others or change access by delegation. |

## First evaluation before enabling dispatch

Replay the example above in isolated worktrees against a single strong agent with the same budget. Begin read-only. Compare a lead with two investigators and an independent reviewer against the single-agent baseline. Use a preselected base change and held-out acceptance scenarios. Require item-by-item coverage, no duplicate writes and no false claim of readiness. Measure verified time, total cost, interruptions and defects, not task counts. If the team does not improve outcomes, retain the simpler route.

## Design references

- [OpenAI Performance Factory](https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/) — event-driven task ownership, adversarial review and post-deployment checks.
- [Cursor's coordination experiments](https://cursor.com/blog/agent-swarm-model-economics) — decide shared interfaces above parallel work.
- [Stripe Payment Method Factory](https://stripe.dev/blog/stripes-payment-method-factory-orchestrating-agents-for-repeated-custom-integrations) — observe where repeated jobs go wrong and improve reusable instructions.
- [Controlled comparison of single- and multi-agent systems](https://arxiv.org/abs/2612.28759) — compare with a well-resourced single agent, not a deliberately weak baseline.
