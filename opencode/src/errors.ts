import {
  UNEXPECTED_RESPONSE_SHAPE,
  VENICE_SETTINGS_URL,
  type VeniceApiFailure,
} from "./venice.js"

export const UNAUTHORIZED_MESSAGE =
  `Venice rejected your API key (HTTP 401). Your key may be invalid, revoked, or expired. ` +
  `Run /connect to enter a valid key from ${VENICE_SETTINGS_URL}.`

export const QUOTA_EXCEEDED_MESSAGE =
  `Venice returned HTTP 402: your account is out of credit or this API key reached its spend limit. ` +
  `Add funds or raise your key spend limit at ${VENICE_SETTINGS_URL}.`

export const ACCESS_NOT_PERMITTED_MESSAGE =
  `This Venice API key is not permitted to use inference endpoints (accessPermitted=false). ` +
  `Check key permissions at ${VENICE_SETTINGS_URL}.`

export function redactSecret(text: string, secret?: string): string {
  let sanitized = text
  if (secret && secret.length > 0) {
    sanitized = sanitized.replaceAll(secret, "[REDACTED]")
  }
  // Redact Bearer tokens and common Venice key shapes so errors never leak credentials.
  sanitized = sanitized.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
  sanitized = sanitized.replace(/\bVENICE-[A-Za-z0-9_-]{8,}/gi, "[REDACTED]")
  return sanitized
}

export function formatSignInFailure(
  failure: VeniceApiFailure,
  secret?: string,
): string {
  if (failure.detail === UNEXPECTED_RESPONSE_SHAPE) {
    return "Venice returned an unexpected response while verifying this API key. Please try again."
  }
  if (failure.status === 401) {
    return `Venice rejected this API key (HTTP 401). Check your key at ${VENICE_SETTINGS_URL}.`
  }
  if (failure.status === 402) {
    return QUOTA_EXCEEDED_MESSAGE
  }
  if (failure.status === 429 || failure.status >= 500) {
    return `Venice could not verify this API key (HTTP ${failure.status}). Please try again shortly.`
  }
  if (failure.networkError) {
    const safeDetail = failure.detail ? `: ${redactSecret(failure.detail, secret)}` : ""
    return `Could not reach Venice to verify this API key${safeDetail}.`
  }
  return `Venice could not verify this API key (HTTP ${failure.status}).`
}

export type RewriteResult =
  | { readonly kind: "none"; readonly response: Response }
  | { readonly kind: "auth"; readonly response: Response }
  | { readonly kind: "quota"; readonly response: Response }

export function rewriteVeniceErrorResponse(response: Response): RewriteResult {
  if (response.status === 401) {
    void response.body?.cancel()
    return {
      kind: "auth",
      response: Response.json(
        {
          error: {
            type: "authentication_error",
            code: "authentication_error",
            message: UNAUTHORIZED_MESSAGE,
          },
        },
        { status: 401 },
      ),
    }
  }

  if (response.status === 402) {
    void response.body?.cancel()
    return {
      kind: "quota",
      response: Response.json(
        {
          error: {
            type: "insufficient_quota",
            code: "insufficient_quota",
            message: QUOTA_EXCEEDED_MESSAGE,
          },
        },
        { status: 402 },
      ),
    }
  }

  return { kind: "none", response }
}
