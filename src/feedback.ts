import { git } from "./git.ts";
import { HttpError } from "./http.ts";
import { resolveCheckout } from "./repos.ts";
import type { AppContext } from "./routes/context.ts";
import { origin } from "./update.ts";
import { validateJob } from "./validate.ts";

const prompt = `This is feedback from the person using pi-jobs. Find the cause and distinguish a product bug from a job configuration or environment issue. For a job or run, inspect the referenced record read-only if available. Never include credentials or private job data in code, fixtures or commits.
For a product issue, make a focused fix in this worktree and cover the reported behavior with a regression test. For a settings or operational issue, explain the exact change and how to verify it; suggest Continue in Pi if the owner wants help applying it. Do not change live jobs, restart or update the service, or publish anything.`;

export async function submitFeedback(ctx: AppContext, body: Record<string, unknown>, version: string, revision: string) {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > 4000) throw new HttpError(400, "Describe the issue in 1 to 4,000 characters");
  const { page, route } = body;
  if (typeof page !== "string" || !/^\/(?:inbox|settings|sessions|jobs(?:\/(?:new|\d{1,16}))?|(?:runs|chats)(?:\/\d{1,16})?)?$/.test(page)) {
    throw new HttpError(400, "Choose a pi-jobs page without query parameters");
  }
  if (route !== "triage" && route !== "pi") throw new HttpError(400, "Choose triage or Pi");

  // Use the development checkout, never a path supplied by the report or the installed module.
  const checkout = resolveCheckout(await ctx.checkouts(), [origin], "pi-jobs");
  if (checkout.status !== "found") {
    throw new HttpError(409, "Feedback needs one pi-jobs development checkout under PI_JOBS_REPO_ROOTS with the official GitHub remote.");
  }
  const remote = await git(checkout.path, ["remote", "get-url", "origin"]).catch(() => "");
  if (resolveCheckout([{ path: checkout.path, remotes: [remote] }], [origin]).status !== "found") {
    throw new HttpError(409, "The feedback checkout must use the official pi-jobs repository as origin.");
  }
  const { store, runner } = ctx;
  const input = await validateJob({
    name: "pi-jobs feedback",
    description: "Reports from the Feedback button. Review a proposed fix or continue in Pi.",
    repoPath: checkout.path, baseRef: "main", prompt,
    approveRuns: true, proposeBeforeApproval: true, timeoutMinutes: 60,
    setupCommand: "npm ci && npm --prefix ui ci", checkCommand: "npm run check",
  }, store.getSettings(), null, runner.piModels);
  const job = store.feedbackJob(input);
  if (!job.enabled || job.kind !== "agent" || job.repoPath !== checkout.path || !job.approveRuns || job.autoRelease || job.pushBranch) {
    throw new HttpError(409, `Check job #${job.id}: feedback needs the enabled pi-jobs checkout with approval required, branch push and automatic release off.`);
  }
  const payload = JSON.stringify({ message, page, version, revision }, null, 2);
  // Pi needs an idle, pending item to take ownership of, not a competing first look.
  const result = runner.trigger({ ...job, proposeBeforeApproval: route === "triage" }, "feedback", payload);
  if ("skipped" in result) throw new HttpError(409, result.skipped);
  return { runId: result.run.id };
}
