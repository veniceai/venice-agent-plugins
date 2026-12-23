import {
  ACCESS_NOT_PERMITTED_MESSAGE,
  QUOTA_EXCEEDED_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  redactSecret,
} from "./errors.js"
import {
  UNEXPECTED_RESPONSE_SHAPE,
  type RateLimitsData,
  type VeniceApiFailure,
} from "./venice.js"

export type BalanceStatus =
  | "ok"
  | "low"
  | "depleted"
  | "no_key"
  | "invalid_key"
  | "quota_exceeded"
  | "error"

export interface BalanceSnapshot {
  readonly status: BalanceStatus
  readonly usd: number | null
  readonly diem: number | null
  readonly bundledCredits: number | null
  readonly accessPermitted: boolean | null
  readonly nextEpochBegins: string | null
  readonly keyExpiration: string | null
  readonly updatedAt: number
  readonly error?: string
}

const CENTS_PER_DOLLAR = 100
const LOW_BALANCE_THRESHOLD = 1

function toCents(amount: number): number {
  const cents = Math.round(Math.abs(amount) * CENTS_PER_DOLLAR)
  if (cents === 0) return 0
  return amount < 0 ? -cents : cents
}

export function formatUsd(amount: number): string {
  const cents = toCents(amount)
  const sign = cents < 0 ? "-" : ""
  const absolute = Math.abs(cents)
  const dollars = Math.floor(absolute / CENTS_PER_DOLLAR)
  const remainder = String(absolute % CENTS_PER_DOLLAR).padStart(2, "0")
  return `${sign}$${dollars}.${remainder}`
}

export function formatDiem(amount: number): string {
  const rounded = Math.round(amount * 100) / 100
  const normalized = Object.is(rounded, -0) ? 0 : rounded
  return Number.isSafeInteger(normalized)
    ? String(normalized)
    : normalized.toFixed(2)
}

export function noKeySnapshot(now: number = Date.now()): BalanceSnapshot {
  return {
    status: "no_key",
    usd: null,
    diem: null,
    bundledCredits: null,
    accessPermitted: null,
    nextEpochBegins: null,
    keyExpiration: null,
    updatedAt: now,
  }
}

export function snapshotFromRateLimits(
  data: RateLimitsData,
  now: number = Date.now(),
): BalanceSnapshot {
  const usd = data.balances.USD ?? null
  const diem = data.balances.DIEM ?? null
  const bundledCredits = data.balances.BUNDLED_CREDITS ?? null

  if (!data.accessPermitted) {
    return {
      status: "invalid_key",
      usd,
      diem,
      bundledCredits,
      accessPermitted: false,
      nextEpochBegins: data.nextEpochBegins,
      keyExpiration: data.keyExpiration,
      updatedAt: now,
      error: ACCESS_NOT_PERMITTED_MESSAGE,
    }
  }

  const positiveUsd = usd !== null && usd > 0 ? usd : 0
  const positiveDiem = diem !== null && diem > 0 ? diem : 0
  const positiveCredits =
    bundledCredits !== null && bundledCredits > 0 ? bundledCredits : 0
  const totalAvailable = positiveUsd + positiveDiem + positiveCredits

  let status: BalanceStatus = "ok"
  if (totalAvailable <= 0) {
    status = "depleted"
  } else if (totalAvailable < LOW_BALANCE_THRESHOLD) {
    status = "low"
  }

  return {
    status,
    usd,
    diem,
    bundledCredits,
    accessPermitted: true,
    nextEpochBegins: data.nextEpochBegins,
    keyExpiration: data.keyExpiration,
    updatedAt: now,
  }
}

export function snapshotFromFailure(
  failure: VeniceApiFailure,
  now: number = Date.now(),
  secret?: string,
): BalanceSnapshot {
  if (failure.status === 401) {
    return {
      status: "invalid_key",
      usd: null,
      diem: null,
      bundledCredits: null,
      accessPermitted: null,
      nextEpochBegins: null,
      keyExpiration: null,
      updatedAt: now,
      error: UNAUTHORIZED_MESSAGE,
    }
  }
  if (failure.status === 402) {
    return {
      status: "quota_exceeded",
      usd: null,
      diem: null,
      bundledCredits: null,
      accessPermitted: null,
      nextEpochBegins: null,
      keyExpiration: null,
      updatedAt: now,
      error: QUOTA_EXCEEDED_MESSAGE,
    }
  }
  const detail =
    failure.detail === UNEXPECTED_RESPONSE_SHAPE
      ? "Unexpected response from Venice"
      : failure.detail
        ? redactSecret(failure.detail, secret)
        : `HTTP ${failure.status}`

  return {
    status: "error",
    usd: null,
    diem: null,
    bundledCredits: null,
    accessPermitted: null,
    nextEpochBegins: null,
    keyExpiration: null,
    updatedAt: now,
    error: detail,
  }
}

export type Tone = "success" | "warning" | "error" | "muted"

export interface SidebarBalancePresentation {
  readonly tone: Tone
  readonly lines: readonly string[]
}

export function describeSidebarBalance(
  snapshot: BalanceSnapshot | null,
  fetching: boolean,
): SidebarBalancePresentation | null {
  if (!snapshot) {
    return fetching ? { tone: "muted", lines: ["Loading balance..."] } : null
  }

  switch (snapshot.status) {
    case "no_key":
      return {
        tone: "muted",
        lines: ["Not connected — run /connect for Venice"],
      }
    case "invalid_key":
      return {
        tone: "error",
        lines: [
          "API key rejected or lacks inference access",
          "Run /connect to update your Venice key",
        ],
      }
    case "quota_exceeded":
      return {
        tone: "error",
        lines: [
          "Out of credit or key spend limit reached",
          "Top up at venice.ai/settings/api",
        ],
      }
    case "error":
      return {
        tone: "error",
        lines: [
          `Balance unavailable (${snapshot.error ?? "request failed"})`,
          "Press <leader>v to retry",
        ],
      }
    case "ok":
    case "low":
    case "depleted": {
      const lines: string[] = []
      const parts: string[] = []
      if (snapshot.diem !== null) {
        parts.push(`DIEM ${formatDiem(snapshot.diem)}`)
      }
      if (snapshot.usd !== null) {
        parts.push(`USD ${formatUsd(snapshot.usd)}`)
      }
      if (parts.length > 0) {
        lines.push(parts.join(" · "))
      } else {
        lines.push("USD $0.00 · DIEM 0")
      }

      if (snapshot.bundledCredits !== null && snapshot.bundledCredits > 0) {
        lines.push(`Credits ${formatUsd(snapshot.bundledCredits)}`)
      }

      if (snapshot.status === "depleted") {
        lines.push("Out of credit — venice.ai/settings/api")
        return { tone: "error", lines }
      }
      if (snapshot.status === "low") {
        lines.push("Low balance — venice.ai/settings/api")
        return { tone: "warning", lines }
      }
      return { tone: "success", lines }
    }
  }
}

const BALANCE_STATUSES: ReadonlySet<BalanceStatus> = new Set([
  "ok",
  "low",
  "depleted",
  "no_key",
  "invalid_key",
  "quota_exceeded",
  "error",
])

export function parseBalanceSnapshot(
  value: unknown,
): BalanceSnapshot | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined
  }
  const obj = value as Record<string, unknown>
  if (
    typeof obj.status !== "string" ||
    !BALANCE_STATUSES.has(obj.status as BalanceStatus)
  ) {
    return undefined
  }
  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) {
    return undefined
  }
  const usd =
    obj.usd === null || (typeof obj.usd === "number" && Number.isFinite(obj.usd))
      ? obj.usd
      : undefined
  const diem =
    obj.diem === null ||
    (typeof obj.diem === "number" && Number.isFinite(obj.diem))
      ? obj.diem
      : undefined
  const bundledCredits =
    obj.bundledCredits === null ||
    (typeof obj.bundledCredits === "number" &&
      Number.isFinite(obj.bundledCredits))
      ? obj.bundledCredits
      : undefined
  if (usd === undefined || diem === undefined || bundledCredits === undefined) {
    return undefined
  }
  const accessPermitted =
    obj.accessPermitted === null || typeof obj.accessPermitted === "boolean"
      ? obj.accessPermitted
      : null
  const nextEpochBegins =
    typeof obj.nextEpochBegins === "string" ? obj.nextEpochBegins : null
  const keyExpiration =
    typeof obj.keyExpiration === "string" ? obj.keyExpiration : null
  const error = typeof obj.error === "string" ? obj.error : undefined

  return {
    status: obj.status as BalanceStatus,
    usd,
    diem,
    bundledCredits,
    accessPermitted,
    nextEpochBegins,
    keyExpiration,
    updatedAt: obj.updatedAt,
    ...(error !== undefined ? { error } : {}),
  }
}
