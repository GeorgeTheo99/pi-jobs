import { fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { PathPicker } from "./PathPicker";

afterEach(() => {
  vi.restoreAllMocks();
});

test("repo mode lists and filters server repositories and selects one on click", async () => {
  vi.spyOn(api, "repos").mockResolvedValue({
    roots: ["/Users/me/local_code"],
    repos: [
      { label: "model-gateway", path: "/Users/me/local_code/model-gateway" },
      { label: "LanguageLearning/GreekFlow", path: "/Users/me/local_code/LanguageLearning/GreekFlow" },
    ],
  });
  const onChange = vi.fn();
  render(
    <PathPicker
      id="repo"
      aria-invalid={false}
      mode="repo"
      value=""
      placeholder="/Users/me/local_code/model-gateway"
      onChange={onChange}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Choose…" }));
  await screen.findByText("model-gateway");
  expect(screen.getByText("LanguageLearning/GreekFlow")).toBeTruthy();

  fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), { target: { value: "greek" } });
  expect(screen.queryByText("model-gateway")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /LanguageLearning\/GreekFlow/ }));
  expect(onChange).toHaveBeenCalledWith("/Users/me/local_code/LanguageLearning/GreekFlow");
});

test("directory mode opens the folder browser and lets the owner browse and pick any directory", async () => {
  const dirs = vi.spyOn(api, "dirs").mockImplementation(async (dirPath?: string) => {
    if (dirPath === "/Users/me/local_code/backups") {
      return {
        path: "/Users/me/local_code/backups",
        parent: "/Users/me/local_code",
        isGit: false,
        roots: [{ label: "~/local_code", path: "/Users/me/local_code" }],
        entries: [],
      };
    }
    return {
      path: "/Users/me/local_code",
      parent: "/Users/me",
      isGit: false,
      roots: [{ label: "~/local_code", path: "/Users/me/local_code" }],
      entries: [
        { name: "backups", path: "/Users/me/local_code/backups", isGit: false },
        { name: "my-ai", path: "/Users/me/local_code/my-ai", isGit: true },
      ],
    };
  });
  const onChange = vi.fn();
  render(
    <PathPicker
      id="dir"
      aria-invalid={false}
      mode="directory"
      value=""
      placeholder="/Users/me/local_code/backups"
      onChange={onChange}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Choose…" }));
  await screen.findByText("backups");
  fireEvent.click(screen.getByRole("button", { name: "backups" }));
  await screen.findByText("No subfolders here.");
  expect(dirs).toHaveBeenCalledWith("/Users/me/local_code/backups");

  fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
  expect(onChange).toHaveBeenCalledWith("/Users/me/local_code/backups");
});
