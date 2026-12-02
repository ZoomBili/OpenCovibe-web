/**
 * Tests for the Codex model catalog cache + live-refresh fallback (B2).
 *
 * The live `model/list` path (loadCodexModelsLive) is authoritative for a running session, but
 * an empty result (old CLI without model/list, or a not-yet-ready session) must NOT blank the
 * pickers — it has to keep whatever the pre-session catalog (loadCodexModels) already populated.
 * This is the load-bearing fallback in cli-info.svelte.ts; we exercise it through the public
 * getters since normalizeCodexModels itself is module-private.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CodexModel } from "$lib/api";

// Mock the Tauri API surface used by cli-info. Only the two model entry points matter here.
vi.mock("$lib/api", () => ({
  getCodexModels: vi.fn(),
  listCodexModels: vi.fn(),
  listProviderModels: vi.fn(),
  // The remaining cli-info dependencies are unused by these tests but must exist as importable
  // names so the module loads.
  getCliInfo: vi.fn(),
  checkAgentCli: vi.fn(),
  getCliDistTags: vi.fn(),
  getCliConfig: vi.fn(),
}));

// debug utils touch localStorage which doesn't exist in node.
vi.mock("$lib/utils/debug", () => ({
  dbg: vi.fn(),
  dbgWarn: vi.fn(),
}));

import * as api from "$lib/api";
import {
  loadCodexModels,
  loadCodexModelsLive,
  loadCliInfo,
  getCodexModels,
  getCodexDefaultModel,
  getModelsForAgent,
  getProviderModels,
  setCodexProviderModel,
  setProviderModelSource,
  normalizeProviderRefreshSecs,
} from "./cli-info.svelte";

/** Build a CodexModel with sane defaults; override only what the case cares about. */
function model(overrides: Partial<CodexModel>): CodexModel {
  return {
    id: "id-x",
    model: "",
    displayName: "",
    description: "",
    hidden: false,
    supportedReasoningEfforts: [],
    defaultReasoningEffort: "medium",
    supportsPersonality: false,
    isDefault: false,
    ...overrides,
  };
}

describe("Codex model catalog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCodexProviderModel(null);
    setProviderModelSource(null);
  });

  it("normalizes the pre-session catalog: filters hidden, prefers model over id, captures default", async () => {
    // cli-info caches across tests (module state); force=true bypasses the dedupe/loaded gate.
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [
        { value: "gpt-5", displayName: "GPT-5", description: "", supportsEffort: false },
        {
          value: "gpt-5-codex",
          displayName: "GPT-5 Codex",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "high"],
        },
      ],
      defaultModel: "gpt-5",
    });

    await loadCodexModels(true);
    const models = getCodexModels();
    expect(models.map((m) => m.value)).toEqual(["gpt-5", "gpt-5-codex"]);
    expect(getCodexDefaultModel()).toBe("gpt-5");
  });

  it("live model/list upgrades the cached catalog", async () => {
    // Seed a pre-session cache first.
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [{ value: "old", displayName: "Old", description: "", supportsEffort: false }],
      defaultModel: "old",
    });
    await loadCodexModels(true);

    // A live session returns the authoritative catalog → it replaces the cache.
    vi.mocked(api.listCodexModels).mockResolvedValue({
      data: [
        model({ id: "raw-id", model: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }),
        model({ id: "hidden-one", model: "secret", hidden: true }),
        model({
          id: "fallback-id",
          model: "",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "high", description: "" },
          ],
        }),
      ],
    });

    await loadCodexModelsLive("run-1");
    const models = getCodexModels();
    // hidden filtered out; `model` preferred over `id`; empty model falls back to id.
    expect(models.map((m) => m.value)).toEqual(["gpt-5.5", "fallback-id"]);
    expect(getCodexDefaultModel()).toBe("gpt-5.5");
    // supportedReasoningEfforts flattened into supportedEffortLevels.
    const withEffort = models.find((m) => m.value === "fallback-id");
    expect(withEffort?.supportsEffort).toBe(true);
    expect(withEffort?.supportedEffortLevels).toEqual(["low", "high"]);
  });

  it("keeps the existing cache when live model/list returns empty (old CLI / session not ready)", async () => {
    // Seed a known-good cache.
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [{ value: "gpt-5", displayName: "GPT-5", description: "", supportsEffort: false }],
      defaultModel: "gpt-5",
    });
    await loadCodexModels(true);

    // Live returns nothing → fallback MUST keep the cache, not blank the pickers.
    vi.mocked(api.listCodexModels).mockResolvedValue({ data: [] });
    await loadCodexModelsLive("run-2");

    expect(getCodexModels().map((m) => m.value)).toEqual(["gpt-5"]);
    expect(getCodexDefaultModel()).toBe("gpt-5");
  });

  it("merges a configured third-party provider model into the catalog", async () => {
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [{ value: "gpt-5", displayName: "GPT-5", description: "", supportsEffort: false }],
      defaultModel: "gpt-5",
    });
    await loadCodexModels(true);

    // Codex's own model/list never returns gateway models; the pinned one must still appear
    // (it is what spawn passes via --model) and be treated as the current default.
    setCodexProviderModel("xingchiapi/gpt-6.1-sol", "Custom");
    const models = getCodexModels();
    expect(models.map((m) => m.value)).toEqual(["xingchiapi/gpt-6.1-sol", "gpt-5"]);
    expect(models[0].description).toBe("Custom");
    expect(getCodexDefaultModel()).toBe("xingchiapi/gpt-6.1-sol");
  });

  it("does not duplicate a provider model already present, and clearing restores the default", async () => {
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [{ value: "gpt-5", displayName: "GPT-5", description: "", supportsEffort: false }],
      defaultModel: "gpt-5",
    });
    await loadCodexModels(true);

    setCodexProviderModel("gpt-5", "Custom");
    expect(getCodexModels().map((m) => m.value)).toEqual(["gpt-5"]);
    // Provider still pins the (same) model.
    expect(getCodexDefaultModel()).toBe("gpt-5");

    setCodexProviderModel(null);
    expect(getCodexModels().map((m) => m.value)).toEqual(["gpt-5"]);
    // Falling back to CLI-provider (CLI Auth) clears the pin.
    setCodexProviderModel("  ", "Custom");
    expect(getCodexModels().map((m) => m.value)).toEqual(["gpt-5"]);
  });

  it("uses the fetched provider catalog for Codex (built-in hidden) and keeps the pin as fallback", async () => {
    vi.mocked(api.getCodexModels).mockResolvedValue({
      models: [{ value: "gpt-5", displayName: "GPT-5", description: "", supportsEffort: false }],
      defaultModel: "gpt-5",
    });
    await loadCodexModels(true);
    setCodexProviderModel("saved/model", "Custom");

    vi.mocked(api.listProviderModels).mockResolvedValue({
      models: [{ id: "xingchiapi/gpt-6.1-sol" }, { id: "opencode-go/glm-5.3" }],
      fetched_at: "2026-11-30T00:00:00Z",
    });
    setProviderModelSource({
      agent: "codex",
      baseUrl: "http://127.0.0.1:3425/v1",
      authStyle: "bearer",
    });
    await vi.waitFor(() => expect(getProviderModels().length).toBe(2));

    const models = getCodexModels();
    expect(models.map((m) => m.value)).toEqual([
      "saved/model", // pinned model not in the catalog is kept first
      "xingchiapi/gpt-6.1-sol",
      "opencode-go/glm-5.3",
    ]);
    expect(models.every((m) => m.source === "provider")).toBe(true);
    expect(models.some((m) => m.value === "gpt-5")).toBe(false);
    // Pickers must show the raw provider id (what --model receives), not a friendly rename.
    expect(models.find((m) => m.value === "xingchiapi/gpt-6.1-sol")?.displayName).toBe(
      "xingchiapi/gpt-6.1-sol",
    );
  });

  it("groups Claude models into provider + built-in aliases and falls back to configured models", async () => {
    vi.mocked(api.getCliInfo).mockResolvedValue({
      models: [
        { value: "opus", displayName: "Opus", description: "" },
        { value: "sonnet", displayName: "Sonnet", description: "" },
      ],
      commands: [],
      available_output_styles: [],
      account: null,
      fetched_at: "2026-11-30T00:00:00Z",
    } as never);
    await loadCliInfo(true);

    vi.mocked(api.listProviderModels).mockResolvedValue({
      models: [{ id: "deepseek-v4-pro[1m]" }, { id: "opus" }],
      fetched_at: "2026-11-30T00:00:00Z",
    });
    setProviderModelSource({
      agent: "claude",
      baseUrl: "http://127.0.0.1:3425",
      authStyle: "bearer",
      fallbackModels: [{ value: "saved-provider", displayName: "saved", description: "" }],
    });
    await vi.waitFor(() => expect(getProviderModels().length).toBe(2));

    const models = getModelsForAgent("claude");
    expect(models.map((m) => m.value)).toEqual([
      "deepseek-v4-pro[1m]",
      "opus", // provider wins the dedupe
      "sonnet",
    ]);
    expect(models.map((m) => m.source)).toEqual(["provider", "provider", "builtin"]);
    expect(models[0].displayName).toBe("deepseek-v4-pro[1m]"); // raw id, no rename

    // Fetch failure → the configured/fallback models remain in the provider group.
    vi.mocked(api.listProviderModels).mockRejectedValue(new Error("offline"));
    setProviderModelSource({
      agent: "claude",
      baseUrl: "http://127.0.0.1:3425/v1/",
      authStyle: "bearer",
      fallbackModels: [{ value: "saved-provider", displayName: "saved", description: "" }],
    });
    await vi.waitFor(() => expect(getProviderModels()[0]?.value).toBe("saved-provider"));
    expect(getModelsForAgent("claude").map((m) => m.value)).toContain("saved-provider");
  });

  it("maps provider reasoning_levels onto the model's effort support", async () => {
    // The provider catalog advertises reasoning levels (e.g. magpie returns
    // reasoning_levels: ["low","high","max"]). Those must reach the model picker, otherwise
    // SessionStatusBar renders 思考深度 disabled (or hides it for provider-only Codex lists).
    vi.mocked(api.listProviderModels).mockResolvedValue({
      models: [
        { id: "opencode-go/deepseek-v4.1-flash", reasoning_levels: ["low", "high", "max"] },
        { id: "plain-model" },
      ],
      fetched_at: "2026-11-30T00:00:00Z",
    });
    setProviderModelSource({
      agent: "claude",
      baseUrl: "http://127.0.0.1:9999/reasoning",
      authStyle: "bearer",
    });
    await vi.waitFor(() => expect(getProviderModels().length).toBe(2));

    const reasoning = getProviderModels().find(
      (m) => m.value === "opencode-go/deepseek-v4.1-flash",
    );
    expect(reasoning?.supportsEffort).toBe(true);
    expect(reasoning?.supportedEffortLevels).toEqual(["low", "high", "max"]);

    const plain = getProviderModels().find((m) => m.value === "plain-model");
    expect(plain?.supportsEffort).toBeUndefined();
    expect(plain?.supportedEffortLevels).toBeUndefined();
  });

  it("keeps effort metadata on configured fallback models until the first fetch", async () => {
    vi.mocked(api.listProviderModels).mockRejectedValue(new Error("offline"));
    setProviderModelSource({
      agent: "codex",
      baseUrl: "http://127.0.0.1:9999/fallback",
      authStyle: "bearer",
      fallbackModels: [
        {
          value: "pinned-model",
          displayName: "pinned-model",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "high"],
        },
      ],
    });
    await vi.waitFor(() => expect(getProviderModels()[0]?.value).toBe("pinned-model"));
    expect(getProviderModels()[0]?.supportsEffort).toBe(true);
    expect(getProviderModels()[0]?.supportedEffortLevels).toEqual(["low", "high"]);
  });

  it("clamps the provider refresh interval", () => {
    expect(normalizeProviderRefreshSecs(undefined)).toBe(20);
    expect(normalizeProviderRefreshSecs(null)).toBe(20);
    expect(normalizeProviderRefreshSecs(1)).toBe(20);
    expect(normalizeProviderRefreshSecs(99999)).toBe(20);
    expect(normalizeProviderRefreshSecs(30)).toBe(30);
    expect(normalizeProviderRefreshSecs(5)).toBe(5);
  });
});
