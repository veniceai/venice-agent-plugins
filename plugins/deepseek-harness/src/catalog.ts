/**
 * Live Venice model catalog fetching, filtering, prioritization, and fallback
 * snapshot for DeepSeek Harness.
 *
 * Reads `GET {baseURL}/models?type=text`, filters to available, non-deprecated,
 * non-E2EE text models that support tool calls (`supportsFunctionCalling: true`),
 * and preserves DSH's `User-Agent` (`attributionHeaders()`).
 */

import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { PiAiModelProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import {
  applyVeniceSystemPromptSuffix,
  mapVeniceReasoningEfforts,
  stripVeniceFeatureSuffix,
  veniceMaxTokensCeiling,
  veniceModelCompat,
} from './compat.ts'
import { formatVeniceAuthFailure, redactSecret } from './errors.ts'

/** Maximum catalog response size (8 MiB); Venice's live text catalog is <250 KiB. */
export const MAX_VENICE_CATALOG_BYTES = 8 * 1024 * 1024

/** Default HTTP timeout for `GET /models?type=text`. */
export const DEFAULT_CATALOG_TIMEOUT_MS = 10_000

/**
 * Models DeepSeek Harness users most commonly select on Venice are surfaced
 * first in pickers; all other eligible live models follow in API order.
 */
export const PREFERRED_VENICE_MODEL_IDS: readonly string[] = Object.freeze([
  'deepseek-v4-1-flash-1017-uncensored',
  'deepseek-v4-1-flash-uncensored',
  'glm-5-3-flash-uncensored',
  'deepseek-v4-1-flash-1214-unrestricted',
  'deepseek-v4-1-flash-1214',
  'z-ai-glm-5-3',
  'z-ai-glm-5-3-flash',
  'zai-org-glm-5-2',
  'venice-uncensored-1-2',
])

const PREFERRED_RANK = new Map<string, number>(
  PREFERRED_VENICE_MODEL_IDS.map((id, index) => [id, index]),
)

interface FallbackModelSeed {
  readonly id: string
  readonly name: string
  readonly contextWindow: number
  readonly maxTokens: number
  readonly vision: boolean
  readonly supportsReasoning: boolean
  readonly supportsReasoningEffort: boolean
  readonly reasoningEffortOptions?: readonly string[]
}

/**
 * Curated offline/initial fallback models (refreshed 2026-12-23 from
 * `GET https://api.venice.ai/api/v1/models?type=text`).
 *
 * Replaced automatically as soon as the live catalog fetch succeeds.
 */
const FALLBACK_MODEL_SEEDS: readonly FallbackModelSeed[] = Object.freeze([
  {
    id: 'deepseek-v4-1-flash-1017-uncensored',
    name: 'DeepSeek V4.1 Flash 1017 Uncensored',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'deepseek-v4-1-flash-uncensored',
    name: 'DeepSeek V4.1 Flash Uncensored',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'glm-5-3-flash-uncensored',
    name: 'GLM 5.3 Flash Uncensored',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['low', 'high', 'max'],
  },
  {
    id: 'deepseek-v4-1-flash-1214-unrestricted',
    name: 'DeepSeek V4.1 Flash 1214 Unrestricted',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'deepseek-v4-1-flash-1214',
    name: 'DeepSeek V4.1 Flash (1214)',
    contextWindow: 1_000_000,
    maxTokens: 262_144,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'z-ai-glm-5-3',
    name: 'GLM 5.3',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    vision: false,
    supportsReasoning: true,
    supportsReasoningEffort: false,
  },
  {
    id: 'z-ai-glm-5-3-flash',
    name: 'GLM 5.3 Flash',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    vision: true,
    supportsReasoning: true,
    supportsReasoningEffort: false,
  },
  {
    id: 'zai-org-glm-5-2',
    name: 'GLM 5.2',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    vision: false,
    supportsReasoning: true,
    supportsReasoningEffort: true,
    reasoningEffortOptions: ['none', 'high', 'max'],
  },
  {
    id: 'venice-uncensored-1-2',
    name: 'Venice Uncensored 1.2',
    contextWindow: 128_000,
    maxTokens: 8_192,
    vision: true,
    supportsReasoning: false,
    supportsReasoningEffort: false,
  },
])

export interface RawVeniceModelCapabilities {
  supportsFunctionCalling?: unknown
  supportsVision?: unknown
  supportsReasoning?: unknown
  supportsReasoningEffort?: unknown
  reasoningEffortOptions?: unknown
  supportsE2EE?: unknown
}

export interface RawVeniceModelSpec {
  name?: unknown
  offline?: unknown
  deprecation?: unknown
  deprecated?: unknown
  privacy?: unknown
  availableContextTokens?: unknown
  maxCompletionTokens?: unknown
  capabilities?: RawVeniceModelCapabilities | null
}

export interface RawVeniceModel {
  id?: unknown
  type?: unknown
  available?: unknown
  deprecated?: unknown
  context_length?: unknown
  model_spec?: RawVeniceModelSpec | null
}

export class VeniceCatalogError extends Error {
  readonly status?: number

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = 'VeniceCatalogError'
    if (options?.status !== undefined) {
      this.status = options.status
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
      return candidate
    }
  }
  return undefined
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Allow sending `Authorization` only over HTTPS or loopback HTTP addresses so
 * credentials never travel in plaintext across a network.
 */
export function canSendCredentials(baseURL: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(baseURL)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') {
    return true
  }
  if (parsed.protocol !== 'http:') {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  return (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.startsWith('127.')
    || host === '::1'
    || host === '[::1]'
  )
}

function buildModelProfile(
  seed: {
    id: string
    name: string
    contextWindow?: number
    maxTokens?: number
    vision: boolean
    supportsReasoning: boolean
    supportsReasoningEffort: boolean
    reasoningEffortOptions?: readonly unknown[]
  },
  includeVeniceSystemPrompt: boolean,
): PiAiModelProfile {
  const reasoningEfforts = mapVeniceReasoningEfforts({
    supportsReasoning: seed.supportsReasoning,
    supportsReasoningEffort: seed.supportsReasoningEffort,
    ...seed.reasoningEffortOptions === undefined ? {} : { reasoningEffortOptions: seed.reasoningEffortOptions },
  })
  const hasSelectableEfforts = reasoningEfforts !== false
  const compat = veniceModelCompat(seed.id, {
    supportsReasoning: seed.supportsReasoning,
    hasSelectableEfforts,
  })
  const maxTokens = veniceMaxTokensCeiling(seed.id, seed.maxTokens, seed.contextWindow)

  return {
    id: applyVeniceSystemPromptSuffix(seed.id, includeVeniceSystemPrompt),
    name: seed.name,
    ...seed.contextWindow === undefined ? {} : { contextWindow: seed.contextWindow },
    ...maxTokens === undefined ? {} : { maxTokens },
    input: seed.vision ? ['text', 'image'] : ['text'],
    reasoningEfforts,
    ...compat === undefined ? {} : { compat },
  }
}

/**
 * Build the curated fallback model list with the requested system-prompt suffix
 * setting applied.
 */
export function buildFallbackVeniceModels(includeVeniceSystemPrompt = false): PiAiModelProfile[] {
  return FALLBACK_MODEL_SEEDS.map(seed => buildModelProfile(seed, includeVeniceSystemPrompt))
}

function isDeprecatedModel(raw: RawVeniceModel, spec: RawVeniceModelSpec): boolean {
  if (raw.deprecated === true || spec.deprecated === true) {
    return true
  }
  return spec.deprecation !== undefined && spec.deprecation !== null && spec.deprecation !== false
}

function isE2eeModel(canonicalId: string, spec: RawVeniceModelSpec, caps: RawVeniceModelCapabilities): boolean {
  if (caps.supportsE2EE === true) {
    return true
  }
  if (typeof spec.privacy === 'string' && spec.privacy.trim().toLowerCase() === 'e2ee') {
    return true
  }
  return canonicalId.toLowerCase().startsWith('e2ee-')
}

/**
 * Parse and filter a Venice `GET /models?type=text` JSON payload into DSH
 * `PiAiModelProfile` entries.
 *
 * Keeps only available, non-deprecated, non-E2EE text models that support
 * function calling (`supportsFunctionCalling === true`).
 */
export function parseVeniceCatalog(
  payload: unknown,
  options: { includeVeniceSystemPrompt?: boolean } = {},
): PiAiModelProfile[] {
  const includeVeniceSystemPrompt = options.includeVeniceSystemPrompt ?? false
  if (!isRecord(payload) || !Array.isArray(payload['data'])) {
    return []
  }

  const seen = new Set<string>()
  const parsed: { readonly canonicalId: string; readonly order: number; readonly profile: PiAiModelProfile }[] = []

  for (const [index, entry] of payload['data'].entries()) {
    if (!isRecord(entry)) continue
    const raw = entry as RawVeniceModel

    const rawId = nonEmptyString(raw.id)
    if (rawId === undefined) continue
    const canonicalId = stripVeniceFeatureSuffix(rawId)
    if (canonicalId.length === 0 || seen.has(canonicalId)) continue

    if (raw.type !== undefined && raw.type !== null && raw.type !== 'text') continue
    if (raw.available === false) continue

    const spec: RawVeniceModelSpec = isRecord(raw.model_spec) ? (raw.model_spec as RawVeniceModelSpec) : {}
    if (spec.offline === true) continue
    if (isDeprecatedModel(raw, spec)) continue

    const caps: RawVeniceModelCapabilities = isRecord(spec.capabilities)
      ? (spec.capabilities as RawVeniceModelCapabilities)
      : {}
    if (isE2eeModel(canonicalId, spec, caps)) continue
    if (caps.supportsFunctionCalling !== true) continue

    const contextWindow = positiveInt(spec.availableContextTokens, raw.context_length)
    const maxTokens = positiveInt(spec.maxCompletionTokens)
    const displayName = nonEmptyString(spec.name) ?? canonicalId

    seen.add(canonicalId)
    parsed.push({
      canonicalId,
      order: index,
      profile: buildModelProfile(
        {
          id: rawId,
          name: displayName,
          ...contextWindow === undefined ? {} : { contextWindow },
          ...maxTokens === undefined ? {} : { maxTokens },
          vision: caps.supportsVision === true,
          supportsReasoning: caps.supportsReasoning === true,
          supportsReasoningEffort: caps.supportsReasoningEffort === true,
          ...Array.isArray(caps.reasoningEffortOptions)
            ? { reasoningEffortOptions: caps.reasoningEffortOptions }
            : {},
        },
        includeVeniceSystemPrompt,
      ),
    })
  }

  parsed.sort((left, right) => {
    const leftRank = PREFERRED_RANK.get(left.canonicalId)
    const rightRank = PREFERRED_RANK.get(right.canonicalId)
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank
    if (leftRank !== undefined) return -1
    if (rightRank !== undefined) return 1
    return left.order - right.order
  })

  return parsed.map(item => item.profile)
}

async function readBoundedText(response: Response, url: string): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_VENICE_CATALOG_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new VeniceCatalogError(
      `Venice catalog response from ${url} exceeded ${String(MAX_VENICE_CATALOG_BYTES)} bytes`,
    )
  }

  if (response.body === null) {
    return ''
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_VENICE_CATALOG_BYTES) {
        throw new VeniceCatalogError(
          `Venice catalog response from ${url} exceeded ${String(MAX_VENICE_CATALOG_BYTES)} bytes`,
        )
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

export interface FetchVeniceCatalogOptions {
  baseURL: string
  apiKey?: string
  apiKeyEnv?: string
  includeVeniceSystemPrompt?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * Fetch and parse Venice's live text model catalog (`GET {baseURL}/models?type=text`).
 *
 * Always sends DSH's `attributionHeaders()` (`User-Agent: deepseek-harness/...`),
 * sends `Authorization` only to HTTPS or loopback endpoints, refuses redirects
 * so keys are never forwarded cross-origin, and redacts any secret on failure.
 */
export async function fetchVeniceCatalog(options: FetchVeniceCatalogOptions): Promise<PiAiModelProfile[]> {
  const base = options.baseURL.trim().replace(/\/+$/, '')
  const url = `${base}/models?type=text`
  const apiKeyEnv = options.apiKeyEnv ?? 'VENICE_API_KEY'
  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS

  const headers = new Headers()
  headers.set('accept', 'application/json')
  for (const [headerName, value] of Object.entries(attributionHeaders())) {
    headers.set(headerName, value)
  }
  if (options.apiKey !== undefined && options.apiKey.length > 0 && canSendCredentials(base)) {
    headers.set('authorization', `Bearer ${options.apiKey}`)
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal])

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal,
    })
  } catch (error: unknown) {
    if (options.signal?.aborted) {
      throw new VeniceCatalogError('Venice catalog refresh aborted', { cause: error })
    }
    const detail = error instanceof Error ? redactSecret(error.message, options.apiKey) : 'network error'
    throw new VeniceCatalogError(
      `Could not reach Venice model catalog at ${url}: ${detail}`,
      { cause: error },
    )
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) {
      throw new VeniceCatalogError(
        formatVeniceAuthFailure('rejected', {
          apiKeyEnv,
          status: response.status,
          ...options.apiKey === undefined ? {} : { secret: options.apiKey },
        }),
        { status: response.status },
      )
    }
    throw new VeniceCatalogError(
      `Venice model catalog at ${url} returned HTTP ${String(response.status)}`,
      { status: response.status },
    )
  }

  const rawText = await readBoundedText(response, url)
  let payload: unknown
  try {
    payload = JSON.parse(rawText)
  } catch (error: unknown) {
    throw new VeniceCatalogError(`Venice model catalog at ${url} did not return valid JSON`, { cause: error })
  }

  return parseVeniceCatalog(payload, {
    includeVeniceSystemPrompt: options.includeVeniceSystemPrompt ?? false,
  })
}
