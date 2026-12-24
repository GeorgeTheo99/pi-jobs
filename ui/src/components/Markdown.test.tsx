import { render } from "@testing-library/react";
import { Markdown } from "./Markdown";

test("renders an agent report's Markdown as elements, never as HTML", () => {
  const { container } = render(
    <Markdown
      text={[
        "**HS-1: feature idea.**",
        "",
        "- **Found:** `ScenesPage.tsx` renders in order.",
        "  - nested detail",
        "- See [docs](https://example.com) and <img src=x onerror=alert(1)>",
        "",
        "## Next",
        "1. One",
        "2. Two",
        "",
        "```",
        "npm test",
        "```",
      ].join("\n")}
    />,
  );
  expect(container.querySelector("p strong")?.textContent).toBe("HS-1: feature idea.");
  expect(container.querySelectorAll("ul > li")).toHaveLength(3);
  expect(container.querySelector("li code")?.textContent).toBe("ScenesPage.tsx");
  expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(container.querySelector("h3")?.textContent).toBe("Next");
  expect(container.querySelectorAll("ol > li")).toHaveLength(2);
  expect(container.querySelector("pre")?.textContent).toBe("npm test");
});

test("tables render as tables, with inline formatting in cells", () => {
  const { container } = render(<Markdown text={"| Commit | Message |\n|---|---|\n| `5280695` | Fix **typo** |\n| `ee17d6f` | Release 2 |"} />);
  expect(container.querySelectorAll("th")).toHaveLength(2);
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(container.querySelector("td code")?.textContent).toBe("5280695");
  expect(container.querySelector("td strong")?.textContent).toBe("typo");
});

test("renders file:// links cleanly without raw Markdown and jumps to matching diffs when fileNav is provided", () => {
  const onOpenFile = vi.fn();
  const { container } = render(
    <Markdown
      text={[
        "Updated [JobsPage.tsx](file:///Users/me/code/pi-jobs/ui/src/pages/JobsPage.tsx#L120-L145) and checked [notes.md](file:///Users/me/docs/notes.md#L8).",
        "Also saw file:///Users/me/code/pi-jobs/src/routes/admin.ts#L164.",
      ].join("\n")}
      fileNav={{
        matchFile: (p) => (p.endsWith("ui/src/pages/JobsPage.tsx") ? "ui/src/pages/JobsPage.tsx" : null),
        onOpenFile,
      }}
    />,
  );
  // Never leaks raw Markdown [label](file://...) or emits broken file:// anchor hrefs.
  expect(container.textContent).not.toContain("file:///");
  expect(container.querySelector('a[href^="file:"]')).toBeNull();

  // Matched diff file renders as a button that opens that diff.
  const jumpBtn = container.querySelector("button")!;
  expect(jumpBtn.textContent).toBe("JobsPage.tsx#L120-L145");
  jumpBtn.click();
  expect(onOpenFile).toHaveBeenCalledWith("ui/src/pages/JobsPage.tsx");

  // Unmatched file:// references render as readable inline code with full decoded path in title.
  const codes = [...container.querySelectorAll("code")];
  expect(codes.map((c) => c.textContent)).toEqual(["notes.md#L8", "routes/admin.ts#L164"]);
  expect(codes[0]?.getAttribute("title")).toBe("/Users/me/docs/notes.md#L8");
  expect(codes[1]?.getAttribute("title")).toBe("/Users/me/code/pi-jobs/src/routes/admin.ts#L164");
});
