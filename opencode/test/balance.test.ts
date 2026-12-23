import { describe, expect, it } from "vitest"
import {
  describeSidebarBalance,
  formatDiem,
  formatUsd,
  noKeySnapshot,
  snapshotFromFailure,
  snapshotFromRateLimits,
} from "../src/balance.js"

describe("balance formatting", () => {
  it("formats USD amounts to whole cents without negative zero", () => {
    expect(formatUsd(0)).toBe("$0.00")
    expect(formatUsd(-0.001)).toBe("$0.00")
    expect(formatUsd(12.5)).toBe("$12.50")
    expect(formatUsd(-6.75)).toBe("-$6.75")
    expect(formatUsd(0.005)).toBe("$0.01")
  })

  it("formats DIEM cleanly without negative zero", () => {
    expect(formatDiem(0)).toBe("0")
    expect(formatDiem(-0.001)).toBe("0")
    expect(formatDiem(10)).toBe("10")
    expect(formatDiem(3.5)).toBe("3.50")
  })
})

describe("snapshot classification & sidebar presentation", () => {
  it("classifies healthy, low, depleted, and accessPermitted=false balances", () => {
    const healthy = snapshotFromRateLimits(
      {
        accessPermitted: true,
        balances: { USD: 12.34, DIEM: 5.5, BUNDLED_CREDITS: 2 },
        keyExpiration: null,
        nextEpochBegins: "2026-12-24T00:00:00.000Z",
      },
      1000,
    )
    expect(healthy.status).toBe("ok")
    const healthyView = describeSidebarBalance(healthy, false)
    expect(healthyView?.tone).toBe("success")
    expect(healthyView?.lines).toEqual(["DIEM 5.50 · USD $12.34", "Credits $2.00"])

    const low = snapshotFromRateLimits(
      {
        accessPermitted: true,
        balances: { USD: 0.45, DIEM: 0 },
        keyExpiration: null,
        nextEpochBegins: null,
      },
      1000,
    )
    expect(low.status).toBe("low")
    expect(describeSidebarBalance(low, false)?.tone).toBe("warning")

    const depleted = snapshotFromRateLimits(
      {
        accessPermitted: true,
        balances: { USD: 0, DIEM: 0 },
        keyExpiration: null,
        nextEpochBegins: null,
      },
      1000,
    )
    expect(depleted.status).toBe("depleted")
    const depletedView = describeSidebarBalance(depleted, false)
    expect(depletedView?.tone).toBe("error")
    expect(depletedView?.lines.join(" ")).toContain("venice.ai/settings/api")

    const forbidden = snapshotFromRateLimits(
      {
        accessPermitted: false,
        balances: { USD: 100, DIEM: 10 },
        keyExpiration: null,
        nextEpochBegins: null,
      },
      1000,
    )
    expect(forbidden.status).toBe("invalid_key")
  })

  it("maps API failures and disconnected state", () => {
    expect(snapshotFromFailure({ ok: false, status: 401 }, 1000).status).toBe(
      "invalid_key",
    )
    expect(snapshotFromFailure({ ok: false, status: 402 }, 1000).status).toBe(
      "quota_exceeded",
    )
    const err = snapshotFromFailure(
      { ok: false, status: 0, networkError: true, detail: "Bearer secret-abc" },
      1000,
      "secret-abc",
    )
    expect(err.status).toBe("error")
    expect(err.error).not.toContain("secret-abc")

    expect(describeSidebarBalance(null, false)).toBeNull()
    expect(describeSidebarBalance(null, true)?.lines).toEqual([
      "Loading balance...",
    ])
    expect(describeSidebarBalance(noKeySnapshot(1000), false)?.tone).toBe(
      "muted",
    )
  })
})
