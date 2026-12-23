import {
  Credential,
  Integration,
  Model,
  Plugin,
  Provider,
} from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import {
  type BalanceSnapshot,
  noKeySnapshot,
  snapshotFromFailure,
  snapshotFromRateLimits,
} from "./balance.js"
import {
  ACCESS_NOT_PERMITTED_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  formatSignInFailure,
  rewriteVeniceErrorResponse,
} from "./errors.js"
import { filterAndMapVeniceModels } from "./models.js"
import { VeniceRpc } from "./rpc.js"
import {
  type FetchLike,
  VENICE_DEFAULT_BASE_URL,
  VENICE_INTEGRATION_ID,
  VENICE_METHOD_ID,
  VENICE_PACKAGE,
  VENICE_PROVIDER_ID,
  VENICE_SETTINGS_URL,
  fetchRateLimits,
  fetchVeniceModels,
  isRecord,
  normalizeBaseUrl,
} from "./venice.js"

const NO_EXPIRY_MS = 8_640_000_000_000_000
const DEFAULT_MODELS_REFRESH_MS = 5 * 60 * 1000
const MIN_MODELS_REFRESH_MS = 10_000
const DEFAULT_BALANCE_TTL_MS = 30_000
const DEFAULT_BALANCE_MIN_INTERVAL_MS = 1_000

export interface VenicePluginDependencies {
  readonly fetchImpl?: FetchLike
  readonly now?: () => number
  readonly disableBackgroundTimers?: boolean
}

export interface ParsedVeniceOptions {
  readonly baseURL: string
  readonly hasCustomBaseURL: boolean
  readonly includeVeniceSystemPrompt: boolean
  readonly modelsRefreshIntervalMs: number
  readonly balanceCacheTtlMs: number
  readonly balanceMinIntervalMs: number
}

export function parseVeniceOptions(
  raw: Readonly<Record<string, unknown>> | undefined,
): ParsedVeniceOptions {
  const hasCustomBaseURL =
    typeof raw?.baseURL === "string" && raw.baseURL.trim().length > 0
  const baseURL = normalizeBaseUrl(raw?.baseURL)
  const includeVeniceSystemPrompt = raw?.includeVeniceSystemPrompt === true

  const rawModelsInterval =
    typeof raw?.modelsRefreshIntervalMs === "number" &&
    Number.isFinite(raw.modelsRefreshIntervalMs)
      ? Math.max(MIN_MODELS_REFRESH_MS, Math.floor(raw.modelsRefreshIntervalMs))
      : DEFAULT_MODELS_REFRESH_MS

  const rawBalanceTtl =
    typeof raw?.balanceCacheTtlMs === "number" &&
    Number.isFinite(raw.balanceCacheTtlMs) &&
    raw.balanceCacheTtlMs >= 0
      ? Math.floor(raw.balanceCacheTtlMs)
      : DEFAULT_BALANCE_TTL_MS

  const rawBalanceMin =
    typeof raw?.balanceMinIntervalMs === "number" &&
    Number.isFinite(raw.balanceMinIntervalMs) &&
    raw.balanceMinIntervalMs >= 0
      ? Math.floor(raw.balanceMinIntervalMs)
      : DEFAULT_BALANCE_MIN_INTERVAL_MS

  return {
    baseURL,
    hasCustomBaseURL,
    includeVeniceSystemPrompt,
    modelsRefreshIntervalMs: rawModelsInterval,
    balanceCacheTtlMs: rawBalanceTtl,
    balanceMinIntervalMs: rawBalanceMin,
  }
}

function parseCredentialExpiry(keyExpiration: string | null): number {
  if (!keyExpiration) return NO_EXPIRY_MS
  const parsed = Date.parse(keyExpiration)
  if (!Number.isFinite(parsed) || parsed <= 0) return NO_EXPIRY_MS
  return Math.min(Math.floor(parsed), NO_EXPIRY_MS)
}

function extractApiKey(
  credential: Credential.Value | undefined,
): string | undefined {
  if (!credential) return undefined
  if (credential.type === "oauth") {
    return credential.access.trim() || undefined
  }
  if (credential.type === "key") {
    return credential.key.trim() || undefined
  }
  return undefined
}

type ActiveConnection = Awaited<
  ReturnType<Context["integration"]["connection"]["active"]>
>

function connectionKey(connection: ActiveConnection): string {
  if (!connection) return ""
  if (connection.type === "env") return `env:${connection.name}`
  return `cred:${connection.id}`
}

function applySystemPromptDefault(
  options: Record<string, unknown>,
  includeVeniceSystemPrompt: boolean,
): void {
  const existing = isRecord(options.veniceParameters)
    ? options.veniceParameters
    : {}
  if (existing.includeVeniceSystemPrompt === undefined) {
    options.veniceParameters = {
      ...existing,
      includeVeniceSystemPrompt,
    }
  }
}

export async function ensureSystemPromptOffInRequest(
  request: Request,
  includeVeniceSystemPrompt: boolean,
): Promise<Request> {
  if (request.method.toUpperCase() !== "POST") return request
  const contentType = request.headers.get("content-type") ?? ""
  if (!contentType.toLowerCase().includes("application/json")) return request

  let pathname: string
  try {
    pathname = new URL(request.url).pathname
  } catch {
    return request
  }
  if (!pathname.endsWith("/chat/completions")) return request

  let text: string
  try {
    text = await request.clone().text()
  } catch {
    return request
  }
  if (!text) return request

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return request
  }
  if (!isRecord(body)) return request

  const existingParams = isRecord(body.venice_parameters)
    ? body.venice_parameters
    : {}
  if (existingParams.include_venice_system_prompt !== undefined) {
    return request
  }

  const updated = {
    ...body,
    venice_parameters: {
      ...existingParams,
      include_venice_system_prompt: includeVeniceSystemPrompt,
    },
  }
  const headers = new Headers(request.headers)
  headers.delete("content-length")

  return new Request(request, {
    headers,
    body: JSON.stringify(updated),
  })
}

export function createVeniceServerPlugin(
  deps: VenicePluginDependencies = {},
): Plugin.Plugin {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())

  return Plugin.define({
    id: "venice",
    async setup(ctx: Context) {
      const options = parseVeniceOptions(ctx.options)
      const controller = new AbortController()
      const registrations: Array<{ dispose(): Promise<void> }> = []

      let liveModels: Model.Info[] | undefined
      let lastModelSignature = ""
      let modelsInFlight: Promise<void> | null = null

      let lastBalance: BalanceSnapshot | null = null
      let lastBalanceConnection = ""
      let lastBalanceFetchAt = 0
      let balanceInFlight: Promise<BalanceSnapshot> | null = null

      let authErrorMarked = false
      let emitBalance:
        | ((snapshot: BalanceSnapshot) => Promise<void>)
        | undefined

      const resolveActive = async (): Promise<{
        readonly connection: ActiveConnection
        readonly apiKey: string | undefined
      }> => {
        const connection = await ctx.integration.connection.active(
          VENICE_INTEGRATION_ID,
        )
        if (!connection) return { connection: undefined, apiKey: undefined }
        try {
          const credential = await ctx.integration.connection.resolve(connection)
          return { connection, apiKey: extractApiKey(credential) }
        } catch {
          return { connection, apiKey: undefined }
        }
      }

      const setConnectionAuthStatus = async (
        connection: ActiveConnection,
        needsAuth: boolean,
        message?: string,
      ): Promise<void> => {
        if (!connection) return
        if (!needsAuth && !authErrorMarked) return
        try {
          await ctx.integration.connection.status({
            integrationID: VENICE_INTEGRATION_ID,
            connection,
            status: needsAuth
              ? {
                  status: "needs_auth",
                  message: message ?? UNAUTHORIZED_MESSAGE,
                  url: VENICE_SETTINGS_URL,
                }
              : undefined,
          })
          authErrorMarked = needsAuth
        } catch {
          // Best-effort status reporting; never fail inference or refresh on status updates.
        }
      }

      const publishBalance = async (
        snapshot: BalanceSnapshot,
      ): Promise<void> => {
        lastBalance = snapshot
        if (emitBalance) {
          try {
            await emitBalance(snapshot)
          } catch {
            // Event emission failures are non-fatal.
          }
        }
      }

      const fetchBalanceSnapshot = async (
        force: boolean,
        signal?: AbortSignal,
      ): Promise<BalanceSnapshot> => {
        const { connection, apiKey } = await resolveActive()
        const connId = connectionKey(connection)
        if (connId !== lastBalanceConnection) {
          lastBalanceConnection = connId
          lastBalance = null
          lastBalanceFetchAt = 0
        }

        if (!apiKey) {
          const empty = noKeySnapshot(now())
          await publishBalance(empty)
          return empty
        }

        const currentTime = now()
        if (
          !force &&
          lastBalance &&
          currentTime - lastBalance.updatedAt < options.balanceCacheTtlMs
        ) {
          return lastBalance
        }

        if (balanceInFlight) {
          return balanceInFlight
        }

        if (
          lastBalance &&
          currentTime - lastBalanceFetchAt < options.balanceMinIntervalMs
        ) {
          return lastBalance
        }

        lastBalanceFetchAt = currentTime
        balanceInFlight = (async () => {
          const res = await fetchRateLimits({
            apiKey,
            baseUrl: options.baseURL,
            fetchImpl,
            signal: signal ?? controller.signal,
          })

          let snapshot: BalanceSnapshot
          if (res.ok) {
            snapshot = snapshotFromRateLimits(res.data, now())
            if (!res.data.accessPermitted) {
              await setConnectionAuthStatus(
                connection,
                true,
                ACCESS_NOT_PERMITTED_MESSAGE,
              )
            } else {
              await setConnectionAuthStatus(connection, false)
            }
          } else {
            snapshot = snapshotFromFailure(res, now(), apiKey)
            if (res.status === 401) {
              await setConnectionAuthStatus(
                connection,
                true,
                UNAUTHORIZED_MESSAGE,
              )
            }
          }

          await publishBalance(snapshot)
          return snapshot
        })()

        try {
          return await balanceInFlight
        } finally {
          balanceInFlight = null
        }
      }

      const refreshModels = async (): Promise<void> => {
        if (modelsInFlight) return modelsInFlight
        modelsInFlight = (async () => {
          const { connection, apiKey } = await resolveActive()
          const res = await fetchVeniceModels({
            apiKey,
            baseUrl: options.baseURL,
            fetchImpl,
            signal: controller.signal,
          })

          if (!res.ok) {
            if (res.status === 401 && connection) {
              await setConnectionAuthStatus(
                connection,
                true,
                UNAUTHORIZED_MESSAGE,
              )
            }
            return
          }

          if (apiKey && connection) {
            await setConnectionAuthStatus(connection, false)
          }

          const mapped = filterAndMapVeniceModels(res.models, {
            includeVeniceSystemPrompt: options.includeVeniceSystemPrompt,
            providerID: VENICE_PROVIDER_ID,
          })
          if (mapped.length === 0) return

          const signature = JSON.stringify(mapped)
          if (signature === lastModelSignature) return

          liveModels = mapped
          lastModelSignature = signature
          await ctx.provider.reload()
        })()

        try {
          await modelsInFlight
        } finally {
          modelsInFlight = null
        }
      }

      // 1. Validated sign-in: asks for a Venice API key once and verifies it via
      //    GET /api_keys/rate_limits before saving anything.
      registrations.push(
        await ctx.integration.transform((editor) => {
          editor.update(VENICE_INTEGRATION_ID, (integration) => {
            integration.name = "Venice"
          })

          for (const method of editor.method.list(VENICE_INTEGRATION_ID)) {
            if (method.type === "key") {
              editor.method.remove(VENICE_INTEGRATION_ID, method)
            }
          }

          editor.method.update({
            integrationID: VENICE_INTEGRATION_ID,
            method: {
              id: VENICE_METHOD_ID,
              type: "oauth",
              label: "Venice API key",
            },
            authorize: async () => ({
              mode: "code" as const,
              url: VENICE_SETTINGS_URL,
              instructions:
                `Create or copy a Venice API key at ${VENICE_SETTINGS_URL} and paste it below. ` +
                `Your key is validated before saving.`,
              callback: async (rawCode: string) => {
                const apiKey = rawCode.trim()
                if (!apiKey) {
                  throw new Error("A Venice API key is required.")
                }

                const res = await fetchRateLimits({
                  apiKey,
                  baseUrl: options.baseURL,
                  fetchImpl,
                  signal: controller.signal,
                })

                if (!res.ok) {
                  throw new Error(formatSignInFailure(res, apiKey))
                }
                if (!res.data.accessPermitted) {
                  throw new Error(ACCESS_NOT_PERMITTED_MESSAGE)
                }

                const snapshot = snapshotFromRateLimits(res.data, now())
                lastBalanceFetchAt = snapshot.updatedAt
                await publishBalance(snapshot)

                return Credential.OAuth.make({
                  type: "oauth",
                  methodID: Integration.MethodID.make(VENICE_METHOD_ID),
                  access: apiKey,
                  refresh: "",
                  expires: parseCredentialExpiry(res.data.keyExpiration),
                })
              },
            }),
          })

          const existingMethods = editor.method.list(VENICE_INTEGRATION_ID)
          const hasEnv = existingMethods.some(
            (method) =>
              method.type === "env" &&
              method.names.includes("VENICE_API_KEY"),
          )
          if (!hasEnv) {
            editor.method.update({
              integrationID: VENICE_INTEGRATION_ID,
              method: {
                type: "env",
                names: ["VENICE_API_KEY"],
              },
            })
          }
        }),
      )

      // 2. Provider + live model catalog transform.
      registrations.push(
        await ctx.provider.transform((editor) => {
          const providerID = Provider.ID.make(VENICE_PROVIDER_ID)
          const existing = editor.get(VENICE_PROVIDER_ID)

          if (!existing) {
            editor.add({
              info: {
                ...Provider.Info.empty(providerID),
                integrationID: Integration.ID.make(VENICE_INTEGRATION_ID),
                name: "Venice",
                activation: "auto",
                package: VENICE_PACKAGE,
                compatibility: { supportsPromptCacheKey: true },
                settings: {
                  ...(options.hasCustomBaseURL
                    ? { baseURL: options.baseURL }
                    : { baseURL: VENICE_DEFAULT_BASE_URL }),
                  veniceParameters: {
                    includeVeniceSystemPrompt:
                      options.includeVeniceSystemPrompt,
                  },
                },
              },
              models: liveModels ?? [],
            })
            return
          }

          editor.update(VENICE_PROVIDER_ID, (provider) => {
            provider.name = provider.name || "Venice"
            provider.integrationID = Integration.ID.make(VENICE_INTEGRATION_ID)
            if (!provider.package) {
              provider.package = VENICE_PACKAGE
            }
            provider.compatibility = {
              ...provider.compatibility,
              supportsPromptCacheKey: true,
            }
            const prevSettings = isRecord(provider.settings)
              ? provider.settings
              : {}
            const prevVeniceParams = isRecord(prevSettings.veniceParameters)
              ? prevSettings.veniceParameters
              : {}
            provider.settings = {
              ...prevSettings,
              ...(options.hasCustomBaseURL ? { baseURL: options.baseURL } : {}),
              veniceParameters: {
                ...prevVeniceParams,
                includeVeniceSystemPrompt:
                  prevVeniceParams.includeVeniceSystemPrompt ??
                  options.includeVeniceSystemPrompt,
              },
            }
          })

          if (liveModels && liveModels.length > 0) {
            editor.models.set(VENICE_PROVIDER_ID, liveModels)
          }
        }),
      )

      // 3. Enforce include_venice_system_prompt: false by default on all Venice session requests.
      const requestHookNames = [
        "context",
        "compaction",
        "generate",
        "title",
      ] as const
      for (const hookName of requestHookNames) {
        registrations.push(
          await ctx.session.hook(
            hookName,
            (event) => {
              applySystemPromptDefault(
                event.options,
                options.includeVeniceSystemPrompt,
              )
            },
            { providerID: VENICE_PROVIDER_ID },
          ),
        )
      }

      registrations.push(
        await ctx.session.hook(
          "http.request",
          async (event) => {
            event.request = await ensureSystemPromptOffInRequest(
              event.request,
              options.includeVeniceSystemPrompt,
            )
          },
          { providerID: VENICE_PROVIDER_ID },
        ),
      )

      // 4. Explain HTTP 401 and 402 responses clearly (never leaking API keys) and
      //    prevent pointless retries on auth/quota rejections.
      registrations.push(
        await ctx.session.hook(
          "http.response",
          async (event) => {
            const rewritten = rewriteVeniceErrorResponse(event.response)
            if (rewritten.kind === "auth") {
              event.response = rewritten.response
              const { connection } = await resolveActive()
              await setConnectionAuthStatus(
                connection,
                true,
                UNAUTHORIZED_MESSAGE,
              )
              await publishBalance(
                snapshotFromFailure({ ok: false, status: 401 }, now()),
              )
              return
            }

            if (rewritten.kind === "quota") {
              event.response = rewritten.response
              void fetchBalanceSnapshot(true).catch(() => undefined)
              return
            }

            if (event.response.ok && authErrorMarked) {
              const { connection } = await resolveActive()
              await setConnectionAuthStatus(connection, false)
            }
          },
          { providerID: VENICE_PROVIDER_ID },
        ),
      )

      registrations.push(
        await ctx.session.hook(
          "retry",
          (event) => {
            if (event.error.status === 401 || event.error.status === 402) {
              event.decision = { retry: false }
            }
          },
          { providerID: VENICE_PROVIDER_ID },
        ),
      )

      // 5. Register RPC contract so the TUI sidebar reads USD & DIEM balance using the
      //    active Venice connection (no admin key or separate env var needed).
      const rpcRegistration = await ctx.rpc.register(VeniceRpc, {
        getBalance: async (input, callCtx) => {
          const parsedInput = isRecord(input) ? input : {}
          const force = parsedInput.force === true
          return fetchBalanceSnapshot(force, callCtx.signal)
        },
      })
      emitBalance = async (snapshot) => {
        await rpcRegistration.events.emit("balanceUpdated", { ...snapshot })
      }
      registrations.push(rpcRegistration)

      // 6. Background live model refresh & reactive credential/config event sync.
      void refreshModels().catch(() => undefined)

      let refreshTimer: ReturnType<typeof setInterval> | undefined
      if (!deps.disableBackgroundTimers) {
        refreshTimer = setInterval(() => {
          void refreshModels().catch(() => undefined)
        }, options.modelsRefreshIntervalMs)
        refreshTimer.unref?.()
      }

      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "credential.updated",
              "credential.switched",
              "integration.updated",
              "models-dev.refreshed",
              "config.updated",
            ],
            signal: controller.signal,
          })) {
            if (
              event.type === "credential.updated" ||
              event.type === "credential.switched"
            ) {
              const data = isRecord(event.data) ? event.data : undefined
              if (
                data?.integrationID &&
                data.integrationID !== VENICE_INTEGRATION_ID
              ) {
                continue
              }
              lastBalanceFetchAt = 0
              void refreshModels().catch(() => undefined)
              void fetchBalanceSnapshot(true).catch(() => undefined)
              continue
            }

            if (event.type === "integration.updated") {
              void refreshModels().catch(() => undefined)
              void fetchBalanceSnapshot(false).catch(() => undefined)
              continue
            }

            if (event.type === "models-dev.refreshed") {
              if (liveModels && liveModels.length > 0) {
                await ctx.provider.reload()
              }
              continue
            }

            if (event.type === "config.updated") {
              void refreshModels().catch(() => undefined)
            }
          }
        } catch {
          // Event stream ends on AbortSignal during plugin unload.
        }
      })()

      return async () => {
        controller.abort()
        if (refreshTimer) clearInterval(refreshTimer)
        for (const registration of registrations.reverse()) {
          await registration.dispose().catch(() => undefined)
        }
      }
    },
  })
}

export default createVeniceServerPlugin()
