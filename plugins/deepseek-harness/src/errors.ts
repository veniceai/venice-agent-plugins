/**
 * Actionable, secret-safe error formatting for missing or invalid Venice API keys.
 */

import { VENICE_API_KEYS_URL } from './compat.ts'

const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi

/**
 * Remove any known secret value and Bearer tokens from diagnostic text before
 * it is surfaced to users or logs.
 */
export function redactSecret(text: string, secret?: string): string {
  let sanitized = text
  if (secret !== undefined && secret.length > 0) {
    sanitized = sanitized.split(secret).join('[REDACTED]')
    const trimmed = secret.trim()
    if (trimmed.length > 0 && trimmed !== secret) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]')
    }
  }
  return sanitized.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
}

export type VeniceAuthFailureKind = 'missing' | 'invalid' | 'rejected'

export interface VeniceAuthFailureContext {
  apiKeyEnv: string
  status?: number
  secret?: string
}

/**
 * Build a clear, actionable authentication error message that never includes
 * the API key value.
 */
export function formatVeniceAuthFailure(
  kind: VeniceAuthFailureKind,
  context: VeniceAuthFailureContext,
): string {
  const { apiKeyEnv, status, secret } = context

  let message: string
  switch (kind) {
    case 'missing':
      message = `Venice API key is not configured. Export ${apiKeyEnv} in your environment or store it in DeepSeek Harness credentials (create a key at ${VENICE_API_KEYS_URL}).`
      break
    case 'invalid':
      message = `The Venice API key in ${apiKeyEnv} is blank or contains unsupported characters. Store only the raw API key without quotes, whitespace, or prefixes (manage keys at ${VENICE_API_KEYS_URL}).`
      break
    case 'rejected': {
      const statusPart = status !== undefined ? ` (HTTP ${String(status)})` : ''
      message = `Venice API rejected the API key from ${apiKeyEnv}${statusPart}. Check that the key is valid and active at ${VENICE_API_KEYS_URL}, and verify your account tier can access the selected model.`
      break
    }
  }

  return redactSecret(message, secret)
}
