import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CAPACITY_META, STT_TRANSPORT_META, STT_TRANSPORTS } from "@/shared/constants/models";
import { getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";

const require = createRequire(import.meta.url);
const { transformSync } = require("next/dist/build/swc");
const directory = new URL("../../src/app/(dashboard)/dashboard/providers/[id]/", import.meta.url);

// Run the real component and its callbacks without a browser or extra test deps.
// SWC compiles JSX; this small hook driver keeps state between explicit renders.
function componentDriver(filename, props) {
  const source = readFileSync(new URL(filename, directory), "utf8");
  const { code } = transformSync(source, {
    filename: filename.replace(/\.js$/, ".jsx"),
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  });
  const state = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (next) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      }];
    },
    useEffect() {},
  };
  const modules = {
    react: hooks,
    "@/shared/components": { Button: "Button", Modal: "Modal", Select: "Select", Toggle: "Toggle" },
    "@/shared/constants/models": { CAPACITY_META, STT_TRANSPORT_META, STT_TRANSPORTS },
    "@/shared/utils/providerCustomModels": { getProviderCustomModelRows },
  };
  const compiled = { exports: {} };
  new Function("require", "module", "exports", code)(
    (name) => modules[name] || require(name), compiled, compiled.exports,
  );
  return () => {
    cursor = 0;
    return compiled.exports.default(props);
  };
}

function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, predicate));
  if (!tree || typeof tree !== "object") return [];
  return [
    ...(predicate(tree) ? [tree] : []),
    ...nodes(tree.props?.children, predicate),
  ];
}

function find(tree, type, label) {
  const node = nodes(tree, (item) => item.type === type && (
    label === undefined || item.props.label === label || item.props.children === label
  ))[0];
  expect(node, `${type}: ${label || "first"}`).toBeDefined();
  return node;
}

function compatibleProps(isAnthropic = false) {
  return {
    providerStorageAlias: isAnthropic ? "anthropic-compatible-test" : "openai-compatible-chat-test",
    providerDisplayAlias: "custom",
    modelAliases: {}, customModels: [], connections: [{ id: "connection-1", isActive: true }],
    onCopy: vi.fn(), onDeleteAlias: vi.fn(), onDeleteCustomModel: vi.fn(),
    onRequestAddModel: vi.fn(), onAddCustomModel: vi.fn().mockResolvedValue(undefined),
    isAnthropic,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("compatible-provider Add Model", () => {
  it.each([false, true])("opens the shared modal instead of saving a bare id (Anthropic=%s)", (isAnthropic) => {
    const props = compatibleProps(isAnthropic);
    const tree = componentDriver("CompatibleModelsSection.js", props)();
    find(tree, "Button", "Add Model").props.onClick();
    expect(props.onRequestAddModel).toHaveBeenCalledOnce();
    expect(props.onAddCustomModel).not.toHaveBeenCalled();
    expect(nodes(tree, (node) => node.type === "input")).toHaveLength(0);
    expect(find(tree, "Button", "Import from /models").props.disabled).toBe(false);
  });

  it("keeps bulk import, skips existing scoped models and ignores inactive connections", async () => {
    const props = compatibleProps();
    props.connections.unshift({ id: "inactive", isActive: false });
    props.customModels = [{ providerAlias: props.providerStorageAlias, id: "existing", type: "llm" }];
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      models: [{ id: "existing" }, { id: "realname-free" }],
    })));
    vi.stubGlobal("fetch", fetch);
    const tree = componentDriver("CompatibleModelsSection.js", props)();
    await find(tree, "Button", "Import from /models").props.onClick();
    expect(fetch).toHaveBeenCalledWith("/api/providers/connection-1/models");
    expect(props.onAddCustomModel).toHaveBeenCalledExactlyOnceWith("realname-free");
    expect(props.onRequestAddModel).not.toHaveBeenCalled();
  });

  it("disables import without an active account but still permits manual configuration", () => {
    const props = { ...compatibleProps(), connections: [] };
    const tree = componentDriver("CompatibleModelsSection.js", props)();
    expect(find(tree, "Button", "Import from /models").props.disabled).toBe(true);
    find(tree, "Button", "Add Model").props.onClick();
    expect(props.onRequestAddModel).toHaveBeenCalledOnce();
  });

  it.each(["openai-compatible-chat-test", "anthropic-compatible-test"])(
    "saves manual flags and token limits for realname-free on %s",
    async (providerAlias) => {
      const onSave = vi.fn().mockResolvedValue(undefined);
      const render = componentDriver("AddCustomModelModal.js", {
        isOpen: true, providerAlias, providerDisplayAlias: "custom", allowStt: false,
        onSave, onClose: vi.fn(),
      });
      let tree = render();
      expect(nodes(tree, (node) => node.type === "Select")).toHaveLength(0);
      find(tree, "input").props.onChange({ target: { value: "realname-free" } });
      find(tree, "Toggle", "Vision").props.onChange(true);
      find(tree, "Toggle", "Reasoning").props.onChange(true);
      const limits = nodes(tree, (node) => node.type === "input" && node.props.type === "number");
      limits[0].props.onChange({ target: { value: "1000000" } });
      limits[1].props.onChange({ target: { value: "128000" } });
      tree = render();
      await find(tree, "Button", "Add Model").props.onClick();
      expect(onSave).toHaveBeenCalledExactlyOnceWith(
        "realname-free", "llm",
        { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000 },
        undefined, null,
      );
    },
  );

  it("preserves explicit false capability flags", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const render = componentDriver("AddCustomModelModal.js", {
      isOpen: true, providerAlias: "openai-compatible-chat-test", providerDisplayAlias: "custom",
      allowStt: false, onSave, onClose: vi.fn(),
    });
    find(render(), "input").props.onChange({ target: { value: "realname-free" } });
    await find(render(), "Button", "Add Model").props.onClick();
    expect(onSave).toHaveBeenCalledWith("realname-free", "llm", { vision: false, reasoning: false }, undefined, null);
  });

  it.each([
    ["custom/realname-free", "realname-free"],
    ["openai-compatible-chat-test/realname-free", "realname-free"],
    ["vendor/realname-free", "vendor/realname-free"],
  ])("strips only the provider's own prefixes: %s", async (input, expected) => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const render = componentDriver("AddCustomModelModal.js", {
      isOpen: true, providerAlias: "openai-compatible-chat-test", providerDisplayAlias: "custom",
      allowStt: false, onSave, onClose: vi.fn(),
    });
    find(render(), "input").props.onChange({ target: { value: input } });
    await find(render(), "Button", "Add Model").props.onClick();
    expect(onSave.mock.calls[0][0]).toBe(expected);
  });

  it("retains model-type and per-model endpoint controls for standard providers", () => {
    const tree = componentDriver("AddCustomModelModal.js", {
      isOpen: true, providerAlias: "oc", providerDisplayAlias: "oc", onSave: vi.fn(), onClose: vi.fn(),
    })();
    expect(find(tree, "Select", "Model type").props.options.map((option) => option.value)).toEqual(["llm", "stt"]);
    expect(find(tree, "Select", "Upstream endpoint").props.options).toHaveLength(3);
  });

  it("wires the shared modal save to provider-scoped capability persistence", async () => {
    const source = readFileSync(new URL("page.js", directory), "utf8");
    expect(source).toContain("onRequestAddModel={() => setShowAddCustomModel(true)}");
    expect(source).toContain("allowStt={!isCompatible}");
    expect(source).not.toMatch(/\{!isCompatible\s*&&\s*\(\s*<AddCustomModelModal/);
    expect(source).toContain("handleAddCustomModel(modelId, type, providerStorageAlias, caps, targetFormat, transport)");
    const start = source.indexOf("  const handleAddCustomModel = ");
    const end = source.indexOf("\n  const handleDeleteCustomModel", start);
    expect(start).toBeGreaterThan(-1);
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const fetchCustomModels = vi.fn().mockResolvedValue(undefined);
    const providerStorageAlias = "openai-compatible-chat-test";
    const save = new Function("fetch", "fetchCustomModels", "providerStorageAlias", "window", `
      ${source.slice(start, end)}
      return handleAddCustomModel;
    `)(fetch, fetchCustomModels, providerStorageAlias, { dispatchEvent: vi.fn() });
    await save("realname-free", "llm", undefined, { vision: true, reasoning: true });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      providerAlias: providerStorageAlias, id: "realname-free", type: "llm",
      caps: { vision: true, reasoning: true },
    });
    expect(fetchCustomModels).toHaveBeenCalledOnce();
  });
});
