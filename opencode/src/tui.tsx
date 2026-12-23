/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { BalanceView, type SidebarState } from "./balance-view.jsx"
import { parseBalanceSnapshot } from "./balance.js"
import { VeniceRpc } from "./rpc.js"
import { VENICE_INTEGRATION_ID, VENICE_PROVIDER_ID } from "./venice.js"

const DEFAULT_REFRESH_INTERVAL_MS = 60_000
const MIN_REFRESH_INTERVAL_MS = 10_000
const REFRESH_COMMAND_ID = "venice.balance.refresh"

export interface VeniceTuiDependencies {
  readonly disableHeartbeat?: boolean
}

function resolveRefreshIntervalMs(
  options: Readonly<Record<string, unknown>> | undefined,
): number {
  const raw = options?.balanceRefreshIntervalMs
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(MIN_REFRESH_INTERVAL_MS, Math.floor(raw))
  }
  return DEFAULT_REFRESH_INTERVAL_MS
}

export function createVeniceTuiPlugin(deps: VeniceTuiDependencies = {}) {
  return Plugin.define({
    id: "venice.tui",
    setup(context: Context) {
      const [state, updateState] = context.storage.memory<SidebarState>(
        "balance",
        {
          initial: {
            balance: null,
            fetching: false,
          },
        },
      )

      const rpc = context.client.rpc(VeniceRpc)
      const refreshIntervalMs = resolveRefreshIntervalMs(context.options)
      let disposed = false

      const locationOptions = () => {
        const location = context.location ?? context.data.location.default()
        return location ? { location } : undefined
      }

      const refresh = async (force = false): Promise<void> => {
        if (disposed) return
        updateState((draft) => {
          draft.fetching = true
        })
        try {
          const result = await rpc.getBalance({ force }, locationOptions())
          const snapshot = parseBalanceSnapshot(result)
          if (!disposed && snapshot) {
            updateState((draft) => {
              draft.balance = snapshot
            })
          }
        } catch (error) {
          if (!disposed) {
            const message =
              error instanceof Error ? error.message : "RPC unavailable"
            updateState((draft) => {
              draft.balance = {
                status: "error",
                usd: null,
                diem: null,
                bundledCredits: null,
                accessPermitted: null,
                nextEpochBegins: null,
                keyExpiration: null,
                updatedAt: Date.now(),
                error: message,
              }
            })
          }
        } finally {
          if (!disposed) {
            updateState((draft) => {
              draft.fetching = false
            })
          }
        }
      }

      void refresh(false)

      let heartbeat: ReturnType<typeof setInterval> | undefined
      if (!deps.disableHeartbeat) {
        heartbeat = setInterval(() => {
          void refresh(false)
        }, refreshIntervalMs)
        heartbeat.unref?.()
      }

      const disposers: Array<() => void> = [
        rpc.events.on("balanceUpdated", (event) => {
          const snapshot = parseBalanceSnapshot(event.data)
          if (!disposed && snapshot) {
            updateState((draft) => {
              draft.balance = snapshot
            })
          }
        }),
        context.data.on("session.created", (event) => {
          if (event.data.model?.providerID === VENICE_PROVIDER_ID) {
            void refresh(false)
          }
        }),
        context.data.on("session.model.selected", (event) => {
          if (event.data.model.providerID === VENICE_PROVIDER_ID) {
            void refresh(false)
          }
        }),
        context.data.on("session.execution.succeeded", (event) => {
          const session = context.data.session.get(event.data.sessionID)
          if (
            !session?.model ||
            session.model.providerID === VENICE_PROVIDER_ID
          ) {
            void refresh(true)
          }
        }),
        context.data.on("session.execution.failed", (event) => {
          const session = context.data.session.get(event.data.sessionID)
          if (
            !session?.model ||
            session.model.providerID === VENICE_PROVIDER_ID
          ) {
            void refresh(true)
          }
        }),
        context.data.on("credential.switched", (event) => {
          if (event.data.integrationID === VENICE_INTEGRATION_ID) {
            void refresh(true)
          }
        }),
        context.data.on("credential.updated", (event) => {
          if (event.data.integrationID === VENICE_INTEGRATION_ID) {
            void refresh(true)
          }
        }),
        context.data.on("integration.updated", () => {
          void refresh(false)
        }),
      ]

      disposers.push(
        context.ui.slot({
          append: "sidebar.content",
          render: (input) => (
            <BalanceView
              context={context}
              sessionID={input.sessionID}
              state={state}
            />
          ),
        }),
      )

      disposers.push(
        context.ui.slot({
          append: "app",
          render: () => {
            context.keymap.layer(() => ({
              mode: "global",
              commands: [
                {
                  id: REFRESH_COMMAND_ID,
                  title: "Refresh Venice Balance",
                  description:
                    "Refresh the Venice USD and DIEM balance in the sidebar",
                  group: "Venice",
                  palette: true,
                  bind: "<leader>v",
                  run() {
                    void refresh(true)
                  },
                },
              ],
              bindings: [REFRESH_COMMAND_ID],
            }))
            return null
          },
        }),
      )

      return () => {
        disposed = true
        if (heartbeat) clearInterval(heartbeat)
        for (const dispose of disposers) {
          dispose()
        }
      }
    },
  })
}

export default createVeniceTuiPlugin()
