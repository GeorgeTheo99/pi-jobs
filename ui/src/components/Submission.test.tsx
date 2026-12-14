import { fireEvent, render, screen, within } from "@testing-library/react";
import { Submission } from "./Submission";

afterEach(() => vi.unstubAllGlobals());

test("a 3,512-character report is readable and copyable through the last line without opening details", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const last = "\n\nPlease don't upload until I hit Send.";
  const description = `📷 Draft\n\nhttps://example.test/`.padEnd(3512 - last.length, "x") + last;
  const payload = JSON.stringify({ reference: "APP-42", description, detail: { internal: true } });
  render(<Submission payload={payload} />);
  const report = screen.getByRole("region", { name: "Original submission" });
  const body = within(report).getByText(/until I hit Send/);
  expect(body.textContent).toBe(description);
  expect(body.closest('[class*="line-clamp"], [class*="truncate"]')).toBeNull();
  expect(report.textContent).not.toContain("APP-42");
  fireEvent.click(screen.getByRole("button", { name: "Copy submission" }));
  expect(await screen.findByText("Copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(description);
  fireEvent.click(screen.getByRole("button", { name: "More details" }));
  expect(screen.getByText("APP-42")).toBeTruthy();
  expect(screen.getByText(/internal/).textContent).toBe(payload);
});

test("labels and copies only written fields in source order, treating all markup as text", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const body = "  <img src='https://example.test/'>\n[Proceed](https://example.test/)  ";
  const title = "Attachments";
  const message = "\nSecond note";
  const { container } = render(<Submission payload={JSON.stringify({ body, title, extra: "metadata", message })} />);
  expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Body", "Title", "Message"]);
  expect(screen.getByText(/<img/).textContent).toBe(body);
  expect(container.querySelector("img, a")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy submission" }));
  expect(await screen.findByText("Copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith([body, title, message].join("\n\n"));
});

test("a lone title is presented in full, and clipboard denial leaves manual copying available", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("Denied")) } });
  const title = `${"word ".repeat(160)}last word`;
  render(<Submission payload={JSON.stringify({ title })} />);
  expect(screen.getByText(/last word/).textContent).toBe(title);
  expect(screen.queryByText("Title")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy submission" }));
  expect(await screen.findByText(/Select the text/)).toBeTruthy();
  expect(screen.getByText(/last word/).textContent).toBe(title);
});

test("no payload adds nothing; unknown data gets a disclosure instead of an empty report", () => {
  const { container, rerender } = render(<Submission payload={null} />);
  expect(container.childElementCount).toBe(0);
  const payload = JSON.stringify({ extra: "Custom", details: { body: "Nested" } });
  rerender(<Submission payload={payload} />);
  expect(screen.queryByText("Original submission")).toBeNull();
  expect(screen.queryByText("Custom")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View submitted data" }));
  expect(screen.getByText("Custom")).toBeTruthy();
  expect(screen.getByText(/Nested/).textContent).toBe(payload);
  expect(screen.queryByRole("button", { name: "Copy submission" })).toBeNull();
});
