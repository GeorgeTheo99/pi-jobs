// These labels change the presentation of known pi-jobs questions only. Pi still gets a
// boolean response to its original question ID, never an action inferred from a message.
const labels: [RegExp, string][] = [
  [/^Start one run for \d+ items\?$/, "Start combined run"],
  [/^Accept batch #\d+ without releasing\?$/, "Accept without releasing"],
  [/^Split batch #\d+ back into \d+ items\?$/, "Split batch"],
  [/^Resolve item #\d+\?$/, "Resolve item"],
  [/^Post a progress report on item #\d+\?$/, "Post report"],
  [/^Start a follow-up for run #\d+\?$/, "Start follow-up"],
  [/^Ask a question for run #\d+\?$/, "Ask question"],
  [/^Request a proposal for run #\d+\?$/, "Request proposal"],
  [/^Cancel work for run #\d+\?$/, "Cancel run"],
  [/^Verify the release again for run #\d+\?$/, "Verify release"],
  [/^Change the agent for run #\d+\?$/, "Change agent"],
  [/^Reply to this item\?$/, "Send reply"],
  [/^Approve this plan and start work\?$/, "Approve and start"],
  [/^Start work on this item\?$/, "Start work"],
  [/^Run this command again\?$/, "Run again"],
  [/^Apply this job fix\?$/, "Apply fix"],
  [/^Update pi-jobs server defaults\?$/, "Update defaults"],
  [/^Return work to pi-jobs\?$/, "Return work"],
  [/^Open in Pi on the server\?$/, "Open in Pi"],
  [/^Create this job\?$/, "Create job"],
  [/^Approve run #\d+\?$/, "Approve and start"],
  [/^Dismiss run #\d+\?$/, "Dismiss run"],
  [/^Release changes for .+ \(job #\d+\)\?$/, "Release changes"],
  [/^Run .+ \(job #\d+\) now\?$/, "Run now"],
  [/^Update .+ \(job #\d+\)\?$/, "Save changes"],
];

export function decisionLabel(title: string) {
  const direct = /^(?:Close|Reopen) \d+ items?\?$|^(?:Run|Update|Import|Archive|Delete) \d+ jobs?\?$|^(?:Resume|Focus) Pi session\?$/.test(title);
  return direct ? title.slice(0, -1) : labels.find(([pattern]) => pattern.test(title))?.[1] ?? "Confirm";
}
