import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createModels,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import veniceExtension, {
  applyVenicePayloadDefaults,
  createVeniceProvider,
  shouldDisableVeniceThinking,
  VENICE_PROVIDER_ID,
} from "../src/index.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: unknown[]): Response {
  const payload = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeChatSse(modelId: string, text: string): Response {
  return sseResponse([
    {
      id: "chatcmpl-test-1",
      object: "chat.completion.chunk",
      created: 1_795_000_000,
      model: modelId,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-test-1",
      object: "chat.completion.chunk",
      created: 1_795_000_000,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    {
      id: "chatcmpl-test-1",
      object: "chat.completion.chunk",
      created: 1_795_000_000,
      model: modelId,
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    },
  ]);
}

describe("veniceExtension entry point", () => {
  it("registers a complete native Provider with id 'venice'", () => {
    let registered: Provider | undefined;
    const mockPi = {
      registerProvider(providerOrName: Provider | string) {
        if (typeof providerOrName !== "string") {
          registered = providerOrName;
        }
      },
    } as unknown as ExtensionAPI;

    veniceExtension(mockPi);

    expect(registered).toBeDefined();
    expect(registered?.id).toBe(VENICE_PROVIDER_ID);
    expect(registered?.name).toBe("Venice AI");
    expect(registered?.baseUrl).toBe("https://api.venice.ai/api/v1");
    expect(registered?.auth.apiKey?.login).toBeTypeOf("function");
    expect(registered?.refreshModels).toBeTypeOf("function");
    expect(registered?.getModels().length).toBeGreaterThan(0);
  });

  it("loads cleanly through Pi's package manifest loader with no errors or warnings", async () => {
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const tempAgentDir = mkdtempSync(resolve(tmpdir(), "pi-venice-test-"));
    try {
      const loaded = await discoverAndLoadExtensions([packageRoot], packageRoot, tempAgentDir);
      expect(loaded.errors).toEqual([]);
      expect(loaded.warnings ?? []).toEqual([]);
      expect(loaded.extensions).toHaveLength(1);
      expect(loaded.runtime.pendingNativeProviderRegistrations).toHaveLength(1);
      expect(loaded.runtime.pendingNativeProviderRegistrations[0]?.provider.id).toBe(
        VENICE_PROVIDER_ID,
      );
    } finally {
      rmSync(tempAgentDir, { recursive: true, force: true });
    }
  });
});

describe("applyVenicePayloadDefaults & shouldDisableVeniceThinking", () => {
  it("disables Venice system prompt by default while preserving caller overrides", () => {
    expect(applyVenicePayloadDefaults({ model: "qwen-4-max" }, { disableThinking: false })).toEqual(
      {
        model: "qwen-4-max",
        venice_parameters: { include_venice_system_prompt: false },
      },
    );

    expect(
      applyVenicePayloadDefaults(
        {
          model: "qwen-4-max",
          venice_parameters: {
            include_venice_system_prompt: true,
            enable_web_search: "auto",
          },
        },
        { disableThinking: false },
      ),
    ).toEqual({
      model: "qwen-4-max",
      venice_parameters: {
        include_venice_system_prompt: true,
        enable_web_search: "auto",
      },
    });
  });

  it("sets venice_parameters.disable_thinking and removes reasoning_effort when disabling thinking", () => {
    expect(
      applyVenicePayloadDefaults(
        {
          model: "qwen-4-max",
          reasoning_effort: "low",
          venice_parameters: { enable_web_search: "off" },
        },
        { disableThinking: true },
      ),
    ).toEqual({
      model: "qwen-4-max",
      venice_parameters: {
        include_venice_system_prompt: false,
        enable_web_search: "off",
        disable_thinking: true,
      },
    });

    expect(shouldDisableVeniceThinking({ reasoning: false }, undefined)).toBe(false);
    expect(shouldDisableVeniceThinking({ reasoning: true }, undefined)).toBe(true);
    expect(shouldDisableVeniceThinking({ reasoning: true }, "off")).toBe(true);
    expect(shouldDisableVeniceThinking({ reasoning: true }, "high")).toBe(false);
    expect(
      shouldDisableVeniceThinking({ reasoning: true, thinkingLevelMap: { off: null } }, undefined),
    ).toBe(false);
  });
});

describe("provider refreshModels & Models integration", () => {
  it("fetches live models, persists snapshot, restores offline, and retains cache on errors", async () => {
    const modelsStore = new InMemoryModelsStore();
    const credentials = new InMemoryCredentialStore();
    let clock = 1_000_000;
    let fetchCalls = 0;
    let shouldFail = false;

    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      expect(String(input)).toBe("https://api.venice.ai/api/v1/models?type=text");
      if (shouldFail) {
        return new Response("upstream error", { status: 502 });
      }
      return jsonResponse({
        data: [
          {
            id: "fresh-live-model",
            type: "text",
            model_spec: {
              name: "Fresh Live Model",
              offline: false,
              availableContextTokens: 256_000,
              maxCompletionTokens: 32_768,
              pricing: { input: { usd: 0.2 }, output: { usd: 0.8 } },
              capabilities: {
                supportsFunctionCalling: true,
                supportsReasoning: true,
                supportsReasoningEffort: true,
                reasoningEffortOptions: ["none", "low", "high"],
                supportsVision: true,
              },
            },
          },
          {
            id: "e2ee-hidden-model",
            type: "text",
            model_spec: {
              name: "Hidden E2EE",
              offline: false,
              capabilities: { supportsFunctionCalling: true, supportsE2EE: true },
            },
          },
        ],
      });
    };

    const provider = createVeniceProvider({
      fetch: mockFetch,
      now: () => clock,
      cacheTtlMs: 60_000,
    });

    const models = createModels({
      credentials,
      modelsStore,
      authContext: {
        async env(name) {
          return name === "VENICE_API_KEY" ? "vapi_test" : undefined;
        },
        async fileExists() {
          return false;
        },
      },
    });
    models.setProvider(provider);

    // First refresh fetches live catalog and replaces fallback list
    const first = await models.refresh({ providers: ["venice"] });
    expect(first.errors.size).toBe(0);
    expect(fetchCalls).toBe(1);
    expect(models.getModels("venice").map((m) => m.id)).toEqual(["fresh-live-model"]);

    // Second refresh within TTL uses persisted snapshot without hitting network
    clock += 10_000;
    const cached = await models.refresh({ providers: ["venice"] });
    expect(cached.errors.size).toBe(0);
    expect(fetchCalls).toBe(1);

    // Force refresh hits network again; on error, previous live models stay intact
    shouldFail = true;
    const failed = await models.refresh({ providers: ["venice"], force: true });
    expect(fetchCalls).toBe(2);
    expect(failed.errors.has("venice")).toBe(true);
    expect(models.getModels("venice").map((m) => m.id)).toEqual(["fresh-live-model"]);

    // New provider instance restores persisted catalog offline with allowNetwork: false
    const offlineProvider = createVeniceProvider({ fetch: vi.fn<typeof fetch>() });
    const offlineModels = createModels({
      credentials,
      modelsStore,
      authContext: {
        async env(name) {
          return name === "VENICE_API_KEY" ? "vapi_test" : undefined;
        },
        async fileExists() {
          return false;
        },
      },
    });
    offlineModels.setProvider(offlineProvider);
    await offlineModels.refresh({ providers: ["venice"], allowNetwork: false });
    expect(offlineModels.getModels("venice").map((m) => m.id)).toEqual(["fresh-live-model"]);
  });

  it("validates API key via /api_keys/rate_limits during Models.login()", async () => {
    const credentials = new InMemoryCredentialStore();
    const provider = createVeniceProvider({
      fetch: async (input) => {
        expect(String(input)).toBe("https://api.venice.ai/api/v1/api_keys/rate_limits");
        return jsonResponse({ data: { accessPermitted: true } });
      },
    });

    const models = createModels({ credentials });
    models.setProvider(provider);

    const saved = await models.login("venice", "api_key", {
      notify() {},
      async prompt() {
        return "vapi_logged_in_key";
      },
    });

    expect(saved).toEqual({ type: "api_key", key: "vapi_logged_in_key" });
    expect(await credentials.read("venice")).toEqual({
      type: "api_key",
      key: "vapi_logged_in_key",
    });
  });
});

describe("wire-level Chat Completions behavior through openAICompletionsApi", () => {
  async function runRequest(
    modelId: string,
    options: {
      reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
      sessionId?: string;
      onPayload?: (payload: unknown) => unknown;
      messages?: Parameters<ReturnType<typeof createModels>["completeSimple"]>[1]["messages"];
    } = {},
  ) {
    let capturedUrl = "";
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedHeaders = new Headers(init?.headers);
      if (typeof init?.body === "string") {
        capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      }
      return makeChatSse(modelId, "VENICE_OK");
    };

    const provider = createVeniceProvider();
    const models = createModels({
      authContext: {
        async env(name) {
          return name === "VENICE_API_KEY" ? "vapi_stream_key" : undefined;
        },
        async fileExists() {
          return false;
        },
      },
    });
    models.setProvider(provider);

    const model = models.getModel("venice", modelId) as Model<"openai-completions">;
    expect(model).toBeDefined();

    const result = await models.completeSimple(
      model,
      {
        systemPrompt: "You are a helpful coding assistant.",
        messages: options.messages ?? [
          { role: "user", content: "Say VENICE_OK", timestamp: Date.now() },
        ],
      },
      {
        fetch: mockFetch,
        reasoning: options.reasoning,
        sessionId: options.sessionId,
        onPayload: options.onPayload,
      },
    );

    return { result, capturedUrl, capturedHeaders, capturedBody };
  }

  it("preserves Pi User-Agent, turns Venice system prompt off, and sends prompt_cache_key", async () => {
    const { result, capturedUrl, capturedHeaders, capturedBody } = await runRequest("qwen-4-max", {
      reasoning: "high",
      sessionId: "sess-venice-123",
    });

    expect(result.stopReason).toBe("stop");
    expect(capturedUrl).toBe("https://api.venice.ai/api/v1/chat/completions");
    expect(capturedHeaders.get("authorization")).toBe("Bearer vapi_stream_key");
    expect(capturedHeaders.get("user-agent")).toMatch(/^pi\//);

    expect(capturedBody.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
    expect(capturedBody.reasoning_effort).toBe("high");
    // Must never send DashScope's top-level enable_thinking (Venice 400s on it)
    expect(capturedBody.enable_thinking).toBeUndefined();
    expect(capturedBody.store).toBeUndefined();
    expect(capturedBody.prompt_cache_key).toBe("sess-venice-123");
    expect(capturedBody.stream_options).toEqual({ include_usage: true });
    expect(capturedBody.max_completion_tokens).toBeTypeOf("number");
    const messages = capturedBody.messages as Array<{ role: string }>;
    expect(messages[0]?.role).toBe("system");
  });

  it("emits venice_parameters.disable_thinking when thinking is off on a toggleable reasoning model", async () => {
    const { capturedBody } = await runRequest("qwen-4-max", {
      reasoning: undefined,
    });

    expect(capturedBody.venice_parameters).toEqual({
      include_venice_system_prompt: false,
      disable_thinking: true,
    });
    expect(capturedBody.reasoning_effort).toBeUndefined();
  });

  it("omits reasoning_effort for fixed-budget reasoning models (z-ai-glm-5-3)", async () => {
    const { capturedBody } = await runRequest("z-ai-glm-5-3", {
      reasoning: "high",
    });

    expect(capturedBody.reasoning_effort).toBeUndefined();
    expect(capturedBody.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
  });

  it("does not emit disable_thinking for models that require thinking (glm-5-3-flash-uncensored)", async () => {
    const { capturedBody } = await runRequest("glm-5-3-flash-uncensored", {
      reasoning: undefined,
    });

    expect(capturedBody.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
  });

  it("replays reasoning_content on prior assistant turns for DeepSeek V4 models", async () => {
    const { capturedBody } = await runRequest("deepseek-v4-1-flash-1017-uncensored", {
      reasoning: "high",
      messages: [
        { role: "user", content: "First question", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "First answer" }],
          api: "openai-completions",
          provider: "venice",
          model: "deepseek-v4-1-flash-1017-uncensored",
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 2,
        },
        { role: "user", content: "Follow-up", timestamp: 3 },
      ],
    });

    const messages = capturedBody.messages as Array<Record<string, unknown>>;
    const assistantMessage = messages.find((m) => m.role === "assistant");
    expect(assistantMessage?.reasoning_content).toBe("");
    expect(capturedBody.reasoning_effort).toBe("high");
  });

  it("lets caller onPayload inspect and override venice_parameters", async () => {
    let seenByCaller: Record<string, unknown> | undefined;
    const { capturedBody } = await runRequest("venice-uncensored-1-2", {
      onPayload(payload) {
        seenByCaller = payload as Record<string, unknown>;
        return {
          ...(payload as Record<string, unknown>),
          venice_parameters: {
            ...((payload as Record<string, unknown>).venice_parameters as Record<string, unknown>),
            include_venice_system_prompt: true,
            enable_web_search: "auto",
          },
        };
      },
    });

    expect(seenByCaller?.venice_parameters).toEqual({
      include_venice_system_prompt: false,
    });
    expect(capturedBody.venice_parameters).toEqual({
      include_venice_system_prompt: true,
      enable_web_search: "auto",
    });
  });
});
