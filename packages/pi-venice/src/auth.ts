import {
  type ApiKeyAuth,
  type ApiKeyCredential,
  type FetchFunction,
  formatUserAgent,
} from "@earendil-works/pi-ai";

export const VENICE_PROVIDER_ID = "venice";
export const VENICE_PROVIDER_NAME = "Venice AI";
export const VENICE_DEFAULT_BASE_URL = "https://api.venice.ai/api/v1";
export const VENICE_API_SETTINGS_URL = "https://venice.ai/settings/api";
export const VENICE_API_KEY_ENV = "VENICE_API_KEY";
export const VENICE_BASE_URL_ENV = "VENICE_BASE_URL";

const KEY_VALIDATION_TIMEOUT_MS = 10_000;

export interface VeniceRateLimitsSummary {
  accessPermitted: true;
  apiTierId?: string;
  balances?: {
    USD?: number;
    DIEM?: number;
    BUNDLED_CREDITS?: number;
  };
}

export interface ValidateVeniceApiKeyOptions {
  baseUrl?: string;
  signal?: AbortSignal;
  fetch?: FetchFunction;
  timeoutMs?: number;
}

export interface CreateVeniceApiKeyAuthOptions {
  baseUrl?: string;
  fetch?: FetchFunction;
}

/** Normalize a Venice API base URL by trimming whitespace and trailing slashes. */
export function normalizeBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  return trimmed && trimmed.length > 0 ? trimmed : VENICE_DEFAULT_BASE_URL;
}

/**
 * Allow transmitting bearer credentials only over HTTPS or to loopback hosts,
 * preventing accidental plaintext API key leaks to remote HTTP endpoints.
 */
export function canSendCredentials(baseUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".localhost") ||
    hostname.startsWith("127.")
  );
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (!text.trim()) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === "string" && record.error.trim().length > 0) {
          return record.error.trim();
        }
        if (
          typeof record.error === "object" &&
          record.error !== null &&
          typeof (record.error as Record<string, unknown>).message === "string"
        ) {
          const message = ((record.error as Record<string, unknown>).message as string).trim();
          if (message.length > 0) return message;
        }
      }
    } catch {
      // Non-JSON error body; fall through to bounded plain text.
    }
    const singleLine = text.replace(/\s+/g, " ").trim();
    return singleLine.length > 200 ? `${singleLine.slice(0, 200)}...` : singleLine;
  } catch {
    return undefined;
  }
}

/**
 * Validate a Venice API key against `GET /api_keys/rate_limits`.
 *
 * Unlike `GET /models`, `/api_keys/rate_limits` verifies authentication for both
 * Inference and Admin keys at zero inference cost and reports `accessPermitted`.
 */
export async function validateVeniceApiKey(
  apiKey: string,
  options: ValidateVeniceApiKeyOptions = {},
): Promise<VeniceRateLimitsSummary> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error("Venice API key cannot be empty.");
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (!canSendCredentials(baseUrl)) {
    throw new Error(
      `Refusing to send Venice API key to insecure endpoint "${baseUrl}". Use HTTPS or a loopback address.`,
    );
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const signal = combineSignals(options.signal, options.timeoutMs ?? KEY_VALIDATION_TIMEOUT_MS);

  const response = await fetchImpl(`${baseUrl}/api_keys/rate_limits`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${trimmedKey}`,
      "User-Agent": formatUserAgent(),
    },
    redirect: "error",
    signal,
  });

  if (response.status === 401) {
    const detail = await readErrorMessage(response);
    throw new Error(
      detail
        ? `Invalid Venice API key (401: ${detail}). Check your key at ${VENICE_API_SETTINGS_URL} and try again.`
        : `Invalid Venice API key (401). Check your key at ${VENICE_API_SETTINGS_URL} and try again.`,
    );
  }

  if (response.status === 403) {
    const detail = await readErrorMessage(response);
    throw new Error(
      detail
        ? `Venice API key was rejected (403: ${detail}).`
        : "Venice API key was rejected (403). Check IP restrictions or key permissions.",
    );
  }

  if (!response.ok) {
    const detail = await readErrorMessage(response);
    throw new Error(
      detail
        ? `Venice API key validation failed (HTTP ${response.status}: ${detail}).`
        : `Venice API key validation failed (HTTP ${response.status}).`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Unexpected response from Venice /api_keys/rate_limits (invalid JSON).");
  }

  const data =
    typeof body === "object" && body !== null && "data" in body
      ? (body as { data?: unknown }).data
      : undefined;

  if (typeof data !== "object" || data === null) {
    throw new Error("Unexpected response from Venice /api_keys/rate_limits (missing data).");
  }

  const record = data as Record<string, unknown>;
  if (typeof record.accessPermitted !== "boolean") {
    throw new Error(
      "Unexpected response from Venice /api_keys/rate_limits (missing accessPermitted).",
    );
  }

  if (!record.accessPermitted) {
    throw new Error(
      `This Venice API key does not currently have inference access (accessPermitted: false). Check key permissions, expiration, or spend limits at ${VENICE_API_SETTINGS_URL}.`,
    );
  }

  const apiTier =
    typeof record.apiTier === "object" && record.apiTier !== null
      ? (record.apiTier as Record<string, unknown>)
      : undefined;
  const rawBalances =
    typeof record.balances === "object" && record.balances !== null
      ? (record.balances as Record<string, unknown>)
      : undefined;

  return {
    accessPermitted: true,
    apiTierId: typeof apiTier?.id === "string" ? apiTier.id : undefined,
    balances: rawBalances
      ? {
          ...(typeof rawBalances.USD === "number" ? { USD: rawBalances.USD } : {}),
          ...(typeof rawBalances.DIEM === "number" ? { DIEM: rawBalances.DIEM } : {}),
          ...(typeof rawBalances.BUNDLED_CREDITS === "number"
            ? { BUNDLED_CREDITS: rawBalances.BUNDLED_CREDITS }
            : {}),
        }
      : undefined,
  };
}

/**
 * Create Pi's native `ApiKeyAuth` for Venice AI:
 * - `/login venice` prompts for the key and validates it against `GET /api_keys/rate_limits`
 * - runtime resolution checks stored credentials first, then `VENICE_API_KEY`
 * - optional `VENICE_BASE_URL` overrides the API endpoint
 */
export function createVeniceApiKeyAuth(options: CreateVeniceApiKeyAuthOptions = {}): ApiKeyAuth {
  return {
    name: "Venice AI API key",
    async login(interaction): Promise<ApiKeyCredential> {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message: "Create or manage your Venice API key:",
        links: [{ label: "Venice API settings", url: VENICE_API_SETTINGS_URL }],
      });

      const entered = await interaction.prompt({
        type: "secret",
        message: "Enter your Venice API key",
        placeholder: "vapi_...",
      });
      interaction.signal.throwIfAborted();

      const key = entered.trim();
      if (!key) {
        throw new Error("Venice API key cannot be empty.");
      }

      interaction.notify({
        type: "progress",
        message: "Validating API key with Venice...",
      });

      const baseUrl = normalizeBaseUrl(
        options.baseUrl ??
          (typeof process !== "undefined" ? process.env[VENICE_BASE_URL_ENV] : undefined),
      );
      await validateVeniceApiKey(key, {
        baseUrl,
        signal: interaction.signal,
        fetch: options.fetch,
      });

      return { type: "api_key", key };
    },
    async resolve({ ctx, credential, signal }) {
      signal.throwIfAborted();
      const rawBaseUrl =
        credential?.env?.[VENICE_BASE_URL_ENV] ?? (await ctx.env(VENICE_BASE_URL_ENV));
      signal.throwIfAborted();
      const baseUrlOverride = rawBaseUrl?.trim() ? normalizeBaseUrl(rawBaseUrl) : undefined;

      const storedKey = credential?.key?.trim();
      if (storedKey) {
        return {
          auth: {
            apiKey: storedKey,
            ...(baseUrlOverride ? { baseUrl: baseUrlOverride } : {}),
          },
          env: credential?.env,
          source: "stored credential",
        };
      }

      const envKey = (await ctx.env(VENICE_API_KEY_ENV))?.trim();
      signal.throwIfAborted();
      if (envKey) {
        return {
          auth: {
            apiKey: envKey,
            ...(baseUrlOverride ? { baseUrl: baseUrlOverride } : {}),
          },
          source: VENICE_API_KEY_ENV,
        };
      }

      return undefined;
    },
  };
}
