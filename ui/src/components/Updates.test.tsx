import { act, fireEvent, render, screen } from "@testing-library/react";
import { api, type UpdateCheck, type UpdateStatus } from "@/lib/api";
import { Updates } from "./Updates";

const idle: UpdateStatus = { installed: "1.0", running: "1.0", phase: "idle", message: null };
const release: UpdateCheck = { installed: "1.0", latest: "1.1", available: true, notes: "- Faster runs", revision: "abc123" };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("only checks on request and installs the reviewed revision only after confirmation", async () => {
  const fetch = vi.fn<typeof window.fetch>()
    .mockResolvedValueOnce(Response.json(idle))
    .mockResolvedValueOnce(Response.json(release))
    .mockResolvedValueOnce(Response.json({ ...idle, phase: "building" }))
    .mockResolvedValueOnce(Response.json({ ...idle, phase: "waiting", message: "Waiting for a run to finish." }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("localStorage", { getItem: () => null });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<Updates />);
  expect(await screen.findByText("pi-jobs 1.0 installed")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/update$/), expect.objectContaining({ method: "GET" }));

  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(await screen.findByText("Faster runs")).toBeTruthy();
  expect(screen.getByText("Release notes for 1.1")).toBeTruthy();
  expect(fetch).toHaveBeenNthCalledWith(2, expect.stringMatching(/\/api\/update\/check$/), expect.objectContaining({ method: "POST", body: "{}" }));
  const install = screen.getByRole("button", { name: "Update this server" });
  fireEvent.click(install);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("from 1.0 to 1.1 on this server only"));
  expect(fetch).toHaveBeenCalledTimes(2);

  fireEvent.click(install);
  expect(await screen.findByText("Waiting for a run to finish.")).toBeTruthy();
  expect(fetch).toHaveBeenNthCalledWith(3, expect.stringMatching(/\/api\/update$/), expect.objectContaining({
    method: "POST", body: JSON.stringify({ revision: release.revision }),
  }));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("Faster runs")).toBeTruthy();
});

test("shows a rejected revision and never retries the install automatically", async () => {
  vi.spyOn(api, "updateStatus").mockResolvedValue(idle);
  vi.spyOn(api, "checkUpdate").mockResolvedValue(release);
  const start = vi.spyOn(api, "startUpdate").mockRejectedValue(new Error("Release changed. Check again."));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<Updates />);
  fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
  fireEvent.click(await screen.findByRole("button", { name: "Update this server" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Release changed/);
  expect(start).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Check for updates" }).hasAttribute("disabled")).toBe(false);
});

test("resumes an active update, retries through a restart and stops polling once complete", async () => {
  vi.useFakeTimers();
  const status = vi.spyOn(api, "updateStatus")
    .mockResolvedValueOnce({ ...idle, installed: "1.1", phase: "installing" })
    .mockRejectedValueOnce(new Error("Network error"))
    .mockResolvedValueOnce({ ...idle, installed: "1.1", running: "1.1", phase: "complete" });
  await act(async () => { render(<Updates />); });
  expect(screen.getByText("pi-jobs 1.1 installed · 1.0 running")).toBeTruthy();
  expect(screen.getByText("Installing the update…")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(screen.getByText(/Reconnecting/)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(screen.getByText(/Update complete/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh page" })).toBeTruthy();
  expect(screen.getByText(/Save any settings changes/)).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(status).toHaveBeenCalledTimes(3);
});

test("disables checks while pending and lets the user retry a failed check", async () => {
  vi.spyOn(api, "updateStatus").mockResolvedValue(idle);
  vi.spyOn(api, "checkUpdate")
    .mockRejectedValueOnce(new Error("Could not reach the release server."))
    .mockResolvedValueOnce({ ...release, latest: "1.0", available: false, notes: "" });
  render(<Updates />);
  const check = await screen.findByRole("button", { name: "Check for updates" });
  fireEvent.click(check);
  expect(check.hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/45 seconds/)).toBeTruthy();
  expect((await screen.findByRole("alert")).textContent).toMatch(/Could not reach/);
  fireEvent.click(check);
  expect(await screen.findByText(/up to date/)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Update this server" })).toBeNull();
});

test("shows the server's failure reason and allows another check", async () => {
  vi.spyOn(api, "updateStatus").mockResolvedValue({ ...idle, phase: "failed", message: "Build failed." });
  render(<Updates />);
  expect((await screen.findByRole("alert")).textContent).toContain("Build failed.");
  expect(screen.getByRole("button", { name: "Check for updates" }).hasAttribute("disabled")).toBe(false);
});
