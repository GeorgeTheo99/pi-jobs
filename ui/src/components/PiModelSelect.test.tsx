import { render, screen } from "@testing-library/react";
import { PiModelSelect } from "./PiModelSelect";

afterEach(() => vi.unstubAllGlobals());

function mockModels(models: unknown[], defaultModel: unknown = null) {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ models, defaultModel, error: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
}

test("vanilla pi-shared never mentions Databricks in group labels", async () => {
  mockModels(
    [
      { alias: "qwen", aliases: [], name: "Qwen 3 Coder (local)", group: "local", provider: "omlx", model: "qwen3-coder", gateway: false, default: false },
      { alias: "sonnet", aliases: [], name: "Claude Sonnet 4.6", group: "cloud", provider: "openrouter", model: "anthropic/claude-sonnet-4.6", gateway: true, default: false },
      { alias: "openai", aliases: [], name: "gpt-6-astra", group: "direct", provider: "openai", model: "gpt-6-astra", gateway: false, default: false },
    ],
    { provider: "openai-codex", model: "gpt-6-astra", alias: "openai" },
  );
  const { container } = render(<PiModelSelect value={null} onChange={() => {}} />);
  expect(await screen.findByRole("option", { name: /sonnet — Claude Sonnet 4\.6/ })).toBeTruthy();
  const labels = [...container.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"));
  expect(labels).toEqual(["Cloud", "Local", "Direct subscriptions"]);
  expect(container.textContent).not.toMatch(/databricks/i);
  expect(screen.getByRole("option", { name: /Pi's profile default \(openai · gpt-6-astra\)/ })).toBeTruthy();
});

test("shows Databricks & Cloud group label only when Databricks models are present", async () => {
  mockModels([
    { alias: "opus55", aliases: [], name: "Claude Opus 5.5 via Databricks", group: "cloud", provider: "model-gateway", model: "system.ai.claude-opus-5-5", gateway: true, default: false },
  ]);
  const { container } = render(<PiModelSelect value="opus55" onChange={() => {}} />);
  expect(await screen.findByRole("option", { name: /opus55 — Claude Opus 5\.5 via Databricks/ })).toBeTruthy();
  const labels = [...container.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"));
  expect(labels).toEqual(["Databricks & Cloud"]);
  expect(container.textContent).toContain("model-gateway/system.ai.claude-opus-5-5");
});
