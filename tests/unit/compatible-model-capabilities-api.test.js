import { beforeEach, describe, expect, it, vi } from "vitest";
import { installModelCapabilityOverrides } from "../../open-sse/providers/modelCapabilityOverrides.js";

const db = vi.hoisted(() => ({
  rows: [],
  connections: [],
  getCustomModels: vi.fn(),
  addCustomModel: vi.fn(),
  deleteCustomModel: vi.fn(),
  getModelAliases: vi.fn(async () => ({})),
  setModelAlias: vi.fn(),
  getProviderConnections: vi.fn(),
  getProviderNodes: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
}));
vi.mock("@/models", () => db);
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));
vi.mock("@/lib/db/repos/modelCapabilityRepo.js", () => ({ getModelCapabilityOverrides: vi.fn(async () => []) }));
vi.mock("@/shared/constants/config", () => ({ AI_MODELS: [] }));
vi.mock("@/shared/constants/providers", async (importOriginal) => ({
  ...(await importOriginal()), FREE_PROVIDERS: {},
}));
vi.mock("open-sse/providers/customModelFormats.js", () => ({ refreshCustomModelFormats: vi.fn() }));

const { POST } = await import("../../src/app/api/models/custom/route.js");
const { GET } = await import("../../src/app/api/models/route.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");

beforeEach(async () => {
  vi.clearAllMocks();
  db.rows = [];
  db.connections = [];
  db.getCustomModels.mockImplementation(async () => db.rows);
  db.getProviderConnections.mockImplementation(async () => db.connections);
  db.addCustomModel.mockImplementation(async (model) => {
    const index = db.rows.findIndex((row) => row.providerAlias === model.providerAlias && row.id === model.id && row.type === model.type);
    if (index < 0) db.rows.push(model);
    else db.rows[index] = { ...db.rows[index], ...model };
    return index < 0;
  });
  await installModelCapabilityOverrides(async () => db.rows.map((model) => ({
    provider: model.providerAlias, model: model.id, caps: model.caps,
  })));
});

async function save(providerAlias, caps) {
  const response = await POST(new Request("http://localhost/api/models/custom", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ providerAlias, id: "realname-free", type: "llm", caps }),
  }));
  expect(response.status).toBe(200);
  return response.json();
}

describe("compatible custom model capabilities end to end", () => {
  it.each(["openai-compatible-chat-test", "anthropic-compatible-test"])(
    "persists flags and publishes them in dashboard and client catalogs on %s",
    async (provider) => {
      db.connections = [{
        id: "connection-1", provider, isActive: true,
        providerSpecificData: { prefix: "custom", enabledModels: ["realname-free"] },
      }];
      expect(await save(provider, { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000 }))
        .toEqual({ success: true, added: true });
      expect(db.rows[0].caps).toEqual({ vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000 });
      expect(getCapabilitiesForModel(provider, "realname-free")).toMatchObject({ vision: true, reasoning: true });
      const dashboard = await (await GET(new Request("http://localhost/api/models"))).json();
      expect(dashboard.models[0]).toMatchObject({
        fullModel: `${provider}/realname-free`, caps: { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000 },
      });
      const catalog = await buildModelsList(["llm"], { skipDynamicFetch: true });
      const model = catalog.find((entry) => entry.id === "custom/realname-free");
      expect(model).toMatchObject({
        capabilities: { vision: true, reasoning: true }, context_length: 1000000, max_completion_tokens: 128000,
      });
      expect(model.thinking_levels).toContain("high");
    },
  );

  it("keeps opposite flags on identically named models isolated by provider", async () => {
    await save("openai-compatible-chat-first", { vision: true, reasoning: true });
    await save("openai-compatible-chat-second", { vision: false, reasoning: false });
    expect(getCapabilitiesForModel("openai-compatible-chat-first", "realname-free"))
      .toMatchObject({ vision: true, reasoning: true });
    expect(getCapabilitiesForModel("openai-compatible-chat-second", "realname-free"))
      .toMatchObject({ vision: false, reasoning: false });
    const dashboard = await (await GET(new Request("http://localhost/api/models"))).json();
    expect(dashboard.models.map((model) => model.caps.vision)).toEqual([true, false]);
  });

  it("updates flags without creating a duplicate model record", async () => {
    await save("openai-compatible-chat-test", { vision: true, reasoning: true });
    expect(await save("openai-compatible-chat-test", { vision: false, reasoning: false }))
      .toEqual({ success: true, added: false });
    expect(db.rows).toHaveLength(1);
    expect(getCapabilitiesForModel("openai-compatible-chat-test", "realname-free"))
      .toMatchObject({ vision: false, reasoning: false });
  });

  it("rejects nonboolean flags, unsafe token limits and arbitrary capability fields", async () => {
    await save("openai-compatible-chat-test", {
      vision: "true", reasoning: 1, contextWindow: -10, maxOutput: 2.5,
      baseUrl: "http://untrusted.invalid", apiKey: "not-metadata",
    });
    expect(db.rows[0]).not.toHaveProperty("caps");
    expect(getCapabilitiesForModel("openai-compatible-chat-test", "realname-free"))
      .toMatchObject({ vision: false, reasoning: false });
  });
});
