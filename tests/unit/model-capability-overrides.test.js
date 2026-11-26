import { beforeEach, describe, expect, it } from "vitest";
import {
  installModelCapabilityOverrides,
  sanitizeModelTokenCaps,
} from "../../open-sse/providers/modelCapabilityOverrides.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";

beforeEach(async () => {
  await installModelCapabilityOverrides(async () => []);
});

describe("model capability overrides", () => {
  it("accepts only positive safe integer token limits", () => {
    expect(sanitizeModelTokenCaps({ contextWindow: "1000000", maxOutput: 128000, vision: true })).toEqual({
      contextWindow: 1000000,
      maxOutput: 128000,
    });
    expect(sanitizeModelTokenCaps({ contextWindow: 0, maxOutput: -1 })).toBeNull();
    expect(sanitizeModelTokenCaps({ contextWindow: 1.5, maxOutput: "bad" })).toBeNull();
  });

  it("merges user token limits after built-in metadata", async () => {
    await installModelCapabilityOverrides(async () => [{
      provider: "anthropic",
      model: "claude-opus-4-20250514",
      caps: { contextWindow: 500000, maxOutput: 96000 },
    }]);

    const caps = getCapabilitiesForModel("anthropic", "claude-opus-4-20250514");
    expect(caps.contextWindow).toBe(500000);
    expect(caps.maxOutput).toBe(96000);
    expect(caps.tools).toBe(true);
  });

  it.each(["openai-compatible-chat-test", "anthropic-compatible-test"])(
    "uses manual capabilities for renamed models on %s without leaking to siblings",
    async (provider) => {
      await installModelCapabilityOverrides(async () => [{
        provider,
        model: "realname-free",
        caps: { vision: true, reasoning: true },
      }]);

      expect(getCapabilitiesForModel(provider, "realname-free")).toMatchObject({ vision: true, reasoning: true });
      expect(getThinkingLevels(provider, "realname-free")).toContain("high");
      expect(getCapabilitiesForModel(`${provider}-sibling`, "realname-free")).toMatchObject({ vision: false, reasoning: false });
    },
  );

  it("honors explicit false flags even when model-name detection enables them", async () => {
    const provider = "openai-compatible-chat-test";
    expect(getCapabilitiesForModel(provider, "gpt-5").vision).toBe(true);
    await installModelCapabilityOverrides(async () => [{
      provider, model: "gpt-5", caps: { vision: false, reasoning: false },
    }]);
    expect(getCapabilitiesForModel(provider, "gpt-5")).toMatchObject({ vision: false, reasoning: false });
    expect(getThinkingLevels(provider, "gpt-5")).toBeNull();
  });

  it("merges token-limit records without losing custom-model flags", async () => {
    await installModelCapabilityOverrides(async () => [
      { provider: "oc", model: "realname-free", caps: { vision: true, reasoning: true, maxOutput: 32000 } },
      { provider: "opencode", model: "realname-free", caps: { contextWindow: 1000000, maxOutput: 64000 } },
    ]);
    expect(getCapabilitiesForModel("opencode", "realname-free(high)")).toMatchObject({
      vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000,
    });
  });

  it("matches provider aliases and thinking-suffix variants", async () => {
    await installModelCapabilityOverrides(async () => [{
      provider: "oc",
      model: "claude-fable-5",
      caps: { maxOutput: 100000 },
    }]);

    expect(getCapabilitiesForModel("opencode", "claude-fable-5(high)").maxOutput).toBe(100000);
  });
});
