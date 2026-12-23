import {
  type FetchFunction,
  formatUserAgent,
  type Model,
  type ModelCost,
  type ModelCostTier,
  type OpenAICompletionsCompat,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import {
  canSendCredentials,
  normalizeBaseUrl,
  VENICE_DEFAULT_BASE_URL,
  VENICE_PROVIDER_ID,
} from "./auth.ts";

export const VENICE_CATALOG_TIMEOUT_MS = 10_000;
export const VENICE_CATALOG_TTL_MS = 5 * 60 * 1000;

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS_CAP = 16_384;
const KIMI_K27_CODE_MAX_TOKENS_CEILING = 32_768;

const STANDARD_THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
const OPT_IN_THINKING_LEVELS = ["xhigh", "max"] as const;
const KNOWN_VENICE_EFFORTS = new Set<string>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Preferred default models ordered by developer usage on Venice (uncensored coding
 * defaults first, followed by flagship GLM models).
 */
export const PREFERRED_DEFAULT_MODEL_IDS: readonly string[] = [
  "deepseek-v4-1-flash-1017-uncensored",
  "deepseek-v4-1-flash-uncensored",
  "glm-5-3-flash-uncensored",
  "zai-org-glm-5-2",
  "z-ai-glm-5-3",
];

export type VenicePriceValue = number | { usd?: number; diem?: number };

export interface VeniceRawPricingRates {
  input?: VenicePriceValue;
  output?: VenicePriceValue;
  cache_input?: VenicePriceValue;
  cache_write?: VenicePriceValue;
}

export interface VeniceRawExtendedPricing extends VeniceRawPricingRates {
  context_token_threshold?: number;
}

export interface VeniceRawPricing extends VeniceRawPricingRates {
  extended?: VeniceRawExtendedPricing | null;
}

export interface VeniceRawCapabilities {
  supportsFunctionCalling?: boolean;
  supportsReasoning?: boolean;
  supportsReasoningEffort?: boolean;
  reasoningEffortOptions?: unknown;
  defaultReasoningEffort?: string | null;
  supportsVision?: boolean;
  supportsE2EE?: boolean;
}

export interface VeniceRawModelSpec {
  name?: string;
  offline?: boolean;
  deprecation?: unknown;
  availableContextTokens?: number;
  maxCompletionTokens?: number;
  pricing?: VeniceRawPricing | null;
  capabilities?: VeniceRawCapabilities | null;
}

export interface VeniceRawModel {
  id: string;
  type?: string;
  context_length?: number;
  model_spec?: VeniceRawModelSpec | null;
}

export interface FetchVeniceCatalogOptions {
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  fetch?: FetchFunction;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseUsdRate(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (isRecord(value) && typeof value.usd === "number") {
    return Number.isFinite(value.usd) && value.usd >= 0 ? value.usd : undefined;
  }
  return undefined;
}

function parseCost(pricing: VeniceRawPricing | null | undefined): ModelCost {
  const input = parseUsdRate(pricing?.input) ?? 0;
  const output = parseUsdRate(pricing?.output) ?? 0;
  const cacheRead = parseUsdRate(pricing?.cache_input) ?? 0;
  const cacheWrite = parseUsdRate(pricing?.cache_write) ?? 0;

  const cost: ModelCost = { input, output, cacheRead, cacheWrite };

  const extended = pricing?.extended;
  if (isRecord(extended) && isPositiveFiniteInt(extended.context_token_threshold)) {
    const tier: ModelCostTier = {
      inputTokensAbove: Math.floor(extended.context_token_threshold),
      input: parseUsdRate(extended.input) ?? input,
      output: parseUsdRate(extended.output) ?? output,
      cacheRead: parseUsdRate(extended.cache_input) ?? cacheRead,
      cacheWrite: parseUsdRate(extended.cache_write) ?? cacheWrite,
    };
    cost.tiers = [tier];
  }

  return cost;
}

/**
 * Models known from oh-my-pi's Venice rules (`venice.kdl`) to require reasoning
 * effort (cannot run with thinking disabled).
 */
function modelRequiresThinking(modelId: string): boolean {
  const normalized = modelId.toLowerCase();
  if (
    normalized === "arcee-trinity-large-thinking" ||
    normalized === "kimi-k2-thinking" ||
    normalized === "gemini-3-pro-preview"
  ) {
    return true;
  }
  // oh-my-pi rule: Gemini 3.0 (>=3 <3.1) requires effort unless explicitly supporting "none".
  return /^gemini-3(?:[.-]0)?(?:-|$)/.test(normalized) && !normalized.includes("flash");
}

/**
 * Models known from oh-my-pi's Venice rules (`venice.kdl`) to require
 * `reasoning_content` on every replayed assistant message when reasoning is enabled.
 */
function requiresReasoningContentForAllAssistantTurns(modelId: string): boolean {
  return /^deepseek-v4(?:[.-]|$)/i.test(modelId);
}

function normalizeEffortOptions(rawOptions: unknown): string[] {
  if (!Array.isArray(rawOptions)) return [];
  const normalized: string[] = [];
  for (const option of rawOptions) {
    if (typeof option !== "string") continue;
    const value = option.trim().toLowerCase();
    if (KNOWN_VENICE_EFFORTS.has(value) && !normalized.includes(value)) {
      normalized.push(value);
    }
  }
  return normalized;
}

/**
 * Map Venice's per-model reasoning metadata onto Pi's `thinkingLevelMap`.
 *
 * - Non-reasoning models return `undefined`.
 * - Fixed-budget reasoning models (`supportsReasoningEffort: false`) return `{ off: null }`
 *   only when thinking cannot be disabled; otherwise `undefined` (off uses Venice's
 *   `venice_parameters.disable_thinking: true`).
 * - Effort-configurable models hide unsupported levels (`null`) and opt into `xhigh` / `max`
 *   only when Venice advertises them in `reasoningEffortOptions`.
 */
export function buildVeniceThinkingLevelMap(
  modelId: string,
  capabilities: VeniceRawCapabilities | null | undefined,
): ThinkingLevelMap | undefined {
  if (capabilities?.supportsReasoning !== true) {
    return undefined;
  }

  const requiresEffort = modelRequiresThinking(modelId);

  if (capabilities.supportsReasoningEffort !== true) {
    return requiresEffort ? { off: null } : undefined;
  }

  const effortOptions = normalizeEffortOptions(capabilities.reasoningEffortOptions);
  const map: ThinkingLevelMap = {};

  if (effortOptions.length > 0) {
    const allowed = new Set(effortOptions);
    if (!allowed.has("none") || requiresEffort) {
      map.off = null;
    }
    for (const level of STANDARD_THINKING_LEVELS) {
      if (!allowed.has(level)) {
        map[level] = null;
      }
    }
    for (const level of OPT_IN_THINKING_LEVELS) {
      if (allowed.has(level)) {
        map[level] = level;
      }
    }
  } else if (requiresEffort) {
    map.off = null;
  }

  return Object.keys(map).length > 0 ? map : undefined;
}

/**
 * Build Pi's `OpenAICompletionsCompat` flags for a Venice text model.
 *
 * Informed by Venice's OpenAI Chat Completions schema and oh-my-pi's
 * `packages/catalog/src/compat/rules/providers/venice.kdl`:
 * - Uses `thinkingFormat: "openai"` across all Venice models (including Qwen),
 *   because Venice's schema rejects DashScope's top-level `enable_thinking`.
 * - Enables `supportsReasoningEffort` only when the model advertises it, so
 *   fixed-budget reasoning models do not 400 on `reasoning_effort`.
 * - Sends `system` (not `developer`), `max_completion_tokens`, streaming usage,
 *   and `prompt_cache_key` for multi-turn cache affinity.
 * - Omits `store` (discarded by Venice) and `prompt_cache_retention: "24h"`
 *   (only accepted on a subset of upstream models).
 * - Sets `requiresReasoningContentOnAssistantMessages` for DeepSeek V4 / V4.1
 *   reasoning models.
 */
export function buildVeniceCompat(
  modelId: string,
  capabilities: VeniceRawCapabilities | null | undefined,
): OpenAICompletionsCompat {
  const reasoning = capabilities?.supportsReasoning === true;
  const supportsReasoningEffort = reasoning && capabilities?.supportsReasoningEffort === true;

  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort,
    supportsUsageInStreaming: true,
    supportsFinishReason: true,
    maxTokensField: "max_completion_tokens",
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresNonNullAssistantContent: false,
    requiresToolsWithToolHistory: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages:
      reasoning && requiresReasoningContentForAllAssistantTurns(modelId),
    thinkingFormat: "openai",
    supportsStrictMode: false,
    sendSessionAffinityHeaders: false,
    promptCacheKeyMode: "enabled",
    supportsLongCacheRetention: false,
  };
}

/**
 * Return true when a raw `/models?type=text` entry is an available,
 * non-deprecated, non-E2EE text model with function calling support.
 */
export function isEligibleVeniceTextModel(raw: unknown): raw is VeniceRawModel {
  if (!isRecord(raw)) return false;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return false;
  if (raw.type !== "text") return false;

  const spec = raw.model_spec;
  if (!isRecord(spec)) return false;
  if (spec.offline === true) return false;
  if (spec.deprecation !== undefined && spec.deprecation !== null && spec.deprecation !== false) {
    return false;
  }

  const capabilities = spec.capabilities;
  if (!isRecord(capabilities)) return false;
  if (capabilities.supportsE2EE === true) return false;
  if (raw.id.trim().toLowerCase().startsWith("e2ee-")) return false;
  if (capabilities.supportsFunctionCalling !== true) return false;

  return true;
}

/** Map an eligible Venice catalog entry into a Pi `Model<"openai-completions">`. */
export function mapVeniceModel(
  raw: VeniceRawModel,
  baseUrl: string = VENICE_DEFAULT_BASE_URL,
): Model<"openai-completions"> {
  const id = raw.id.trim();
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const spec = raw.model_spec ?? {};
  const capabilities = spec.capabilities ?? {};

  const contextWindow = isPositiveFiniteInt(spec.availableContextTokens)
    ? Math.floor(spec.availableContextTokens)
    : isPositiveFiniteInt(raw.context_length)
      ? Math.floor(raw.context_length)
      : DEFAULT_CONTEXT_WINDOW;

  let maxTokens = isPositiveFiniteInt(spec.maxCompletionTokens)
    ? Math.floor(spec.maxCompletionTokens)
    : Math.min(Math.floor(contextWindow * 0.25), DEFAULT_MAX_TOKENS_CAP);

  // Per oh-my-pi venice.kdl: Kimi K2.7 Code reports context-sized maxCompletionTokens;
  // cap at its documented 32K recommended output budget.
  if (/^kimi-k2[.-]7-code(?:$|-)/i.test(id) && maxTokens > KIMI_K27_CODE_MAX_TOKENS_CEILING) {
    maxTokens = KIMI_K27_CODE_MAX_TOKENS_CEILING;
  }
  maxTokens = Math.max(1, Math.min(maxTokens, contextWindow));

  const reasoning = capabilities.supportsReasoning === true;
  const thinkingLevelMap = buildVeniceThinkingLevelMap(id, capabilities);

  return {
    type: "chat",
    id,
    name: typeof spec.name === "string" && spec.name.trim().length > 0 ? spec.name.trim() : id,
    api: "openai-completions",
    provider: VENICE_PROVIDER_ID,
    baseUrl: normalizedBaseUrl,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: capabilities.supportsVision === true ? ["text", "image"] : ["text"],
    cost: parseCost(spec.pricing),
    contextWindow,
    maxTokens,
    compat: buildVeniceCompat(id, capabilities),
  };
}

/** Parse and filter a `GET /models?type=text` JSON payload into Pi models. */
export function parseVeniceCatalog(
  payload: unknown,
  baseUrl: string = VENICE_DEFAULT_BASE_URL,
): Model<"openai-completions">[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error("Invalid Venice /models response: expected an object with a data array.");
  }

  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const seen = new Set<string>();
  const models: Model<"openai-completions">[] = [];

  for (const entry of payload.data) {
    if (!isEligibleVeniceTextModel(entry)) continue;
    const id = entry.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(mapVeniceModel(entry, normalizedBaseUrl));
  }

  return models;
}

/** Fetch live text models from `GET {baseUrl}/models?type=text`. */
export async function fetchVeniceCatalog(
  options: FetchVeniceCatalogOptions = {},
): Promise<Model<"openai-completions">[]> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? VENICE_CATALOG_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": formatUserAgent(),
  };

  const trimmedKey = options.apiKey?.trim();
  if (trimmedKey && canSendCredentials(baseUrl)) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }

  const response = await fetchImpl(`${baseUrl}/models?type=text`, {
    method: "GET",
    headers,
    redirect: "error",
    signal,
  });

  if (!response.ok) {
    throw new Error(`Venice model catalog request failed with HTTP ${response.status}.`);
  }

  const payload: unknown = await response.json();
  const models = parseVeniceCatalog(payload, baseUrl);
  if (models.length === 0) {
    throw new Error(
      "Venice model catalog returned no eligible tool-capable text models; keeping previous catalog.",
    );
  }
  return models;
}

/** Select the best default model ID from the currently active Venice catalog. */
export function selectDefaultModelId(
  models: readonly Model<"openai-completions">[],
): string | undefined {
  const ids = new Set(models.map((model) => model.id));
  for (const preferred of PREFERRED_DEFAULT_MODEL_IDS) {
    if (ids.has(preferred)) return preferred;
  }
  return models[0]?.id;
}

// Curated offline fallback snapshot (refreshed from GET /models?type=text).
const FALLBACK_RAW_MODELS: readonly VeniceRawModel[] = [
  {
    id: "deepseek-v4-1-flash-1017-uncensored",
    type: "text",
    model_spec: {
      name: "DeepSeek V4.1 Flash 1017 Uncensored",
      offline: false,
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 0.165 },
        output: { usd: 0.66 },
        cache_input: { usd: 0.004125 },
      },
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
  {
    id: "deepseek-v4-1-flash-uncensored",
    type: "text",
    model_spec: {
      name: "DeepSeek V4.1 Flash Uncensored",
      offline: false,
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 0.165 },
        output: { usd: 0.66 },
        cache_input: { usd: 0.004125 },
      },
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
  {
    id: "glm-5-3-flash-uncensored",
    type: "text",
    model_spec: {
      name: "GLM 5.3 Flash Uncensored",
      offline: false,
      availableContextTokens: 1_048_576,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 0.0825 },
        output: { usd: 0.275 },
        cache_input: { usd: 0.0165 },
      },
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["low", "high", "max"],
        supportsVision: true,
        supportsE2EE: false,
      },
    },
  },
  {
    id: "zai-org-glm-5-2",
    type: "text",
    model_spec: {
      name: "GLM 5.2",
      offline: false,
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 1.4 },
        output: { usd: 4.4 },
        cache_input: { usd: 0.26 },
      },
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["none", "high", "max"],
        supportsVision: false,
        supportsE2EE: false,
      },
    },
  },
  {
    id: "z-ai-glm-5-3",
    type: "text",
    model_spec: {
      name: "GLM 5.3",
      offline: false,
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 1.75 },
        output: { usd: 5.5 },
        cache_input: { usd: 0.325 },
      },
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
        supportsReasoningEffort: false,
        supportsVision: false,
        supportsE2EE: false,
      },
    },
  },
  {
    id: "qwen-4-max",
    type: "text",
    model_spec: {
      name: "Qwen 4 Max",
      offline: false,
      availableContextTokens: 262_144,
      maxCompletionTokens: 65_536,
      pricing: {
        input: { usd: 1.875 },
        output: { usd: 5.625 },
        cache_input: { usd: 0.09375 },
      },
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["none", "low", "medium", "high", "xhigh"],
        supportsVision: true,
        supportsE2EE: false,
      },
    },
  },
  {
    id: "kimi-k3-1-pro",
    type: "text",
    model_spec: {
      name: "Kimi K3.1 Pro",
      offline: false,
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 131_072,
      pricing: {
        input: { usd: 2 },
        output: { usd: 10 },
        cache_input: { usd: 0.2 },
      },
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
  {
    id: "venice-uncensored-1-2",
    type: "text",
    model_spec: {
      name: "Venice Uncensored 1.2",
      offline: false,
      availableContextTokens: 128_000,
      maxCompletionTokens: 8_192,
      pricing: {
        input: { usd: 0.1 },
        output: { usd: 0.45 },
      },
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: false,
        supportsReasoningEffort: false,
        supportsVision: true,
        supportsE2EE: false,
      },
    },
  },
];

/** Build curated offline fallback models used before the first live catalog refresh succeeds. */
export function createFallbackModels(
  baseUrl: string = VENICE_DEFAULT_BASE_URL,
): Model<"openai-completions">[] {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  return FALLBACK_RAW_MODELS.map((raw) => mapVeniceModel(raw, normalizedBaseUrl));
}
