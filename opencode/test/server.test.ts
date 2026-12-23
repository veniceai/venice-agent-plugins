import { Credential, Integration, Model, Provider } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import type {
  IntegrationEditor,
  IntegrationMethod,
  IntegrationMethodRegistration,
  IntegrationOAuthMethodRegistration,
} from "@opencode/plugin/promise/integration"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { describe, expect, it, vi } from "vitest"
import { createVeniceServerPlugin } from "../src/server.js"
import {
  VENICE_DEFAULT_BASE_URL,
  VENICE_INTEGRATION_ID,
  VENICE_METHOD_ID,
  VENICE_PACKAGE,
  VENICE_PROVIDER_ID,
  VENICE_SETTINGS_URL,
  type FetchLike,
} from "../src/venice.js"

interface MockHarness {
  readonly ctx: Context
  readonly runIntegrationTransforms: () => {
    methods: IntegrationMethod[]
    oauthImpls: Map<string, IntegrationOAuthMethodRegistration>
  }
  readonly runProviderTransforms: (seedExisting?: boolean) => {
    provider?: Provider.Info
    models: Model.Info[]
  }
  readonly hooks: Map<string, Array<(event: any) => Promise<void> | void>>
  readonly rpcHandlers: Map<string, (input: any, ctx: any) => Promise<any>>
  readonly emittedEvents: Array<{ name: string; data: unknown }>
  readonly connectionStatuses: Array<{
    integrationID: string
    status: unknown
  }>
  readonly providerReloads: () => number
  setActiveCredential: (
    credential: Credential.Value | undefined,
    connection?: any,
  ) => void
  pushServerEvent: (event: { type: string; data?: Record<string, unknown> }) => void
}

function createMockContext(
  options: Record<string, unknown> = {},
): MockHarness {
  const integrationTransforms: Array<(editor: IntegrationEditor) => void> = []
  const providerTransforms: Array<(editor: ProviderEditor) => void> = []
  const hooks = new Map<string, Array<(event: any) => Promise<void> | void>>()
  const rpcHandlers = new Map<string, (input: any, ctx: any) => Promise<any>>()
  const emittedEvents: Array<{ name: string; data: unknown }> = []
  const connectionStatuses: Array<{ integrationID: string; status: unknown }> =
    []

  let activeConnection: any = undefined
  let activeCredential: Credential.Value | undefined = undefined
  let reloads = 0

  const eventQueue: Array<{ type: string; data?: Record<string, unknown> }> = []
  let eventWake: (() => void) | null = null

  const ctx = {
    options,
    integration: {
      transform: async (cb: (editor: IntegrationEditor) => void) => {
        integrationTransforms.push(cb)
        return { dispose: async () => {} }
      },
      reload: async () => {},
      connection: {
        active: async () => activeConnection,
        resolve: async () => activeCredential,
        status: async (input: { integrationID: string; status: unknown }) => {
          connectionStatuses.push({
            integrationID: input.integrationID,
            status: input.status,
          })
        },
      },
    },
    provider: {
      transform: async (cb: (editor: ProviderEditor) => void) => {
        providerTransforms.push(cb)
        return { dispose: async () => {} }
      },
      reload: async () => {
        reloads += 1
      },
    },
    session: {
      hook: async (
        name: string,
        cb: (event: any) => Promise<void> | void,
        _opts?: { providerID?: string },
      ) => {
        const list = hooks.get(name) ?? []
        list.push(cb)
        hooks.set(name, list)
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async (_def: any, handlers: Record<string, any>) => {
        for (const [name, fn] of Object.entries(handlers)) {
          rpcHandlers.set(name, fn)
        }
        return {
          dispose: async () => {},
          events: {
            emit: async (name: string, data: unknown) => {
              emittedEvents.push({ name, data })
            },
          },
        }
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!opts?.signal?.aborted) {
            if (eventQueue.length > 0) {
              yield eventQueue.shift()!
              continue
            }
            await new Promise<void>((resolve) => {
              eventWake = resolve
              opts?.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              })
            })
            eventWake = null
          }
        },
      }),
    },
  } as unknown as Context

  const runIntegrationTransforms = () => {
    const ref = { id: VENICE_INTEGRATION_ID, name: "Venice" }
    const methods: IntegrationMethod[] = [
      { type: "key" },
      { type: "env", names: ["VENICE_API_KEY"] },
    ]
    const oauthImpls = new Map<string, IntegrationOAuthMethodRegistration>()

    const editor: IntegrationEditor = {
      list: () => [ref],
      get: (id) => (id === VENICE_INTEGRATION_ID ? ref : undefined),
      update: (_id, fn) => fn(ref),
      remove: () => {},
      method: {
        list: () => [...methods],
        update: (input: IntegrationMethodRegistration) => {
          const idx = methods.findIndex((m) =>
            m.type === input.method.type &&
            "id" in m &&
            "id" in input.method
              ? m.id === input.method.id
              : m.type === input.method.type,
          )
          if (idx === -1) methods.push(input.method)
          else methods[idx] = input.method
          if ("authorize" in input) {
            oauthImpls.set(input.method.id, input)
          }
        },
        remove: (_id, method) => {
          const idx = methods.indexOf(method)
          if (idx !== -1) methods.splice(idx, 1)
        },
      },
    }

    for (const transform of integrationTransforms) transform(editor)
    return { methods, oauthImpls }
  }

  const runProviderTransforms = (seedExisting = true) => {
    let record: { provider: Provider.Info; models: Map<string, Model.Info> } | undefined =
      seedExisting
        ? {
            provider: {
              ...Provider.Info.empty(Provider.ID.make(VENICE_PROVIDER_ID)),
              name: "Venice",
              package: VENICE_PACKAGE,
            },
            models: new Map([
              [
                "stale-static-model",
                Model.Info.default(
                  Provider.ID.make(VENICE_PROVIDER_ID),
                  Model.ID.make("stale-static-model"),
                ),
              ],
            ]),
          }
        : undefined

    const editor: ProviderEditor = {
      list: () => (record ? [record] : []),
      get: (id) => (id === VENICE_PROVIDER_ID ? record : undefined),
      add: ({ info, models }) => {
        record = {
          provider: structuredClone(info),
          models: new Map(models.map((m) => [m.id, m])),
        }
      },
      update: (_id, fn) => {
        if (!record) return
        fn(record.provider as any)
      },
      remove: () => {
        record = undefined
      },
      models: {
        set: (_id, models) => {
          if (!record) return
          record.models = new Map(models.map((m) => [m.id, m]))
        },
        update: () => {},
        remove: () => {},
      },
    }

    for (const transform of providerTransforms) transform(editor)
    return {
      provider: record?.provider,
      models: record ? Array.from(record.models.values()) : [],
    }
  }

  return {
    ctx,
    runIntegrationTransforms,
    runProviderTransforms,
    hooks,
    rpcHandlers,
    emittedEvents,
    connectionStatuses,
    providerReloads: () => reloads,
    setActiveCredential: (credential, connection) => {
      activeCredential = credential
      activeConnection =
        connection ??
        (credential
          ? {
              type: "credential",
              id: "cred_1",
              label: "Venice",
              method: credential.type,
            }
          : undefined)
    },
    pushServerEvent: (event) => {
      eventQueue.push(event)
      eventWake?.()
    },
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe("Venice OpenCode v2 server plugin", () => {
  it("validates API keys via GET /api_keys/rate_limits at sign-in and rejects bad keys", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      const headers = init?.headers as Record<string, string>
      if (url.endsWith("/models?type=text")) {
        return Response.json({ data: [] })
      }
      if (headers.authorization === "Bearer bad-key") {
        return new Response("Unauthorized", { status: 401 })
      }
      if (headers.authorization === "Bearer no-inference-key") {
        return Response.json({
          data: {
            accessPermitted: false,
            balances: { USD: 5, DIEM: 0 },
            keyExpiration: null,
            nextEpochBegins: null,
          },
        })
      }
      return Response.json({
        data: {
          accessPermitted: true,
          balances: { USD: 12.5, DIEM: 4 },
          keyExpiration: null,
          nextEpochBegins: "2026-12-24T00:00:00.000Z",
        },
      })
    })

    const harness = createMockContext()
    const plugin = createVeniceServerPlugin({
      fetchImpl,
      disableBackgroundTimers: true,
    })
    const cleanup = await plugin.setup(harness.ctx)

    const { methods, oauthImpls } = harness.runIntegrationTransforms()
    expect(methods.some((m) => m.type === "key")).toBe(false)
    expect(methods.some((m) => m.type === "env")).toBe(true)

    const authImpl = oauthImpls.get(VENICE_METHOD_ID)
    expect(authImpl).toBeDefined()

    const auth = await authImpl!.authorize({})
    expect(auth.mode).toBe("code")
    expect(auth.url).toBe(VENICE_SETTINGS_URL)

    if (auth.mode === "code") {
      await expect(auth.callback("   ")).rejects.toThrow(/required/i)
      await expect(auth.callback("bad-key")).rejects.toThrow(/401/)
      await expect(auth.callback("bad-key")).rejects.not.toThrow(/bad-key/)
      await expect(auth.callback("no-inference-key")).rejects.toThrow(
        /accessPermitted=false/,
      )

      const cred = await auth.callback("  good-key-123  ")
      expect(cred.type).toBe("oauth")
      expect(cred.access).toBe("good-key-123")
      expect(cred.methodID).toBe(VENICE_METHOD_ID)
    }

    await cleanup?.()
  })

  it("loads live models from GET /models?type=text, filters offline/deprecated/E2EE, and disables Venice system prompt by default", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) => {
      if (url === `${VENICE_DEFAULT_BASE_URL}/models?type=text`) {
        return Response.json({
          data: [
            {
              id: "zai-org-glm-5-3",
              type: "text",
              model_spec: {
                name: "GLM 5.3",
                offline: false,
                betaModel: null,
                deprecation: null,
                availableContextTokens: 131072,
                maxCompletionTokens: 16384,
                capabilities: {
                  supportsFunctionCalling: true,
                  supportsVision: false,
                  supportsE2EE: false,
                  supportsTeeAttestation: false,
                },
                pricing: {
                  input: { usd: 0.5 },
                  output: { usd: 2.0 },
                },
              },
            },
            {
              id: "e2ee-glm-5-3-p",
              type: "text",
              model_spec: {
                name: "E2EE GLM",
                offline: false,
                capabilities: {
                  supportsFunctionCalling: true,
                  supportsE2EE: true,
                  supportsTeeAttestation: true,
                },
              },
            },
            {
              id: "old-model",
              type: "text",
              model_spec: {
                name: "Old",
                offline: false,
                deprecation: { date: "2026-12-28T00:00:00.000Z" },
              },
            },
            {
              id: "down-model",
              type: "text",
              model_spec: { name: "Down", offline: true },
            },
          ],
        })
      }
      return Response.json({ data: {} }, { status: 404 })
    })

    const harness = createMockContext()
    const plugin = createVeniceServerPlugin({
      fetchImpl,
      disableBackgroundTimers: true,
    })
    const cleanup = await plugin.setup(harness.ctx)
    await flushMicrotasks()

    expect(harness.providerReloads()).toBe(1)
    const { provider, models } = harness.runProviderTransforms(true)
    expect(provider?.package).toBe(VENICE_PACKAGE)
    expect(provider?.settings?.veniceParameters).toEqual({
      includeVeniceSystemPrompt: false,
    })
    expect(models.map((m) => m.id)).toEqual(["zai-org-glm-5-3"])

    // Context hook sets includeVeniceSystemPrompt: false by default, preserving explicit true
    const contextHook = harness.hooks.get("context")![0]!
    const defaultEvent = { options: {} as Record<string, unknown> }
    await contextHook(defaultEvent)
    expect(defaultEvent.options.veniceParameters).toEqual({
      includeVeniceSystemPrompt: false,
    })

    const explicitEvent = {
      options: { veniceParameters: { includeVeniceSystemPrompt: true } },
    }
    await contextHook(explicitEvent)
    expect(explicitEvent.options.veniceParameters).toEqual({
      includeVeniceSystemPrompt: true,
    })

    // HTTP request hook injects include_venice_system_prompt: false on /chat/completions
    // while preserving existing venice_parameters fields and explicit overrides
    const httpRequestHook = harness.hooks.get("http.request")![0]!
    const reqEvent = {
      request: new Request("https://api.venice.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "zai-org-glm-5-3",
          messages: [],
          venice_parameters: { enable_web_search: "on" },
        }),
      }),
    }
    await httpRequestHook(reqEvent)
    const sentBody = (await reqEvent.request.json()) as {
      venice_parameters: {
        enable_web_search: string
        include_venice_system_prompt: boolean
      }
    }
    expect(sentBody.venice_parameters).toEqual({
      enable_web_search: "on",
      include_venice_system_prompt: false,
    })

    const optInEvent = {
      request: new Request("https://api.venice.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "zai-org-glm-5-3",
          messages: [],
          venice_parameters: { include_venice_system_prompt: true },
        }),
      }),
    }
    await httpRequestHook(optInEvent)
    const optInBody = (await optInEvent.request.json()) as {
      venice_parameters: { include_venice_system_prompt: boolean }
    }
    expect(optInBody.venice_parameters.include_venice_system_prompt).toBe(true)

    // Also works when provider is not pre-seeded by models.dev
    const unseeded = harness.runProviderTransforms(false)
    expect(unseeded.provider?.id).toBe(VENICE_PROVIDER_ID)
    expect(unseeded.provider?.package).toBe(VENICE_PACKAGE)
    expect(unseeded.models.map((m) => m.id)).toEqual(["zai-org-glm-5-3"])

    await cleanup?.()
  })

  it("explains 401 and 402 HTTP responses, marks needs_auth only on 401, and vetoes retries", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) => {
      if (url.endsWith("/models?type=text")) {
        return Response.json({ data: [] })
      }
      return Response.json({
        data: {
          accessPermitted: true,
          balances: { USD: 0, DIEM: 0 },
          keyExpiration: null,
          nextEpochBegins: null,
        },
      })
    })

    const harness = createMockContext()
    harness.setActiveCredential(
      Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make(VENICE_METHOD_ID),
        access: "live-key",
        refresh: "",
        expires: 9999999999999,
      }),
    )

    const plugin = createVeniceServerPlugin({
      fetchImpl,
      disableBackgroundTimers: true,
    })
    const cleanup = await plugin.setup(harness.ctx)
    await flushMicrotasks()

    const httpResponseHook = harness.hooks.get("http.response")![0]!
    const retryHook = harness.hooks.get("retry")![0]!

    // HTTP 402 explains out-of-credit / spend limit without marking needs_auth
    const event402 = {
      response: new Response("Payment Required", { status: 402 }),
    }
    await httpResponseHook(event402)
    await flushMicrotasks()
    expect(event402.response.status).toBe(402)
    const json402 = (await event402.response.json()) as {
      error: { message: string }
    }
    expect(json402.error.message).toContain(VENICE_SETTINGS_URL)
    expect(harness.connectionStatuses).toHaveLength(0)

    // HTTP 401 explains bad key and marks needs_auth
    const event401 = {
      response: new Response("Unauthorized", { status: 401 }),
    }
    await httpResponseHook(event401)
    expect(event401.response.status).toBe(401)
    const json401 = (await event401.response.json()) as {
      error: { message: string }
    }
    expect(json401.error.message).toContain("401")
    expect(json401.error.message).not.toContain("live-key")
    expect(harness.connectionStatuses.at(-1)?.status).toMatchObject({
      status: "needs_auth",
      url: VENICE_SETTINGS_URL,
    })

    // Retry hook vetoes 401 and 402, leaves 500 alone
    const retry401 = { error: { status: 401 }, decision: { retry: true, delay: 1000 } }
    await retryHook(retry401)
    expect(retry401.decision).toEqual({ retry: false })

    const retry402 = { error: { status: 402 }, decision: { retry: true, delay: 1000 } }
    await retryHook(retry402)
    expect(retry402.decision).toEqual({ retry: false })

    const retry500 = { error: { status: 500 }, decision: { retry: true, delay: 1000 } }
    await retryHook(retry500)
    expect(retry500.decision).toEqual({ retry: true, delay: 1000 })

    await cleanup?.()
  })

  it("serves USD and DIEM balance via RPC using any valid key and caches within TTL", async () => {
    let rateLimitCalls = 0
    let fakeNow = 10_000
    const fetchImpl = vi.fn<FetchLike>(async (url) => {
      if (url.endsWith("/models?type=text")) {
        return Response.json({ data: [] })
      }
      rateLimitCalls += 1
      return Response.json({
        data: {
          accessPermitted: true,
          balances: { USD: 9.75, DIEM: 2.5 },
          keyExpiration: null,
          nextEpochBegins: "2026-12-24T00:00:00.000Z",
        },
      })
    })

    const harness = createMockContext({
      balanceCacheTtlMs: 30_000,
      balanceMinIntervalMs: 500,
    })
    const plugin = createVeniceServerPlugin({
      fetchImpl,
      now: () => fakeNow,
      disableBackgroundTimers: true,
    })
    const cleanup = await plugin.setup(harness.ctx)

    const getBalance = harness.rpcHandlers.get("getBalance")!
    expect(getBalance).toBeDefined()

    // Disconnected -> no_key
    const disconnected = await getBalance({}, { signal: new AbortController().signal })
    expect(disconnected.status).toBe("no_key")
    expect(rateLimitCalls).toBe(0)

    // Connected via standard env/key credential -> fetches /api_keys/rate_limits
    harness.setActiveCredential(
      Credential.Key.make({ type: "key", key: "regular-inference-key" }),
      { type: "env", name: "VENICE_API_KEY" },
    )
    const first = await getBalance({}, { signal: new AbortController().signal })
    expect(first.status).toBe("ok")
    expect(first.usd).toBe(9.75)
    expect(first.diem).toBe(2.5)
    expect(rateLimitCalls).toBe(1)

    // Second call within TTL hits cache
    fakeNow += 5_000
    const cached = await getBalance({}, { signal: new AbortController().signal })
    expect(cached).toEqual(first)
    expect(rateLimitCalls).toBe(1)

    // Force refresh bypasses TTL
    const forced = await getBalance(
      { force: true },
      { signal: new AbortController().signal },
    )
    expect(forced.usd).toBe(9.75)
    expect(rateLimitCalls).toBe(2)

    // credential.switched event refreshes balance and emits balanceUpdated
    const prevEmits = harness.emittedEvents.length
    harness.pushServerEvent({
      type: "credential.switched",
      data: { integrationID: VENICE_INTEGRATION_ID },
    })
    await flushMicrotasks()
    expect(rateLimitCalls).toBe(3)
    expect(harness.emittedEvents.length).toBeGreaterThan(prevEmits)
    expect(harness.emittedEvents.at(-1)?.name).toBe("balanceUpdated")

    await cleanup?.()
  })
})
