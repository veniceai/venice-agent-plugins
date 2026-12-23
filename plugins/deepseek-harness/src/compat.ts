/**
 * Venice AI wire-compatibility profile and per-model rules for pi-ai's
 * `openai-completions` protocol in DeepSeek Harness.
 *
 * Grounded in Venice's OpenAPI specification (`POST /chat/completions`),
 * `@earendil-works/pi-ai`'s `openai-completions` request serializer, and
 * `can1357/oh-my-pi`'s `venice.kdl` compatibility census.
 */

import type { PiAiCompatProfile, PiAiReasoningEfforts } from '@deepseek-ai/dsh-llm-pi-ai'

export const VENICE_PROVIDER_ID = 'venice'
export const VENICE_DISPLAY_NAME = 'Venice AI'
export const VENICE_DEFAULT_BASE_URL = 'https://api.venice.ai/api/v1'
export const VENICE_DEFAULT_API = 'openai-completions'
export const VENICE_DEFAULT_API_KEY_ENV = 'VENICE_API_KEY'
export const VENICE_API_KEYS_URL = 'https://venice.ai/settings/api'

/**
 * Venice Model Feature Suffix parameter that turns off Venice's default system
 * prompt so DeepSeek Harness's own instructions are sent unchanged.
 *
 * DSH's pi-ai provider routes have no extra-body setting for `venice_parameters`,
 * so the official Model Feature Suffix is the wire-native mechanism.
 */
export const VENICE_SYSTEM_PROMPT_OFF_PARAM = 'include_venice_system_prompt=false'

/**
 * Verified route-level compatibility flags for `https://api.venice.ai/api/v1`
 * over `openai-completions`.
 *
 * - `supportsStore: true`: Venice accepts `store` (OpenAI compat no-op).
 * - `supportsDeveloperRole: true`: Venice's chat schema explicitly accepts the
 *   `developer` role for reasoning models; non-reasoning models still use `system`.
 * - `supportsReasoningEffort: true`: Venice accepts top-level `reasoning_effort`
 *   (overridden to `false` per model when the catalog reports fixed-budget or
 *   non-reasoning capability).
 * - `supportsUsageInStreaming: true`: Venice supports `stream_options.include_usage`.
 * - `supportsFinishReason: true`: Venice streams terminal `finish_reason`.
 * - `maxTokensField: 'max_completion_tokens'`: Venice accepts `max_completion_tokens`.
 * - `promptCacheKeyMode: 'enabled'`: pi-ai's default `'auto'` only sends
 *   `prompt_cache_key` to `api.openai.com`; `'enabled'` forwards DSH's session
 *   cache key to Venice for better KV-cache locality.
 * - `supportsLongCacheRetention: true`: Venice accepts `prompt_cache_retention`
 *   (`default`, `extended`, `24h`).
 * - `supportsStrictMode: false`: avoids sending `strict` on tool schemas to
 *   upstream open-weight models that reject it.
 * - `thinkingFormat: 'openai'`: sends standard `reasoning_effort` without
 *   vendor-only fields.
 *
 * Note: pi-ai's `openai-completions` serializer never emits unsupported OpenAI
 * fields such as `safety_identifier`, and Venice defaults `parallel_tool_calls`
 * to `true` when omitted.
 */
export const VENICE_ROUTE_COMPAT: Readonly<PiAiCompatProfile> = Object.freeze({
  supportsStore: true,
  supportsDeveloperRole: true,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  maxTokensField: 'max_completion_tokens',
  promptCacheKeyMode: 'enabled',
  supportsLongCacheRetention: true,
  supportsStrictMode: false,
  thinkingFormat: 'openai',
})

const DEEPSEEK_V4_FLASH_RE = /^deepseek-v4(?:-1)?-flash(?:$|-)/i
const KIMI_K27_CODE_RE = /^kimi-k2[.-]7-code(?:$|-)/i
const KIMI_K27_CODE_MAX_TOKENS = 32_768

/** Ordered reasoning effort levels accepted by Venice and pi-ai. */
export const VENICE_REASONING_EFFORT_ORDER = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type VeniceReasoningEffort = (typeof VENICE_REASONING_EFFORT_ORDER)[number]

const THINKING_EFFORT_SET = new Set<string>(VENICE_REASONING_EFFORT_ORDER)

/**
 * Strip any Venice Model Feature Suffix (`:<params>`) to recover the canonical
 * model ID reported by `GET /models`.
 */
export function stripVeniceFeatureSuffix(modelId: string): string {
  const colonIndex = modelId.indexOf(':')
  return colonIndex === -1 ? modelId : modelId.slice(0, colonIndex)
}

/**
 * Append `:include_venice_system_prompt=false` (or `&include_venice_system_prompt=false`
 * when another feature suffix is already present) unless `includeVeniceSystemPrompt`
 * is `true` or the model ID already sets `include_venice_system_prompt`.
 */
export function applyVeniceSystemPromptSuffix(
  modelId: string,
  includeVeniceSystemPrompt: boolean,
): string {
  const trimmed = modelId.trim()
  if (includeVeniceSystemPrompt || trimmed.length === 0) {
    return trimmed
  }
  const colonIndex = trimmed.indexOf(':')
  if (colonIndex === -1) {
    return `${trimmed}:${VENICE_SYSTEM_PROMPT_OFF_PARAM}`
  }
  const suffix = trimmed.slice(colonIndex + 1)
  const params = suffix.split('&').map(part => part.split('=')[0]?.trim())
  if (params.includes('include_venice_system_prompt')) {
    return trimmed
  }
  if (suffix.length === 0) {
    return `${trimmed}${VENICE_SYSTEM_PROMPT_OFF_PARAM}`
  }
  return `${trimmed}&${VENICE_SYSTEM_PROMPT_OFF_PARAM}`
}

/**
 * Translate Venice's `reasoningEffortOptions` into DSH `PiAiReasoningEfforts`.
 *
 * Returns `false` for non-reasoning models and for fixed-budget reasoning models
 * (`supportsReasoningEffort !== true` or no selectable effort beyond `none`),
 * preventing pi-ai from sending `reasoning_effort` to models that reject it.
 */
export function mapVeniceReasoningEfforts(options: {
  supportsReasoning: boolean
  supportsReasoningEffort: boolean
  reasoningEffortOptions?: readonly unknown[]
}): false | PiAiReasoningEfforts {
  if (!options.supportsReasoning || !options.supportsReasoningEffort) {
    return false
  }
  if (!Array.isArray(options.reasoningEffortOptions)) {
    return false
  }

  const efforts: PiAiReasoningEfforts = {}
  let hasActiveLevel = false

  for (const rawOption of options.reasoningEffortOptions) {
    if (typeof rawOption !== 'string') continue
    const normalized = rawOption.trim().toLowerCase()
    if (!THINKING_EFFORT_SET.has(normalized)) continue
    if (normalized === 'none') {
      efforts.off = 'none'
    } else {
      const level = normalized as Exclude<VeniceReasoningEffort, 'none'>
      efforts[level] = level
      hasActiveLevel = true
    }
  }

  return hasActiveLevel ? efforts : false
}

/**
 * Per-model compatibility overrides layered on top of {@link VENICE_ROUTE_COMPAT}.
 */
export function veniceModelCompat(
  canonicalModelId: string,
  options: {
    supportsReasoning: boolean
    hasSelectableEfforts: boolean
  },
): PiAiCompatProfile | undefined {
  const id = stripVeniceFeatureSuffix(canonicalModelId).toLowerCase()
  const compat: PiAiCompatProfile = {}

  if (!options.hasSelectableEfforts) {
    compat.supportsReasoningEffort = false
  }

  if (options.supportsReasoning && DEEPSEEK_V4_FLASH_RE.test(id)) {
    compat.requiresReasoningContentOnAssistantMessages = true
  }

  if (options.supportsReasoning && id === 'qwen3-235b') {
    compat.thinkingFormat = 'qwen'
  }

  return Object.keys(compat).length > 0 ? compat : undefined
}

/**
 * Guard against misreported or context-sized `maxCompletionTokens` values
 * (for example Kimi K2.7 Code's 32,768 output ceiling documented in `venice.kdl`).
 */
export function veniceMaxTokensCeiling(
  canonicalModelId: string,
  reportedMaxTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (reportedMaxTokens === undefined || !Number.isInteger(reportedMaxTokens) || reportedMaxTokens <= 0) {
    return undefined
  }

  const id = stripVeniceFeatureSuffix(canonicalModelId).toLowerCase()
  let maxTokens = reportedMaxTokens

  if (KIMI_K27_CODE_RE.test(id) && maxTokens > KIMI_K27_CODE_MAX_TOKENS) {
    maxTokens = KIMI_K27_CODE_MAX_TOKENS
  }

  if (contextWindow !== undefined && Number.isInteger(contextWindow) && contextWindow > 1 && maxTokens >= contextWindow) {
    const capped = Math.min(KIMI_K27_CODE_MAX_TOKENS, Math.floor(contextWindow / 2))
    return capped >= 1 ? capped : undefined
  }

  return maxTokens
}
