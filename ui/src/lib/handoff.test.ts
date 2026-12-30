import { afterEach, expect, test, vi } from "vitest";
import { api, ApiError, type HandoffRecord } from "./api";
import { freshHomeRetry, openAgentTopic, openHandoffSession } from "./handoff";

afterEach(() => vi.restoreAllMocks());

function terminal() {
  const popup = { opener: window, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  return popup;
}

const session = { id: 17, currentTarget: "0:6", terminalUrl: "/terminal/" } as HandoffRecord;

test("a fresh Home requires an explicit retry with both reviewed fields", async () => {
  const popup = terminal();
  const retry = { freshHome: "16", revision: "3" };
  const conflict = new ApiError(409, "Agent changed", retry);
  const open = vi.spyOn(api, "openTopic").mockRejectedValueOnce(conflict).mockResolvedValue(session);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue(session);
  await expect(openAgentTopic(null, "ellis", "Home", true)).rejects.toBe(conflict);
  expect(open).toHaveBeenCalledExactlyOnceWith(null, "ellis", "Home");
  expect(focus).not.toHaveBeenCalled();
  expect(popup.close).toHaveBeenCalledOnce();
  expect(freshHomeRetry(conflict)).toEqual(retry);
  expect(freshHomeRetry(new ApiError(409, "Other topic"))).toBeNull();
  expect(freshHomeRetry(new ApiError(409, "Missing revision", { freshHome: "16" }))).toBeNull();
  expect(freshHomeRetry(new ApiError(403, "Denied", retry))).toBeNull();
  const next = terminal();
  await expect(openAgentTopic(null, "ellis", "Home", true, retry)).resolves.toContain("0:6");
  expect(open).toHaveBeenLastCalledWith(null, "ellis", "Home", retry);
  expect(focus).toHaveBeenCalledExactlyOnceWith(17);
  expect(next.location.href).toBe(`${window.location.origin}/terminal/`);
});

test("expired access navigates the pre-opened mobile tab and still reports the 409 without resuming", async () => {
  const popup = terminal();
  const expired = new ApiError(409, "Exit Pi", { expiredTopic: "17", terminalUrl: "/terminal/" });
  vi.spyOn(api, "openTopic").mockRejectedValue(expired);
  const focus = vi.spyOn(api, "focusHandoff").mockRejectedValue(expired);
  const resume = vi.spyOn(api, "resumeHandoff");
  const opening = openAgentTopic(null, "ellis", "Home", true);
  expect(window.open).toHaveBeenCalledExactlyOnceWith("", "_blank");
  expect(popup.opener).toBeNull();
  await expect(opening).rejects.toBe(expired);
  expect(popup.location.href).toBe(`${window.location.origin}/terminal/`);
  expect(popup.close).not.toHaveBeenCalled();
  expect(focus).not.toHaveBeenCalled();
  const next = terminal();
  await expect(openHandoffSession(session)).rejects.toBe(expired);
  expect(next.location.href).toBe(`${window.location.origin}/terminal/`);
  expect(resume).not.toHaveBeenCalled();
});

test("other errors and unsafe terminal URLs never navigate a tab", async () => {
  const open = vi.spyOn(api, "openTopic");
  for (const error of [
    new ApiError(409, "Other conflict", { terminalUrl: "/terminal/" }),
    new ApiError(403, "Forbidden", { expiredTopic: "17", terminalUrl: "/terminal/" }),
    ...["javascript:alert(1)", "//example.org/", "/\\example.org/", "https://user@example.org/", "https:///example.org/", "relative"]
      .map(terminalUrl => new ApiError(409, "Expired", { expiredTopic: "17", terminalUrl })),
  ]) {
    const popup = terminal();
    open.mockRejectedValueOnce(error);
    await expect(openAgentTopic("garden", "ellis", "Planning", true)).rejects.toBe(error);
    expect(popup.close).toHaveBeenCalledOnce();
    expect(popup.location.href).toBe("");
  }
  const popup = terminal();
  const wrongWindow = new ApiError(409, "Expired", { expiredTopic: "18", terminalUrl: "/terminal/" });
  vi.spyOn(api, "focusHandoff").mockRejectedValueOnce(wrongWindow).mockResolvedValueOnce({ ...session, terminalUrl: "//example.org/" });
  await expect(openHandoffSession(session)).rejects.toBe(wrongWindow);
  await expect(openHandoffSession(session)).rejects.toThrow(/terminal address/);
  expect(popup.location.href).toBe("");
  expect(popup.close).toHaveBeenCalledTimes(2);
});
