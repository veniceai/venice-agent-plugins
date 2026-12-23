/**
 * Official Venice AI model provider plugin for DeepSeek Harness.
 *
 * Registers an OpenAI-compatible pi-ai provider route (`venice`) backed by
 * `https://api.venice.ai/api/v1`, refreshes eligible text tool-calling models
 * from Venice's live `/models?type=text` catalog without requiring a plugin
 * release, turns off Venice's default system prompt via the Model Feature
 * Suffix (`:include_venice_system_prompt=false`), preserves DSH's instructions
 * and `deepseek-harness` User-Agent, and surfaces actionable, secret-safe
 * authentication errors.
 *
 * @module @veniceai/dsh-venice
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinitionId, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { credentialRef, normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { INVALID_CREDENTIAL_CODE, LlmError, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RetryPolicyConfig, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PiAiModelProfile, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import z from '@deepseek-ai/schemastery'
import {
  buildFallbackVeniceModels,
  DEFAULT_CATALOG_TIMEOUT_MS,
  fetchVeniceCatalog,
} from './catalog.ts'
import {
  VENICE_DEFAULT_API,
  VENICE_DEFAULT_API_KEY_ENV,
  VENICE_DEFAULT_BASE_URL,
  VENICE_DISPLAY_NAME,
  VENICE_PROVIDER_ID,
  VENICE_ROUTE_COMPAT,
} from './compat.ts'
import { formatVeniceAuthFailure, redactSecret } from './errors.ts'

export {
  buildFallbackVeniceModels,
  canSendCredentials,
  DEFAULT_CATALOG_TIMEOUT_MS,
  fetchVeniceCatalog,
  MAX_VENICE_CATALOG_BYTES,
  parseVeniceCatalog,
  PREFERRED_VENICE_MODEL_IDS,
  VeniceCatalogError,
} from './catalog.ts'
export type {
  FetchVeniceCatalogOptions,
  RawVeniceModel,
  RawVeniceModelCapabilities,
  RawVeniceModelSpec,
} from './catalog.ts'
export {
  applyVeniceSystemPromptSuffix,
  mapVeniceReasoningEfforts,
  stripVeniceFeatureSuffix,
  VENICE_API_KEYS_URL,
  VENICE_DEFAULT_API,
  VENICE_DEFAULT_API_KEY_ENV,
  VENICE_DEFAULT_BASE_URL,
  VENICE_DISPLAY_NAME,
  VENICE_PROVIDER_ID,
  VENICE_REASONING_EFFORT_ORDER,
  VENICE_ROUTE_COMPAT,
  VENICE_SYSTEM_PROMPT_OFF_PARAM,
  veniceMaxTokensCeiling,
  veniceModelCompat,
} from './compat.ts'
export type { VeniceReasoningEffort } from './compat.ts'
export { formatVeniceAuthFailure, redactSecret } from './errors.ts'
export type { VeniceAuthFailureContext, VeniceAuthFailureKind } from './errors.ts'

/** Default interval between background catalog refreshes (5 minutes). */
export const DEFAULT_CATALOG_REFRESH_INTERVAL_MS = 300_000

/** Default fallback capacities for undescribed models on the Venice route. */
export const VENICE_DEFAULT_CONTEXT_WINDOW = 128_000
export const VENICE_DEFAULT_MAX_TOKENS = 16_384

export const name = 'llm-venice'
export const inject = ['llm', 'piAiProviders']

/** Plugin configuration accepted by `@veniceai/dsh-venice`. */
export interface Config {
  /** Provider route ID selected in DSH (default: `'venice'`). */
  provider: string
  /** Display name shown in DSH selectors (default: `'Venice AI'`). */
  displayName: string
  /** Credential reference resolved through DSH's credential store / environment (default: `'VENICE_API_KEY'`). */
  apiKeyEnv: string
  /** Venice OpenAI-compatible API base URL (default: `'https://api.venice.ai/api/v1'`). */
  baseURL: string
  /** Whether to keep Venice's default system prompt (default: `false`, disabled via `:include_venice_system_prompt=false`). */
  includeVeniceSystemPrompt: boolean
  /** Background catalog refresh interval in milliseconds; `0` disables periodic refresh (default: `300000`). */
  catalogRefreshIntervalMs: number
  /** HTTP timeout in milliseconds for `GET /models?type=text` (default: `10000`). */
  catalogTimeoutMs: number
  /** Optional provider retry policy executed by `dsh-llm-retry`. */
  retryPolicy?: RetryPolicyConfig
}

/** Runtime Schemastery schema for {@link Config}. */
export const Config: z<Config> = z.object({
  provider: z.string().default(VENICE_PROVIDER_ID),
  displayName: z.string().default(VENICE_DISPLAY_NAME),
  apiKeyEnv: z.string().role('credential-ref').default(VENICE_DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(VENICE_DEFAULT_BASE_URL),
  includeVeniceSystemPrompt: z.boolean().default(false),
  catalogRefreshIntervalMs: z.number().min(0).default(DEFAULT_CATALOG_REFRESH_INTERVAL_MS),
  catalogTimeoutMs: z.number().min(1000).default(DEFAULT_CATALOG_TIMEOUT_MS),
  retryPolicy: RetryPolicySchema,
})

/** Validated Venice route settings. */
export interface ResolvedVeniceConfig {
  readonly provider: string
  readonly displayName: string
  readonly apiKeyEnv: string
  readonly baseURL: string
  readonly includeVeniceSystemPrompt: boolean
  readonly catalogRefreshIntervalMs: number
  readonly catalogTimeoutMs: number
  readonly retryPolicy?: RetryPolicyConfig
}

function validateConfig(raw: Partial<Config>): ResolvedVeniceConfig {
  const provider = (raw.provider ?? VENICE_PROVIDER_ID).trim()
  const displayName = (raw.displayName ?? VENICE_DISPLAY_NAME).trim()
  const apiKeyEnv = (raw.apiKeyEnv ?? VENICE_DEFAULT_API_KEY_ENV).trim()
  const baseURL = (raw.baseURL ?? VENICE_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')

  if (provider.length === 0) {
    throw new Error('llm-venice: provider must be a non-empty string')
  }
  if (displayName.length === 0) {
    throw new Error('llm-venice: displayName must be a non-empty string')
  }
  if (apiKeyEnv.length === 0) {
    throw new Error('llm-venice: apiKeyEnv must be a non-empty credential reference')
  }
  if (baseURL.length === 0) {
    throw new Error('llm-venice: baseURL must be a non-empty URL')
  }
  try {
    const parsed = new URL(baseURL)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('unsupported protocol')
    }
  } catch {
    throw new Error(`llm-venice: baseURL "${baseURL}" must be a valid http(s) URL`)
  }

  const catalogRefreshIntervalMs = raw.catalogRefreshIntervalMs ?? DEFAULT_CATALOG_REFRESH_INTERVAL_MS
  const catalogTimeoutMs = raw.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS
  if (!Number.isFinite(catalogRefreshIntervalMs) || catalogRefreshIntervalMs < 0) {
    throw new Error('llm-venice: catalogRefreshIntervalMs must be a non-negative finite number')
  }
  if (!Number.isFinite(catalogTimeoutMs) || catalogTimeoutMs < 1000) {
    throw new Error('llm-venice: catalogTimeoutMs must be at least 1000 ms')
  }

  return {
    provider,
    displayName,
    apiKeyEnv,
    baseURL,
    includeVeniceSystemPrompt: raw.includeVeniceSystemPrompt ?? false,
    catalogRefreshIntervalMs,
    catalogTimeoutMs,
    ...raw.retryPolicy === undefined ? {} : { retryPolicy: raw.retryPolicy },
  }
}

/**
 * Assemble a DSH `PiAiProviderProfile` for Venice with verified compatibility
 * flags, no User-Agent override (so DSH's `deepseek-harness` attribution header
 * is preserved), and the supplied model catalog.
 */
export function buildVeniceProfile(
  config: ResolvedVeniceConfig,
  models: readonly PiAiModelProfile[],
): PiAiProviderProfile {
  return {
    apiKeyEnv: config.apiKeyEnv,
    displayName: config.displayName,
    api: VENICE_DEFAULT_API,
    baseURL: config.baseURL,
    compat: { ...VENICE_ROUTE_COMPAT },
    models: models.map(model => ({ ...model })),
    defaultContextWindow: VENICE_DEFAULT_CONTEXT_WINDOW,
    defaultMaxTokens: VENICE_DEFAULT_MAX_TOKENS,
    defaultInput: ['text'],
    ...config.retryPolicy === undefined ? {} : { retryPolicy: config.retryPolicy },
  }
}

/**
 * Resolve the Venice API key through DSH's credential store or launch
 * environment without ever throwing raw key material into diagnostics.
 */
async function resolveOptionalApiKey(
  ctx: Context,
  apiKeyEnv: string,
): Promise<{ readonly key?: string; readonly invalid?: true }> {
  const ref = credentialRef(apiKeyEnv)
  const credentials = ctx.get('credentials')
  const hit = credentials !== undefined
    ? (await credentials.resolve(ref))?.value
    : launchEnvironmentOf(ctx).get(ref)?.value

  if (hit === undefined || hit.length === 0) {
    return {}
  }
  const checked = normalizeApiKey(hit)
  if (!checked.ok) {
    return { invalid: true }
  }
  return { key: checked.value }
}

/**
 * Register the Venice AI provider route, refresh its live model catalog in the
 * background, and provide actionable authentication diagnostics.
 */
export function apply(ctx: Context, rawConfig: Partial<Config> = {}): void {
  const config = validateConfig(rawConfig)

  let currentModels = buildFallbackVeniceModels(config.includeVeniceSystemPrompt)
  let currentSignature = JSON.stringify(currentModels)
  const registration = ctx.piAiProviders.register(
    config.provider,
    buildVeniceProfile(config, currentModels),
  )

  const lifecycle = new AbortController()
  let activeRefresh: Promise<number> | undefined
  let warnedRefreshFailure = false
  let disposed = false

  const refreshCatalog = (signal?: AbortSignal): Promise<number> => {
    if (activeRefresh !== undefined) {
      return activeRefresh
    }

    const combinedSignal = signal === undefined
      ? lifecycle.signal
      : AbortSignal.any([lifecycle.signal, signal])

    const run = (async (): Promise<number> => {
      const resolvedKey = await resolveOptionalApiKey(ctx, config.apiKeyEnv)
      const fetched = await fetchVeniceCatalog({
        baseURL: config.baseURL,
        ...resolvedKey.key === undefined ? {} : { apiKey: resolvedKey.key },
        apiKeyEnv: config.apiKeyEnv,
        includeVeniceSystemPrompt: config.includeVeniceSystemPrompt,
        timeoutMs: config.catalogTimeoutMs,
        signal: combinedSignal,
      })

      if (disposed || combinedSignal.aborted) {
        return currentModels.length
      }

      if (fetched.length === 0) {
        if (!warnedRefreshFailure) {
          warnedRefreshFailure = true
          ctx.logger.warn(
            `llm-venice: catalog from ${config.baseURL} returned no eligible tool-capable text models; keeping previous catalog (${String(currentModels.length)} models)`,
          )
        }
        return currentModels.length
      }

      warnedRefreshFailure = false
      const nextSignature = JSON.stringify(fetched)
      if (nextSignature !== currentSignature) {
        currentModels = fetched
        currentSignature = nextSignature
        registration.replace(buildVeniceProfile(config, currentModels))
      }
      return currentModels.length
    })()

    activeRefresh = run
    const clear = (): void => {
      if (activeRefresh === run) {
        activeRefresh = undefined
      }
    }
    void run.then(clear, clear)
    return run
  }

  const triggerBackgroundRefresh = (): void => {
    if (disposed) return
    void refreshCatalog().catch((error: unknown) => {
      if (disposed || lifecycle.signal.aborted) return
      const message = error instanceof Error ? redactSecret(error.message) : 'unknown error'
      if (!warnedRefreshFailure) {
        warnedRefreshFailure = true
        ctx.logger.warn(
          `llm-venice: live model catalog refresh failed (${message}); continuing with ${String(currentModels.length)} cached/fallback model(s)`,
        )
      } else {
        ctx.logger.debug(`llm-venice: live model catalog refresh failed: ${message}`)
      }
    })
  }

  // Enrich missing/invalid/rejected API key failures on the Venice route with
  // actionable, secret-safe guidance while preserving DSH's failure codes.
  // LlmRuntime normalizes adapter throws into terminal `finish` error chunks
  // before returning through the `llm/stream` waterfall, so handle both the
  // terminal chunk path and the thrown path.
  const rewriteAuthMessage = (code: string, status: number | undefined, secret: string | undefined): string | undefined => {
    if (code === 'MISSING_CREDENTIAL') {
      return formatVeniceAuthFailure('missing', { apiKeyEnv: config.apiKeyEnv })
    }
    if (code === INVALID_CREDENTIAL_CODE) {
      return formatVeniceAuthFailure('invalid', {
        apiKeyEnv: config.apiKeyEnv,
        ...secret === undefined ? {} : { secret },
      })
    }
    if (code === 'AUTH') {
      return formatVeniceAuthFailure('rejected', {
        apiKeyEnv: config.apiKeyEnv,
        ...status === undefined ? {} : { status },
        ...secret === undefined ? {} : { secret },
      })
    }
    return undefined
  }

  ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> => {
    if (options.provider !== config.provider) {
      return next()
    }
    return (async function* (): AsyncGenerator<StreamChunk> {
      const resolvedKey = await resolveOptionalApiKey(ctx, config.apiKeyEnv).catch(() => ({} as { key?: string }))
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
            const failure = chunk.reason.failure
            const rewritten = rewriteAuthMessage(failure.code, failure.status, resolvedKey.key)
            if (rewritten !== undefined) {
              yield {
                ...chunk,
                reason: {
                  kind: 'error',
                  failure: {
                    ...failure,
                    message: rewritten,
                  },
                },
              }
              continue
            }
          }
          yield chunk
        }
      } catch (error: unknown) {
        if (error instanceof LlmError) {
          const rewritten = rewriteAuthMessage(error.code, error.failure.status, resolvedKey.key)
          if (rewritten !== undefined) {
            throw LlmError.fromFailure({ ...error.failure, message: rewritten }, { cause: error })
          }
        }
        throw error
      }
    })()
  })

  // Optional `/venice-refresh` slash command when the command registry is mounted.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      definitionId: '@veniceai/dsh-venice/refresh' as CommandDefinitionId,
      name: 'venice-refresh',
      description: 'Refresh available models from the live Venice AI catalog',
      handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
        try {
          const count = await refreshCatalog(invocation.signal)
          return {
            kind: 'success',
            text: `Refreshed Venice AI catalog: ${String(count)} tool-capable text model(s) available.`,
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? redactSecret(error.message) : 'Catalog refresh failed'
          return {
            kind: 'error',
            text: message,
          }
        }
      },
    }), 'llm-venice: /venice-refresh command')
  })

  // Start initial non-blocking catalog fetch and optional periodic refresh.
  ctx.effect(function* () {
    triggerBackgroundRefresh()
    let timer: ReturnType<typeof setInterval> | undefined
    if (config.catalogRefreshIntervalMs > 0) {
      timer = setInterval(triggerBackgroundRefresh, config.catalogRefreshIntervalMs)
      timer.unref()
    }
    yield () => {
      disposed = true
      if (timer !== undefined) {
        clearInterval(timer)
      }
      lifecycle.abort('llm-venice plugin disposed')
    }
  }, 'llm-venice: catalog refresh lifecycle')
}
