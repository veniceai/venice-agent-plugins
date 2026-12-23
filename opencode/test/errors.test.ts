import { describe, expect, it } from "vitest"
import {
  QUOTA_EXCEEDED_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  formatSignInFailure,
  redactSecret,
  rewriteVeniceErrorResponse,
} from "../src/errors.js"
import { UNEXPECTED_RESPONSE_SHAPE, VENICE_SETTINGS_URL } from "../src/venice.js"

describe("error formatting and redaction", () => {
  it("explains 401 and 402 responses clearly with settings link", async () => {
    const r401 = rewriteVeniceErrorResponse(
      new Response(JSON.stringify({ error: "invalid api key" }), {
        status: 401,
      }),
    )
    expect(r401.kind).toBe("auth")
    expect(r401.response.status).toBe(401)
    const body401 = (await r401.response.json()) as {
      error: { type: string; message: string }
    }
    expect(body401.error.type).toBe("authentication_error")
    expect(body401.error.message).toBe(UNAUTHORIZED_MESSAGE)
    expect(body401.error.message).toContain("401")
    expect(body401.error.message).toContain(VENICE_SETTINGS_URL)

    const r402 = rewriteVeniceErrorResponse(
      new Response(JSON.stringify({ error: "Insufficient balance" }), {
        status: 402,
      }),
    )
    expect(r402.kind).toBe("quota")
    expect(r402.response.status).toBe(402)
    const body402 = (await r402.response.json()) as {
      error: { type: string; code: string; message: string }
    }
    expect(body402.error.code).toBe("insufficient_quota")
    expect(body402.error.message).toBe(QUOTA_EXCEEDED_MESSAGE)
    expect(body402.error.message).toContain("out of credit")
    expect(body402.error.message).toContain("spend limit")
    expect(body402.error.message).toContain(VENICE_SETTINGS_URL)
  })

  it("leaves non-401/402 responses untouched", () => {
    const original = new Response("rate limited", { status: 429 })
    const res = rewriteVeniceErrorResponse(original)
    expect(res.kind).toBe("none")
    expect(res.response).toBe(original)
  })

  it("redacts API keys from sign-in and network failure messages", () => {
    const key = "VENICE-super-secret-token-9999"
    const msg = formatSignInFailure(
      {
        ok: false,
        status: 0,
        networkError: true,
        detail: `failed with Bearer ${key} and ${key}`,
      },
      key,
    )
    expect(msg).not.toContain(key)
    expect(msg).toContain("[REDACTED]")

    expect(
      formatSignInFailure({
        ok: false,
        status: 200,
        detail: UNEXPECTED_RESPONSE_SHAPE,
      }),
    ).toContain("unexpected response")
    expect(formatSignInFailure({ ok: false, status: 401 })).toContain("401")
    expect(formatSignInFailure({ ok: false, status: 402 })).toContain(
      VENICE_SETTINGS_URL,
    )
    expect(formatSignInFailure({ ok: false, status: 503 })).toContain("503")
  })

  it("redacts Bearer tokens and Venice key prefixes standalone", () => {
    expect(redactSecret("Authorization: Bearer abc.123_xyz")).toBe(
      "Authorization: Bearer [REDACTED]",
    )
    expect(redactSecret("Key VENICE-1234567890abcdef failed")).toBe(
      "Key [REDACTED] failed",
    )
  })
})
