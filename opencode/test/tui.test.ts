import type { Context } from "@opencode/plugin/tui/context"
import { describe, expect, it, vi } from "vitest"
import { isNonVeniceSession, type SidebarState } from "../src/balance-view.jsx"
import { createVeniceTuiPlugin } from "../src/tui.jsx"

describe("Venice OpenCode v2 TUI plugin", () => {
  it("loads balance via RPC, registers sidebar slot & <leader>v refresh, and reacts to events", async () => {
    const state: SidebarState = { balance: null, fetching: false }
    const dataListeners = new Map<string, Array<(event: any) => void>>()
    const rpcListeners = new Map<string, Array<(event: any) => void>>()
    const slots: Array<any> = []
    const keymapCommands: Array<any> = []

    const getBalance = vi.fn(async (input: { force?: boolean }) => ({
      status: "ok",
      usd: input.force ? 8.25 : 9.0,
      diem: 3.5,
      bundledCredits: null,
      accessPermitted: true,
      nextEpochBegins: "2026-12-24T00:00:00.000Z",
      keyExpiration: null,
      updatedAt: 1000,
    }))

    const context = {
      options: {},
      location: { directory: "/tmp/project" },
      storage: {
        memory: () => [
          state,
          (mutate: (draft: SidebarState) => void) => mutate(state),
        ],
      },
      client: {
        rpc: () => ({
          getBalance,
          events: {
            on: (name: string, handler: (event: any) => void) => {
              const list = rpcListeners.get(name) ?? []
              list.push(handler)
              rpcListeners.set(name, list)
              return () => {
                const idx = list.indexOf(handler)
                if (idx !== -1) list.splice(idx, 1)
              }
            },
          },
        }),
      },
      data: {
        location: { default: () => ({ directory: "/tmp/project" }) },
        session: {
          get: (sessionID: string) =>
            sessionID === "venice-session"
              ? { model: { providerID: "venice", id: "zai-org-glm-5-3" } }
              : { model: { providerID: "openai", id: "gpt-5" } },
        },
        on: (type: string, handler: (event: any) => void) => {
          const list = dataListeners.get(type) ?? []
          list.push(handler)
          dataListeners.set(type, list)
          return () => {
            const idx = list.indexOf(handler)
            if (idx !== -1) list.splice(idx, 1)
          }
        },
      },
      keymap: {
        layer: (factory: () => { commands?: readonly any[] }) => {
          const layer = factory()
          if (layer.commands) keymapCommands.push(...layer.commands)
        },
      },
      ui: {
        slot: (claim: any) => {
          slots.push(claim)
          return () => {}
        },
      },
    } as unknown as Context

    const plugin = createVeniceTuiPlugin({ disableHeartbeat: true })
    const cleanup = await plugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(getBalance).toHaveBeenCalledWith(
      { force: false },
      { location: { directory: "/tmp/project" } },
    )
    expect(state.balance?.usd).toBe(9.0)
    expect(state.balance?.diem).toBe(3.5)
    expect(state.fetching).toBe(false)

    // Sidebar and app slots registered
    expect(slots.some((s) => s.append === "sidebar.content")).toBe(true)
    const appSlot = slots.find((s) => s.append === "app")
    expect(appSlot).toBeDefined()
    appSlot.render({})

    // <leader>v refresh command triggers forced refresh
    const refreshCmd = keymapCommands.find(
      (cmd) => cmd.id === "venice.balance.refresh",
    )
    expect(refreshCmd?.bind).toBe("<leader>v")
    refreshCmd.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.balance?.usd).toBe(8.25)

    // RPC balanceUpdated event updates state reactively without extra RPC call
    const balanceHandler = rpcListeners.get("balanceUpdated")![0]!
    balanceHandler({
      data: {
        status: "low",
        usd: 0.4,
        diem: 0,
        bundledCredits: null,
        accessPermitted: true,
        nextEpochBegins: null,
        keyExpiration: null,
        updatedAt: 2000,
      },
    })
    expect(state.balance?.status).toBe("low")
    expect(state.balance?.usd).toBe(0.4)

    // Non-Venice session detection hides sidebar widget for other providers
    expect(isNonVeniceSession({ model: { providerID: "openai" } })).toBe(true)
    expect(isNonVeniceSession({ model: { providerID: "venice" } })).toBe(false)
    expect(isNonVeniceSession(undefined)).toBe(false)

    await cleanup?.()
  })
})
