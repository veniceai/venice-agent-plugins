import { describe, expect, it, vi } from "vitest"
import {
  UNEXPECTED_RESPONSE_SHAPE,
  VENICE_DEFAULT_BASE_URL,
  canSendCredentials,
  fetchRateLimits,
  fetchVeniceModels,
  normalizeBaseUrl,
  parseModelsResponse,
  parseRateLimitsResponse,
  type FetchLike,
} from "../src/venice.js"

describe("normalizeBaseUrl & canSendCredentials", () => {
  it("normalizes trailing slashes and falls back on invalid inputs", () => {
    expect(normalizeBaseUrl()).toBe(VENICE_DEFAULT_BASE_URL)
    expect(normalizeBaseUrl("")).toBe(VENICE_DEFAULT_BASE_URL)
    expect(normalizeBaseUrl("https://api.venice.ai/api/v1///")).toBe(
      "https://api.venice.ai/api/v1",
    )
    expect(normalizeBaseUrl("ftp://example.com/v1")).toBe(
      VENICE_DEFAULT_BASE_URL,
    )
    expect(normalizeBaseUrl("not a url")).toBe(VENICE_DEFAULT_BASE_URL)
  })

  it("allows HTTPS and loopback HTTP, rejects remote plaintext HTTP", () => {
    expect(canSendCredentials("https://api.venice.ai/api/v1")).toBe(true)
    expect(canSendCredentials("http://localhost:8080/v1")).toBe(true)
    expect(canSendCredentials("http://sub.localhost:8080/v1")).toBe(true)
    expect(canSendCredentials("http://127.0.0.1:4000/v1")).toBe(true)
    expect(canSendCredentials("http://[::1]:4000/v1")).toBe(true)
    expect(canSendCredentials("http://api.venice.ai/api/v1")).toBe(false)
    expect(canSendCredentials("http://10.0.0.5:8080/v1")).toBe(false)
  })
})

describe("fetchRateLimits", () => {
  it("sends Bearer header and parses a valid rate limits payload", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      expect(url).toBe("https://api.venice.ai/api/v1/api_keys/rate_limits")
      expect(init?.redirect).toBe("manual")
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe("Bearer test-key-123")
      expect(headers.accept).toBe("application/json")
      return Response.json({
        data: {
          accessPermitted: true,
          apiTier: { id: "paid", isCharged: true },
          balances: { USD: 14.5, DIEM: 3.25, BUNDLED_CREDITS: 10 },
          keyExpiration: null,
          nextEpochBegins: "2026-12-24T00:00:00.000Z",
          rateLimits: [],
        },
      })
    })

    const res = await fetchRateLimits({ apiKey: "test-key-123", fetchImpl })
    expect(res).toEqual({
      ok: true,
      data: {
        accessPermitted: true,
        apiTier: { id: "paid", isCharged: true },
        balances: { USD: 14.5, DIEM: 3.25, BUNDLED_CREDITS: 10 },
        keyExpiration: null,
        nextEpochBegins: "2026-12-24T00:00:00.000Z",
      },
    })
  })

  it("refuses to send the API key over non-loopback HTTP", async () => {
    const fetchImpl = vi.fn<FetchLike>()
    const res = await fetchRateLimits({
      apiKey: "secret-key",
      baseUrl: "http://evil.example.com/api/v1",
      fetchImpl,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.networkError).toBe(true)
    }
  })

  it("rejects redirects instead of forwarding credentials", async () => {
    const fetchImpl = vi.fn<FetchLike>(
      async () => new Response(null, { status: 302 }),
    )
    const res = await fetchRateLimits({ apiKey: "secret-key", fetchImpl })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.status).toBe(302)
    }
  })

  it("returns HTTP status on 401 and 402", async () => {
    const fetch401 = vi.fn<FetchLike>(
      async () => new Response("Unauthorized", { status: 401 }),
    )
    expect(await fetchRateLimits({ apiKey: "bad", fetchImpl: fetch401 })).toEqual(
      { ok: false, status: 401 },
    )

    const fetch402 = vi.fn<FetchLike>(
      async () => new Response("Payment Required", { status: 402 }),
    )
    expect(await fetchRateLimits({ apiKey: "dry", fetchImpl: fetch402 })).toEqual(
      { ok: false, status: 402 },
    )
  })

  it("reports unexpected shape on non-JSON or missing fields", async () => {
    const badJson = vi.fn<FetchLike>(
      async () => new Response("<html>error</html>", { status: 200 }),
    )
    expect(await fetchRateLimits({ apiKey: "k", fetchImpl: badJson })).toEqual({
      ok: false,
      status: 200,
      detail: UNEXPECTED_RESPONSE_SHAPE,
    })

    expect(parseRateLimitsResponse({ data: { balances: {} } })).toBeUndefined()
  })
})

describe("fetchVeniceModels", () => {
  it("fetches GET /models?type=text and tolerates malformed entries", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      expect(url).toBe("https://api.venice.ai/api/v1/models?type=text")
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBeUndefined()
      return Response.json({
        data: [
          null,
          { id: "" },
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
                input: { usd: 0.5, diem: 0.5 },
                output: { usd: 2.0, diem: 2.0 },
              },
            },
          },
        ],
      })
    })

    const res = await fetchVeniceModels({ fetchImpl })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.models).toHaveLength(1)
      expect(res.models[0]?.id).toBe("zai-org-glm-5-3")
      expect(res.models[0]?.model_spec?.betaModel).toBeNull()
    }
  })

  it("rejects non-array data payload", () => {
    expect(parseModelsResponse({ data: "invalid" })).toBeUndefined()
  })
})
