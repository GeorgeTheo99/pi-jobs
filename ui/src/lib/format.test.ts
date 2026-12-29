import { describeSchedule, duration, parseSubmission, queuedBehind, relativeTime, repoName, runDelaySummary, runDuration, submissionTitle, summarizePayload } from "./format";

const NOW = Date.parse("2026-11-09T12:00:00Z");

test("relativeTime picks the largest whole unit", () => {
  expect(relativeTime("2026-11-09T15:00:00Z", NOW)).toBe("in 3 hours");
  expect(relativeTime("2026-11-09T11:55:00Z", NOW)).toBe("5 minutes ago");
  expect(relativeTime("2026-11-09T12:00:20Z", NOW)).toBe("in under a minute");
  expect(relativeTime("2026-11-09T11:59:50Z", NOW)).toBe("just now");
});

test("duration formats running and finished runs", () => {
  expect(duration(null, null, NOW)).toBe("—");
  expect(duration("2026-11-09T11:59:15Z", null, NOW)).toBe("45s");
  expect(duration("2026-11-09T11:00:00Z", "2026-11-09T11:12:05Z")).toBe("12m 5s");
  expect(duration("2026-11-09T09:30:00Z", null, NOW)).toBe("2h 30m");
});

test("describeSchedule names presets, hourly, weekly and monthly schedules, and passes custom crons through", () => {
  expect(describeSchedule(null)).toBe("No schedule");
  expect(describeSchedule("0 6 * * *")).toBe("Daily 6:00");
  expect(describeSchedule("*/10 * * * *")).toBe("Every 10 min");
  expect(describeSchedule("17 * * * *")).toBe("Hourly at :17");
  expect(describeSchedule("0 */2 * * *")).toBe("Every 2 hours");
  expect(describeSchedule("30 7 * * *")).toBe("Daily 7:30");
  expect(describeSchedule("0 9 * * 1-5")).toBe("Weekdays 9:00");
  expect(describeSchedule("30 8 * * 1")).toBe("Mondays 8:30");
  expect(describeSchedule("0 9 * * 1,3,5")).toBe("Mon, Wed, Fri 9:00");
  expect(describeSchedule("5 4 1 * *")).toBe("Monthly on 1st at 4:05");
  expect(describeSchedule("0 9 1,15 * *")).toBe("1st & 15th at 9:00");
  expect(describeSchedule("5 4 1 6 *")).toBe("5 4 1 6 *");
});

test("repoName uses the last path segment", () => {
  expect(repoName("/Users/me/local_code/model-gateway/")).toBe("model-gateway");
});

test("summarizePayload picks a headline and labels plain fields", () => {
  const summary = summarizePayload(
    JSON.stringify({
      id: "home-server/e123",
      kind: "problem",
      release: null,
      has_diagnostics: true,
      attempts: 2,
      context: { page: "/automations" },
      description: "Let me reorder scenes",
      receivedAt: "2026-11-22T22:55:21.845Z",
    }),
  );
  expect(summary.headline).toBe("Let me reorder scenes");
  expect(summary.fields.map((f) => f.label)).toEqual(["Id", "Kind", "Has diagnostics", "Attempts", "Received at"]);
  expect(summary.fields[2].value).toBe("Yes");
  expect(summary.fields[4].value).not.toContain("2026-11-22T");
});

test("summarizePayload prefers a title and handles text, arrays and nothing", () => {
  expect(summarizePayload('{"description": "Details", "title": "Crash when saving"}').headline).toBe("Crash when saving");
  expect(summarizePayload("plain text body\nsecond line")).toEqual({ headline: "plain text body", fields: [] });
  expect(summarizePayload("[1, 2]")).toEqual({ headline: null, fields: [] });
  expect(summarizePayload(null)).toEqual({ headline: null, fields: [] });
  expect(summarizePayload("x".repeat(300)).headline).toHaveLength(100);
});

test("the item heading uses only a short explicit title or subject alongside another written field", () => {
  expect(submissionTitle(JSON.stringify({ subject: "Secondary", Title: "Issue", body: "Report" }))).toBe("Issue");
  expect(submissionTitle(JSON.stringify({ subject: "Question", message: "Why?" }))).toBe("Question");
  expect(submissionTitle(JSON.stringify({ reference: "APP-42", title: "Just a title", body: "  " }))).toBeNull();
  expect(submissionTitle(JSON.stringify({ description: "First", summary: "Other" }))).toBeNull();
  expect(submissionTitle(JSON.stringify({ title: "Title\ncontinued", body: "Report" }))).toBeNull();
  expect(submissionTitle(JSON.stringify({ title: "x".repeat(300), body: "Report" }))).toBeNull();
  expect(submissionTitle(null)).toBeNull();
});

test("preview clipping never consumes written fields or changes their order or whitespace", () => {
  const title = `${"a".repeat(98)}📷${"b".repeat(80)}`;
  const payload = JSON.stringify({
    text: " first\n\nline ", title, BODY: "2026-11-22T00:00:00Z", message: "  ", summary: "A summary",
    details: { description: "Nested data" }, description: "More", subject: "Last", attempts: 2,
  });
  expect(summarizePayload(payload).headline).toBe("Last");
  expect(summarizePayload(JSON.stringify({ title })).headline).toBe(`${"a".repeat(98)}…`);
  expect(parseSubmission(payload)).toEqual({
    written: [
      { label: "Text", value: " first\n\nline " },
      { label: "Title", value: title },
      { label: "Body", value: "2026-11-22T00:00:00Z" },
      { label: "Summary", value: "A summary" },
      { label: "Description", value: "More" },
      { label: "Subject", value: "Last" },
    ],
    fields: [{ label: "Attempts", value: "2" }],
    raw: payload,
  });
});

test("plain and JSON strings retain the entire report beyond the first line", () => {
  const report = "  First line\r\n\nSecond line\n  ";
  for (const payload of [report, JSON.stringify(report)]) {
    expect(summarizePayload(payload).headline).toBe("First line");
    expect(parseSubmission(payload)?.written).toEqual([{ label: "Text", value: report }]);
  }
  expect(parseSubmission(null)).toBeNull();
  expect(parseSubmission(" \n ")).toBeNull();
  expect(parseSubmission('[{"body":"nested"}]')?.written).toEqual([]);
});

test("runDuration distinguishes awake runtime from wall-clock elapsed time across sleep", () => {
  expect(runDuration({ startedAt: "2026-11-09T11:00:00Z", finishedAt: "2026-11-09T11:00:40Z", awakeMs: 40_000 })).toEqual({
    text: "40s",
    slept: false,
  });
  expect(runDuration({ startedAt: "2026-11-09T02:00:00Z", finishedAt: "2026-11-09T11:00:40Z", awakeMs: 40_000 })).toEqual({
    text: "40s awake (9h 0m elapsed)",
    slept: true,
  });
});

test("queuedBehind names the run a queued run waits for", () => {
  expect(queuedBehind({ waitReason: "directory", waitingForRunId: 130 })).toBe(
    "Waiting for run #130 to finish: commands and releases run one at a time in a directory.",
  );
  expect(queuedBehind({ waitReason: "item", waitingForRunId: 7 })).toBe("Waiting for run #7 of this item to finish.");
  expect(queuedBehind({ waitReason: "slot" })).toBeNull();
});

test("runDelaySummary distinguishes sleep, server downtime, and queue waits", () => {
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "queued",
      createdAt: "2026-11-09T11:59:00Z",
      startedAt: null,
      waitReason: "sleep_settle",
    }, NOW),
  ).toContain("Waiting for Mac to stay awake");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T11:00:00Z",
      startedAt: "2026-11-09T11:00:00Z",
      scheduledFor: "2026-11-09T04:00:00Z",
      caughtUp: true,
      delayedReason: "server_down",
    }, NOW),
  ).toContain("pi-jobs wasn't running");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T11:00:00Z",
      startedAt: "2026-11-09T11:00:00Z",
      scheduledFor: "2026-11-09T04:00:00Z",
      caughtUp: true,
      delayedReason: "sleep",
    }, NOW),
  ).toContain("Mac was asleep");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T04:00:00Z",
      startedAt: "2026-11-09T11:00:00Z",
      scheduledFor: "2026-11-09T04:00:00Z",
      caughtUp: true,
    }, NOW),
  ).toContain("server was down or Mac asleep");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T08:30:00Z",
      startedAt: "2026-11-09T08:48:35Z",
      scheduledFor: "2026-11-09T08:30:00Z",
      delayedReason: "directory",
    }, NOW),
  ).toBe("Delayed 18m 35s waiting for another run in this directory");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T08:30:00Z",
      startedAt: "2026-11-09T08:48:35Z",
      scheduledFor: "2026-11-09T08:30:00Z",
    }, NOW),
  ).toBe("Delayed 18m 35s in queue");
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T08:30:00Z",
      startedAt: "2026-11-09T08:48:35Z",
      requestedBy: "admin",
    }, NOW),
  ).toBeNull();
  expect(
    runDelaySummary({
      trigger: "schedule",
      status: "succeeded",
      createdAt: "2026-11-09T11:00:00Z",
      startedAt: "2026-11-09T11:00:05Z",
    }, NOW),
  ).toBeNull();
});
