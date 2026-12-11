import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ChatAction } from "@/lib/api";
import { ActionCard } from "./ActionCard";

const action = (overrides: Partial<ChatAction>): ChatAction => ({
  type: "update_job",
  args: { jobId: 3 },
  title: 'Change job #3 "Nightly": checkCommand',
  changes: [{ field: "checkCommand", before: "", after: "npm test" }],
  risky: true,
  basis: "2026-11-24T00:00:00Z",
  status: "proposed",
  result: null,
  error: null,
  ...overrides,
});

test("a proposed risky short change shows humanized label, before and after inline, and applies or dismisses", () => {
  const onDecide = vi.fn();
  render(<ActionCard action={action({})} busy={false} onDecide={onDecide} />);
  expect(screen.getByText("Review carefully")).toBeTruthy();
  expect(screen.getByText('Change job #3 "Nightly": Check command')).toBeTruthy();
  expect(screen.getByText("Check command")).toBeTruthy();
  expect(screen.getByText("(none)")).toBeTruthy();
  expect(screen.getByText("npm test")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(onDecide.mock.calls).toEqual([["apply"], ["dismiss"]]);
});

test("a decided action shows its outcome and a new token once, without buttons", () => {
  render(
    <ActionCard
      action={action({ type: "create_token", title: 'Create API token "phone"', changes: [], status: "applied", result: 'Created API token "phone"' })}
      secret="pjt_secret_value"
      busy={false}
      onDecide={() => {}}
    />,
  );
  expect(screen.getByText("Applied")).toBeTruthy();
  expect(screen.getByText("pjt_secret_value")).toBeTruthy();
  expect(screen.getByText(/Shown once, and never to the agent/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
});

test("a new job's fields render with human-readable labels and values, with long code collapsed by default", () => {
  const script = ["cd ~/srv/app", "python3 - <<'PY'", "print('hello')", "PY"].join("\n");
  render(
    <ActionCard
      action={action({
        type: "create_job",
        title: 'Create job "Docs"',
        summary: "Checks for doc drift every morning.",
        risky: false,
        changes: [
          { field: "name", before: null, after: "Docs" },
          { field: "schedule", before: null, after: "0 9 * * *" },
          { field: "pushBranch", before: null, after: false },
          { field: "watchCommand", before: null, after: script },
        ],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );
  expect(screen.getByText("Checks for doc drift every morning.")).toBeTruthy();
  expect(screen.getByText("Daily 9:00 (0 9 * * *)")).toBeTruthy();
  expect(screen.getByText("Off")).toBeTruthy();
  expect(screen.queryByText("(none)")).toBeNull();
  expect(screen.queryByText(/print\('hello'\)/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /Watch command/ }));
  expect(screen.getByText(/print\('hello'\)/)).toBeTruthy();
});

test("updating a long script collapses to diff stats and lets the owner inspect diff or full code", () => {
  const before = ["line 1", "line 2", "line 3", "line 4", "line 5", "old_call()"].join("\n");
  const after = ["line 1", "line 2", "line 3", "line 4", "line 5", "new_call()", "extra_step()"].join("\n");
  render(
    <ActionCard
      action={action({
        title: 'Change job #12 "Gateway": watchCommand',
        changes: [{ field: "watchCommand", before, after }],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText('Change job #12 "Gateway": Watch command')).toBeTruthy();
  expect(screen.getByText("+2")).toBeTruthy();
  expect(screen.getByText("−1")).toBeTruthy();
  // Code is collapsed by default.
  expect(screen.queryByText(/new_call/)).toBeNull();

  // Expanding shows the diff by default, omitting distant unchanged lines.
  fireEvent.click(screen.getByRole("button", { name: /Watch command/ }));
  expect(screen.getByText(/old_call\(\)/)).toBeTruthy();
  expect(screen.getByText(/new_call\(\)/)).toBeTruthy();
  expect(screen.getByText(/unchanged line/)).toBeTruthy();

  // Switching to Full code shows the complete updated script.
  fireEvent.click(screen.getByRole("button", { name: "Full code" }));
  expect(screen.getByText(/line 1/)).toBeTruthy();
  expect(screen.getByText(/extra_step\(\)/)).toBeTruthy();
});

test("a long follow-up message shows a readable preview and expands on click", () => {
  const longMessage =
    "The retirement of qwen3.8-max-fw left its replacement off: Qwen4 Max is not in GET /models, so nothing replaced it. Turn the replacement on now following steps 2 to 5, wait for each route test, undo if none passed, and report the new shortcut and undo instructions cleanly.";
  render(
    <ActionCard
      action={action({
        type: "follow_up",
        title: `Message run #45 of job #12 "Gateway"'s item`,
        risky: false,
        changes: [{ field: "instructions", before: null, after: longMessage }],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText('Message run #45 · job #12 "Gateway"')).toBeTruthy();
  expect(screen.queryByText(/undo instructions cleanly/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show full message" }));
  expect(screen.getByText(longMessage)).toBeTruthy();
});

test("an applied card keeps its details tucked behind a Details toggle", () => {
  render(
    <ActionCard
      action={action({
        type: "follow_up",
        title: `Message run #45 of job #12 "Gateway"'s item`,
        risky: false,
        status: "applied",
        result: "Started run #48",
        changes: [{ field: "instructions", before: null, after: "Enable Qwen4 Max." }],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText("Applied")).toBeTruthy();
  expect(screen.getByText("Started run #48")).toBeTruthy();
  expect(screen.queryByText("Enable Qwen4 Max.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(screen.getByText("Enable Qwen4 Max.")).toBeTruthy();
});

test("an applied card inside a router links to the created run or updated job", () => {
  render(
    <MemoryRouter>
      <ActionCard
        action={action({
          type: "run_job",
          title: 'Run job #11 "Myai Mac release" now',
          risky: false,
          changes: [],
          status: "applied",
          result: "Started run #62",
          resultRunId: 62,
        })}
        busy={false}
        onDecide={() => {}}
      />
    </MemoryRouter>,
  );

  const link = screen.getByRole("link", { name: /Open run #62/ });
  expect(link.getAttribute("href")).toBe("/runs/62");
});

test("an applied start_session card links to the created chat", () => {
  render(
    <MemoryRouter>
      <ActionCard
        action={action({
          type: "start_session",
          title: "Start session in /Users/me/local_code/my-ai",
          risky: true,
          changes: [{ field: "cwd", before: null, after: "/Users/me/local_code/my-ai" }],
          status: "applied",
          result: "Started chat #31",
          resultChatId: 31,
        })}
        busy={false}
        onDecide={() => {}}
      />
    </MemoryRouter>,
  );

  const link = screen.getByRole("link", { name: /Open chat #31/ });
  expect(link.getAttribute("href")).toBe("/chats/31");
});

test("a proposed start_session card shows every folder and the full message expanded by default", () => {
  render(
    <ActionCard
      action={action({
        type: "start_session",
        title: "Start session in 2 folders",
        risky: true,
        changes: [
          { field: "allowedDirs", before: null, after: "/Users/me/local_code/repo-a\n/Users/me/local_code/repo-b" },
          { field: "message", before: null, after: "Fix scripts/release.sh in repo-a and verify repo-b." },
        ],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText(/\/Users\/me\/local_code\/repo-a/)).toBeTruthy();
  expect(screen.getByText(/\/Users\/me\/local_code\/repo-b/)).toBeTruthy();
  expect(screen.getByText("Fix scripts/release.sh in repo-a and verify repo-b.")).toBeTruthy();
});

test("an organize_jobs card displays destination folder groups inline", () => {
  render(
    <ActionCard
      action={action({
        type: "organize_jobs",
        title: "Organize 3 jobs into 2 folders",
        risky: false,
        changes: [
          {
            field: "moves",
            before: null,
            after: [
              "#15 DB backup: (unfiled) → Backups",
              "#18 Finance sync: Ops → Finance",
              "#14 GitHub mirror: (unfiled) → Backups",
            ].join("\n"),
          },
        ],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText("Backups")).toBeTruthy();
  expect(screen.getByText("Finance")).toBeTruthy();
  expect(screen.getByText("#15 DB backup")).toBeTruthy();
  expect(screen.getByText("#18 Finance sync")).toBeTruthy();
  expect(screen.getByText("from Ops")).toBeTruthy();
});

test("moving a job to a folder shows (unfiled) as the previous value", () => {
  render(
    <ActionCard
      action={action({
        type: "update_job",
        title: 'Move job #15 "DB backup" to folder "Backups"',
        risky: false,
        changes: [{ field: "folder", before: "", after: "Backups" }],
      })}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.getByText("Folder")).toBeTruthy();
  expect(screen.getByText("(unfiled)")).toBeTruthy();
  expect(screen.getByText("Backups")).toBeTruthy();
});
