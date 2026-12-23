export const VENICE_PROVIDER_ID = "venice"
export const VENICE_INTEGRATION_ID = "venice"
export const VENICE_METHOD_ID = "api-key"
export const VENICE_PACKAGE = "@opencode/ai/providers/venice"
export const VENICE_DEFAULT_BASE_URL = "https://api.venice.ai/api/v1"
export const VENICE_SETTINGS_URL = "https://venice.ai/settings/api"
export const VENICE_USER_AGENT = "venice-opencode-plugin/0.1.0"

export const UNEXPECTED_RESPONSE_SHAPE = "unexpected response shape"
const DEFAULT_TIMEOUT_MS = 10_000

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface RateLimitsBalances {
  readonly USD?: number
  readonly DIEM?: number
  readonly BUNDLED_CREDITS?: number
}

export interface RateLimitsData {
  readonly accessPermitted: boolean
  readonly apiTier?: {
    readonly id: string
    readonly isCharged: boolean
  }
  readonly balances: RateLimitsBalances
  readonly keyExpiration: string | null
  readonly nextEpochBegins: string | null
}

export type VeniceApiFailure = {
  readonly ok: false
  readonly status: number
  readonly detail?: string
  readonly networkError?: boolean
}

export type RateLimitsResult =
  | { readonly ok: true; readonly data: RateLimitsData }
  | VeniceApiFailure

export interface VenicePricePoint {
  readonly usd: number
  readonly diem?: number
}

export interface VeniceExtendedPricing {
  readonly context_token_threshold: number
  readonly input?: VenicePricePoint
  readonly output?: VenicePricePoint
  readonly cache_input?: VenicePricePoint
  readonly cache_write?: VenicePricePoint
}

export interface VeniceModelPricing {
  readonly input?: VenicePricePoint
  readonly output?: VenicePricePoint
  readonly cache_input?: VenicePricePoint
  readonly cache_write?: VenicePricePoint
  readonly extended?: VeniceExtendedPricing
}

export interface VeniceModelCapabilities {
  readonly supportsFunctionCalling?: boolean
  readonly supportsVision?: boolean
  readonly supportsReasoning?: boolean
  readonly supportsReasoningEffort?: boolean
  readonly reasoningEffortOptions?: readonly string[]
  readonly defaultReasoningEffort?: string
  readonly supportsAudioInput?: boolean
  readonly supportsVideoInput?: boolean
  readonly supportsE2EE?: boolean
  readonly supportsTeeAttestation?: boolean
}

export interface VeniceModelSpec {
  readonly name?: string
  readonly offline?: boolean
  readonly betaModel?: boolean | null
  readonly deprecation?: Record<string, unknown> | null
  readonly availableContextTokens?: number
  readonly maxCompletionTokens?: number
  readonly capabilities?: VeniceModelCapabilities
  readonly pricing?: VeniceModelPricing
}

export interface VeniceModel {
  readonly id: string
  readonly type?: string
  readonly created?: number
  readonly model_spec?: VeniceModelSpec
}

export type ModelsResult =
  | { readonly ok: true; readonly models: readonly VeniceModel[] }
  | VeniceApiFailure

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeBaseUrl(input?: unknown): string {
  if (typeof input !== "string") return VENICE_DEFAULT_BASE_URL
  const trimmed = input.trim().replace(/\/+$/, "")
  if (!trimmed) return VENICE_DEFAULT_BASE_URL
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return VENICE_DEFAULT_BASE_URL
    }
    return trimmed
  } catch {
    return VENICE_DEFAULT_BASE_URL
  }
}

export function canSendCredentials(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol === "https:") return true
    if (parsed.protocol !== "http:") return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost") ||
      host.startsWith("127.")
    )
  } catch {
    return false
  }
}

export function parseRateLimitsResponse(
  payload: unknown,
): RateLimitsData | undefined {
  if (!isRecord(payload)) return undefined
  const data = payload.data
  if (!isRecord(data)) return undefined
  if (typeof data.accessPermitted !== "boolean") return undefined
  if (!isRecord(data.balances)) return undefined

  const usd = asFiniteNumber(data.balances.USD)
  const diem = asFiniteNumber(data.balances.DIEM)
  const bundledCredits = asFiniteNumber(data.balances.BUNDLED_CREDITS)

  const apiTier =
    isRecord(data.apiTier) &&
    typeof data.apiTier.id === "string" &&
    typeof data.apiTier.isCharged === "boolean"
      ? { id: data.apiTier.id, isCharged: data.apiTier.isCharged }
      : undefined

  const keyExpiration =
    typeof data.keyExpiration === "string" ? data.keyExpiration : null
  const nextEpochBegins =
    typeof data.nextEpochBegins === "string" ? data.nextEpochBegins : null

  return {
    accessPermitted: data.accessPermitted,
    ...(apiTier ? { apiTier } : {}),
    balances: {
      ...(usd !== undefined ? { USD: usd } : {}),
      ...(diem !== undefined ? { DIEM: diem } : {}),
      ...(bundledCredits !== undefined
        ? { BUNDLED_CREDITS: bundledCredits }
        : {}),
    },
    keyExpiration,
    nextEpochBegins,
  }
}

function parsePricePoint(value: unknown): VenicePricePoint | undefined {
  if (!isRecord(value)) return undefined
  const usd = asFiniteNumber(value.usd)
  if (usd === undefined || usd < 0) return undefined
  const diem = asFiniteNumber(value.diem)
  return {
    usd,
    ...(diem !== undefined && diem >= 0 ? { diem } : {}),
  }
}

function parsePricing(value: unknown): VeniceModelPricing | undefined {
  if (!isRecord(value)) return undefined
  const input = parsePricePoint(value.input)
  const output = parsePricePoint(value.output)
  const cacheInput = parsePricePoint(value.cache_input)
  const cacheWrite = parsePricePoint(value.cache_write)

  let extended: VeniceExtendedPricing | undefined
  if (isRecord(value.extended)) {
    const threshold = asPositiveInt(value.extended.context_token_threshold)
    if (threshold !== undefined) {
      const extInput = parsePricePoint(value.extended.input)
      const extOutput = parsePricePoint(value.extended.output)
      const extCacheInput = parsePricePoint(value.extended.cache_input)
      const extCacheWrite = parsePricePoint(value.extended.cache_write)
      extended = {
        context_token_threshold: threshold,
        ...(extInput ? { input: extInput } : {}),
        ...(extOutput ? { output: extOutput } : {}),
        ...(extCacheInput ? { cache_input: extCacheInput } : {}),
        ...(extCacheWrite ? { cache_write: extCacheWrite } : {}),
      }
    }
  }

  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
    ...(cacheInput ? { cache_input: cacheInput } : {}),
    ...(cacheWrite ? { cache_write: cacheWrite } : {}),
    ...(extended ? { extended } : {}),
  }
}

function parseCapabilities(
  value: unknown,
): VeniceModelCapabilities | undefined {
  if (!isRecord(value)) return undefined
  const reasoningEffortOptions = Array.isArray(value.reasoningEffortOptions)
    ? value.reasoningEffortOptions
        .map((item) => asNonEmptyString(item)?.toLowerCase())
        .filter((item): item is string => item !== undefined)
    : undefined

  return {
    supportsFunctionCalling: asBoolean(value.supportsFunctionCalling),
    supportsVision: asBoolean(value.supportsVision),
    supportsReasoning: asBoolean(value.supportsReasoning),
    supportsReasoningEffort: asBoolean(value.supportsReasoningEffort),
    ...(reasoningEffortOptions ? { reasoningEffortOptions } : {}),
    defaultReasoningEffort: asNonEmptyString(
      value.defaultReasoningEffort,
    )?.toLowerCase(),
    supportsAudioInput: asBoolean(value.supportsAudioInput),
    supportsVideoInput: asBoolean(value.supportsVideoInput),
    supportsE2EE: asBoolean(value.supportsE2EE),
    supportsTeeAttestation: asBoolean(value.supportsTeeAttestation),
  }
}

function parseVeniceModel(raw: unknown): VeniceModel | undefined {
  if (!isRecord(raw)) return undefined
  const id = asNonEmptyString(raw.id)
  if (!id) return undefined

  const type = asNonEmptyString(raw.type)
  const created = asFiniteNumber(raw.created)
  let modelSpec: VeniceModelSpec | undefined

  if (isRecord(raw.model_spec)) {
    const spec = raw.model_spec
    const deprecation = isRecord(spec.deprecation) ? spec.deprecation : null
    modelSpec = {
      name: asNonEmptyString(spec.name),
      offline: asBoolean(spec.offline),
      betaModel: spec.betaModel === null ? null : asBoolean(spec.betaModel),
      deprecation,
      availableContextTokens: asPositiveInt(spec.availableContextTokens),
      maxCompletionTokens: asPositiveInt(spec.maxCompletionTokens),
      capabilities: parseCapabilities(spec.capabilities),
      pricing: parsePricing(spec.pricing),
    }
  }

  return {
    id,
    ...(type ? { type } : {}),
    ...(created !== undefined ? { created } : {}),
    ...(modelSpec ? { model_spec: modelSpec } : {}),
  }
}

export function parseModelsResponse(
  payload: unknown,
): readonly VeniceModel[] | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined
  const models: VeniceModel[] = []
  for (const item of payload.data) {
    const parsed = parseVeniceModel(item)
    if (parsed) models.push(parsed)
  }
  return models
}

async function fetchJson(options: {
  readonly url: string
  readonly apiKey?: string
  readonly baseUrl: string
  readonly fetchImpl: FetchLike
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<
  | { readonly ok: true; readonly status: number; readonly json: unknown }
  | VeniceApiFailure
> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": VENICE_USER_AGENT,
  }
  if (options.apiKey) {
    if (!canSendCredentials(options.baseUrl)) {
      return {
        ok: false,
        status: 0,
        detail:
          "Refused to send Venice API key over an insecure non-loopback HTTP URL",
        networkError: true,
      }
    }
    headers.authorization = `Bearer ${options.apiKey}`
  }

  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const response = await options.fetchImpl(options.url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    })

    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel()
      return {
        ok: false,
        status: response.status,
        detail: "Unexpected redirect from Venice API",
      }
    }

    if (!response.ok) {
      void response.body?.cancel()
      return {
        ok: false,
        status: response.status,
      }
    }

    let json: unknown
    try {
      json = await response.json()
    } catch {
      return {
        ok: false,
        status: response.status,
        detail: UNEXPECTED_RESPONSE_SHAPE,
      }
    }

    return { ok: true, status: response.status, json }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Network request failed"
    return {
      ok: false,
      status: 0,
      detail: message,
      networkError: true,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
  }
}

export async function fetchRateLimits(options: {
  readonly apiKey: string
  readonly baseUrl?: string
  readonly fetchImpl?: FetchLike
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<RateLimitsResult> {
  const baseUrl = normalizeBaseUrl(options.baseUrl)
  const res = await fetchJson({
    url: `${baseUrl}/api_keys/rate_limits`,
    apiKey: options.apiKey,
    baseUrl,
    fetchImpl: options.fetchImpl ?? fetch,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  })
  if (!res.ok) return res

  const data = parseRateLimitsResponse(res.json)
  if (!data) {
    return {
      ok: false,
      status: res.status,
      detail: UNEXPECTED_RESPONSE_SHAPE,
    }
  }
  return { ok: true, data }
}

export async function fetchVeniceModels(options: {
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly fetchImpl?: FetchLike
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<ModelsResult> {
  const baseUrl = normalizeBaseUrl(options.baseUrl)
  const res = await fetchJson({
    url: `${baseUrl}/models?type=text`,
    apiKey: options.apiKey,
    baseUrl,
    fetchImpl: options.fetchImpl ?? fetch,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  })
  if (!res.ok) return res

  const models = parseModelsResponse(res.json)
  if (!models) {
    return {
      ok: false,
      status: res.status,
      detail: UNEXPECTED_RESPONSE_SHAPE,
    }
  }
  return { ok: true, models }
}
