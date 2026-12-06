import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { scoreFolderMatch } from "@/lib/folderSearch";
import { FolderAccessPicker } from "./FolderAccessPicker";

afterEach(() => {
  vi.restoreAllMocks();
});

test("scoreFolderMatch ranks exact, prefix, word-token, and fuzzy matches in order", () => {
  const ktima = { path: "/Users/me/local_code/ktima", name: "ktima", label: "ktima", isGit: true };
  const myAi = { path: "/Users/me/local_code/my-ai", name: "my-ai", label: "my-ai", isGit: true };
  const myAiSites = { path: "/Users/me/local_code/my-ai-sites", name: "my-ai-sites", label: "my-ai-sites", isGit: true };
  const photo = { path: "/Users/me/local_code/PhotoPursuit", name: "PhotoPursuit", label: "PhotoPursuit", isGit: true };
  const greek = { path: "/Users/me/local_code/LanguageLearning/GreekFlow", name: "GreekFlow", label: "LanguageLearning/GreekFlow", isGit: true };

  expect(scoreFolderMatch(ktima, "ktima")).toBeGreaterThan(scoreFolderMatch(ktima, "kti"));
  expect(scoreFolderMatch(myAi, "my ai")).toBeGreaterThan(0);
  expect(scoreFolderMatch(photo, "ph pu")).toBeGreaterThan(0);
  expect(scoreFolderMatch(greek, "lang greek")).toBeGreaterThan(0);
  expect(scoreFolderMatch(ktima, "ktm")).toBeGreaterThan(0);
  expect(scoreFolderMatch(myAi, "my-ai")).toBeGreaterThan(scoreFolderMatch(myAiSites, "my-ai"));
  expect(scoreFolderMatch(ktima, "zzzz")).toBe(0);
});

test("FolderAccessPicker expands nested subfolders inline and supports keyboard search + direct path entry", async () => {
  vi.spyOn(api, "repos").mockResolvedValue({
    repos: [
      { path: "/Users/me/local_code/ktima", label: "ktima" },
      { path: "/Users/me/local_code/my-ai", label: "my-ai" },
      { path: "/Users/me/local_code/LanguageLearning/GreekFlow", label: "LanguageLearning/GreekFlow" },
    ],
    roots: ["/Users/me/local_code"],
  });
  vi.spyOn(api, "dirs").mockImplementation(async (target?: string) => {
    if (target === "/Users/me/local_code/ktima") {
      return {
        path: "/Users/me/local_code/ktima",
        parent: "/Users/me/local_code",
        isGit: true,
        roots: [
          { label: "~/local_code", path: "/Users/me/local_code" },
          { label: "~", path: "/Users/me" },
        ],
        entries: [
          { name: "counties", path: "/Users/me/local_code/ktima/counties", isGit: false },
          { name: "saas", path: "/Users/me/local_code/ktima/saas", isGit: false },
        ],
      };
    }
    return {
      path: "/Users/me/local_code",
      parent: "/Users/me",
      isGit: false,
      roots: [
        { label: "~/local_code", path: "/Users/me/local_code" },
        { label: "~", path: "/Users/me" },
      ],
      entries: [
        { name: "ktima", path: "/Users/me/local_code/ktima", isGit: true },
        { name: "LanguageLearning", path: "/Users/me/local_code/LanguageLearning", isGit: false },
      ],
    };
  });

  const changes: string[][] = [];
  render(
    <FolderAccessPicker
      dirs={[]}
      onChange={(next) => {
        changes.push(next);
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));

  // Expand ktima inline in the nested tree and select its subfolder.
  const expandKtima = await screen.findByRole("button", { name: "Expand ktima" });
  fireEvent.click(expandKtima);
  const saasBtn = await screen.findByRole("button", { name: /^saas$/ });
  fireEvent.click(saasBtn);
  expect(changes.at(-1)).toEqual(["/Users/me/local_code/ktima/saas"]);

  // Clicking a search result browses into it without allowing it; the folder is allowed from there.
  const search = screen.getByRole("searchbox", { name: /Search repositories and folders/ });
  fireEvent.change(search, { target: { value: "ktima" } });
  fireEvent.click(await screen.findByTitle("Open /Users/me/local_code/ktima"));
  const crumbs = await screen.findByRole("navigation", { name: "Folder breadcrumbs" });
  await waitFor(() => expect(crumbs.textContent).toContain("ktima"));
  expect(await screen.findByRole("button", { name: /^counties$/ })).toBeTruthy();
  expect(changes).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /Allow this folder/ }));
  expect(changes.at(-1)).toEqual(["/Users/me/local_code/ktima"]);

  // Token search finds a nested repo; the row's Allow button and Cmd+Enter allow it directly.
  fireEvent.change(search, { target: { value: "lang greek" } });
  await screen.findByText("GreekFlow");
  fireEvent.keyDown(search, { key: "Enter", metaKey: true });
  await waitFor(() => expect(changes.at(-1)).toEqual(["/Users/me/local_code/LanguageLearning/GreekFlow"]));
  fireEvent.change(search, { target: { value: "ktima" } });
  fireEvent.click(await screen.findByRole("button", { name: "Allow ktima" }));
  expect(changes.at(-1)).toEqual(["/Users/me/local_code/ktima"]);

  // Typing a path lets Enter add it directly.
  fireEvent.change(search, { target: { value: "~/custom/dir/" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(changes.at(-1)).toEqual(["~/custom/dir"]);
});
