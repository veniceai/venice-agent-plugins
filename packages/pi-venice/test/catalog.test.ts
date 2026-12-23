import { describe, expect, it } from "vitest";
import {
  buildVeniceCompat,
  buildVeniceThinkingLevelMap,
  createFallbackModels,
  fetchVeniceCatalog,
  isEligibleVeniceTextModel,
  mapVeniceModel,
  parseVeniceCatalog,
  selectDefaultModelId,
  type VeniceRawModel,
} from "../src/catalog.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("isEligibleVeniceTextModel & parseVeniceCatalog", () => {
  it("filters to available, non-deprecated, non-E2EE text models with function calling", () => {
    const payload = {
      data: [
        {
          id: "deepseek-v4-1-flash-1017-uncensored",
          type: "text",
          model_spec: {
            name: "DeepSeek V4.1 Flash 1017 Uncensored",
            offline: false,
            availableContextTokens: 1_000_000,
            maxCompletionTokens: 131_072,
            pricing: { input: { usd: 0.165 }, output: { usd: 0.66 } },
            capabilities: {
              supportsFunctionCalling: true,
              supportsReasoning: true,
              supportsReasoningEffort: true,
              reasoningEffortOptions: ["none", "low", "high", "max"],
              supportsVision: true,
              supportsE2EE: false,
            },
          },
        },
        // Duplicate ID should be skipped
        {
          id: "deepseek-v4-1-flash-1017-uncensored",
          type: "text",
          model_spec: {
            name: "Duplicate",
            offline: false,
            capabilities: { supportsFunctionCalling: true },
          },
        },
        // Offline model
        {
          id: "offline-model",
          type: "text",
          model_spec: {
            offline: true,
            capabilities: { supportsFunctionCalling: true },
          },
        },
        // Deprecated model
        {
          id: "deepseek-v4-pro",
          type: "text",
          model_spec: {
            offline: false,
            deprecation: {
              autoRemap: true,
              date: "2026-12-28T00:00:00.000Z",
              replacementModelId: "deepseek-v4-pro-0813",
            },
            capabilities: { supportsFunctionCalling: true },
          },
        },
        // E2EE model via capability flag
        {
          id: "private-tee-model",
          type: "text",
          model_spec: {
            offline: false,
            capabilities: { supportsFunctionCalling: true, supportsE2EE: true },
          },
        },
        // E2EE model via e2ee- prefix even if supportsE2EE omitted
        {
          id: "e2ee-glm-5-3-p",
          type: "text",
          model_spec: {
            offline: false,
            capabilities: { supportsFunctionCalling: true },
          },
        },
        // Non-tool-capable text model
        {
          id: "chat-only-model",
          type: "text",
          model_spec: {
            offline: false,
            capabilities: { supportsFunctionCalling: false },
          },
        },
        // Non-text model
        {
          id: "krea-2-turbo",
          type: "image",
          model_spec: {
            offline: false,
            capabilities: { supportsFunctionCalling: true },
          },
        },
      ],
    };

    const models = parseVeniceCatalog(payload);
    expect(models.map((m) => m.id)).toEqual(["deepseek-v4-1-flash-1017-uncensored"]);
    expect(models[0]?.name).toBe("DeepSeek V4.1 Flash 1017 Uncensored");
  });

  it("rejects malformed payloads", () => {
    expect(() => parseVeniceCatalog(null)).toThrow(/Invalid Venice \/models/);
    expect(() => parseVeniceCatalog({ data: "not-an-array" })).toThrow(/Invalid Venice \/models/);
    expect(isEligibleVeniceTextModel({ id: "", type: "text", model_spec: {} })).toBe(false);
  });
});

describe("mapVeniceModel, compat, and thinkingLevelMap", () => {
  it("maps pricing including cache_input, cache_write, and extended long-context tiers", () => {
    const raw: VeniceRawModel = {
      id: "qwen-3-7-plus",
      type: "text",
      model_spec: {
        name: "Qwen 3.7 Plus",
        offline: false,
        availableContextTokens: 1_000_000,
        maxCompletionTokens: 65_536,
        pricing: {
          input: { usd: 0.5, diem: 0.5 },
          output: { usd: 2, diem: 2 },
          cache_input: { usd: 0.05, diem: 0.05 },
          cache_write: { usd: 0.625, diem: 0.625 },
          extended: {
            context_token_threshold: 256_000,
            input: { usd: 1.5, diem: 1.5 },
            output: { usd: 6, diem: 6 },
            cache_input: { usd: 0.15, diem: 0.15 },
            cache_write: { usd: 1.875, diem: 1.875 },
          },
        },
        capabilities: {
          supportsFunctionCalling: true,
          supportsReasoning: true,
          supportsReasoningEffort: false,
          supportsVision: false,
        },
      },
    };

    const model = mapVeniceModel(raw);
    expect(model.cost).toEqual({
      input: 0.5,
      output: 2,
      cacheRead: 0.05,
      cacheWrite: 0.625,
      tiers: [
        {
          inputTokensAbove: 256_000,
          input: 1.5,
          output: 6,
          cacheRead: 0.15,
          cacheWrite: 1.875,
        },
      ],
    });
    expect(model.input).toEqual(["text"]);
    expect(model.reasoning).toBe(true);
    // Fixed-budget reasoning model must not advertise reasoning_effort
    expect(model.compat?.supportsReasoningEffort).toBe(false);
    // Venice Qwen models must use OpenAI thinking format, never DashScope enable_thinking
    expect(model.compat?.thinkingFormat).toBe("openai");
  });

  it("applies oh-my-pi Venice rules for DeepSeek V4, Qwen, Gemini, and Kimi K2.7 Code", () => {
    const deepseekCompat = buildVeniceCompat("deepseek-v4-1-flash-1017-uncensored", {
      supportsReasoning: true,
      supportsReasoningEffort: true,
    });
    expect(deepseekCompat).toMatchObject({
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      supportsUsageInStreaming: true,
      maxTokensField: "max_completion_tokens",
      thinkingFormat: "openai",
      promptCacheKeyMode: "enabled",
      supportsLongCacheRetention: false,
      requiresReasoningContentOnAssistantMessages: true,
    });

    const qwenCompat = buildVeniceCompat("qwen-4-max", {
      supportsReasoning: true,
      supportsReasoningEffort: true,
    });
    expect(qwenCompat.thinkingFormat).toBe("openai");
    expect(qwenCompat.requiresReasoningContentOnAssistantMessages).toBe(false);

    const kimiCode = mapVeniceModel({
      id: "kimi-k2.7-code",
      type: "text",
      model_spec: {
        name: "Kimi K2.7 Code",
        availableContextTokens: 256_000,
        maxCompletionTokens: 256_000,
        capabilities: { supportsFunctionCalling: true, supportsReasoning: true },
      },
    });
    expect(kimiCode.maxTokens).toBe(32_768);
  });

  it("builds accurate thinkingLevelMap from Venice reasoningEffortOptions", () => {
    // Effort-configurable with "none" and "max"
    expect(
      buildVeniceThinkingLevelMap("deepseek-v4-1-flash-1017-uncensored", {
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["none", "low", "high", "max"],
      }),
    ).toEqual({
      minimal: null,
      medium: null,
      max: "max",
    });

    // Effort-configurable WITHOUT "none" (cannot disable thinking)
    expect(
      buildVeniceThinkingLevelMap("glm-5-3-flash-uncensored", {
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["low", "high", "max"],
      }),
    ).toEqual({
      off: null,
      minimal: null,
      medium: null,
      max: "max",
    });

    // Qwen 4 Max with xhigh
    expect(
      buildVeniceThinkingLevelMap("qwen-4-max", {
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["none", "low", "medium", "high", "xhigh"],
      }),
    ).toEqual({
      minimal: null,
      xhigh: "xhigh",
    });

    // Mandatory-thinking model from venice.kdl even when supportsReasoningEffort is false
    expect(
      buildVeniceThinkingLevelMap("kimi-k2-thinking", {
        supportsReasoning: true,
        supportsReasoningEffort: false,
      }),
    ).toEqual({ off: null });

    // Non-reasoning model
    expect(
      buildVeniceThinkingLevelMap("venice-uncensored-1-2", {
        supportsReasoning: false,
      }),
    ).toBeUndefined();
  });
});

describe("fetchVeniceCatalog", () => {
  it("fetches GET /models?type=text with Pi User-Agent and bearer token over HTTPS", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};

    const models = await fetchVeniceCatalog({
      apiKey: "vapi_catalog_key",
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          data: [
            {
              id: "glm-5-3-flash-uncensored",
              type: "text",
              model_spec: {
                name: "GLM 5.3 Flash Uncensored",
                offline: false,
                availableContextTokens: 1_048_576,
                maxCompletionTokens: 131_072,
                pricing: { input: { usd: 0.0825 }, output: { usd: 0.275 } },
                capabilities: {
                  supportsFunctionCalling: true,
                  supportsReasoning: true,
                  supportsReasoningEffort: true,
                  reasoningEffortOptions: ["low", "high", "max"],
                  supportsVision: true,
                },
              },
            },
          ],
        });
      },
    });

    expect(capturedUrl).toBe("https://api.venice.ai/api/v1/models?type=text");
    expect(capturedHeaders.Authorization).toBe("Bearer vapi_catalog_key");
    expect(capturedHeaders["User-Agent"]).toMatch(/^pi\//);
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("glm-5-3-flash-uncensored");
  });

  it("omits Authorization header on insecure non-loopback HTTP", async () => {
    let capturedHeaders: Record<string, string> = {};

    await fetchVeniceCatalog({
      baseUrl: "http://example.com/api/v1",
      apiKey: "vapi_do_not_send",
      fetch: async (_input, init) => {
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          data: [
            {
              id: "venice-uncensored-1-2",
              type: "text",
              model_spec: {
                name: "Venice Uncensored 1.2",
                offline: false,
                capabilities: { supportsFunctionCalling: true },
              },
            },
          ],
        });
      },
    });

    expect(capturedHeaders.Authorization).toBeUndefined();
  });

  it("throws when HTTP fails or zero eligible models are returned", async () => {
    await expect(
      fetchVeniceCatalog({
        fetch: async () => new Response("Service Unavailable", { status: 503 }),
      }),
    ).rejects.toThrow(/HTTP 503/);

    await expect(
      fetchVeniceCatalog({
        fetch: async () => jsonResponse({ data: [] }),
      }),
    ).rejects.toThrow(/no eligible tool-capable text models/i);
  });
});

describe("fallback models & default selection", () => {
  it("provides curated fallback models prioritizing ENG-2646 models", () => {
    const fallbacks = createFallbackModels();
    expect(fallbacks.length).toBeGreaterThanOrEqual(5);
    expect(selectDefaultModelId(fallbacks)).toBe("deepseek-v4-1-flash-1017-uncensored");
    expect(selectDefaultModelId([])).toBeUndefined();
  });
});
