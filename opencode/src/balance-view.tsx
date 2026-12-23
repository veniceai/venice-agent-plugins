/** @jsxImportSource @opentui/solid */
import { For, Show, createMemo } from "solid-js"
import type { Context } from "@opencode/plugin/tui/context"
import {
  type BalanceSnapshot,
  type Tone,
  describeSidebarBalance,
} from "./balance.js"
import { VENICE_PROVIDER_ID } from "./venice.js"

export interface SidebarState {
  balance: BalanceSnapshot | null
  fetching: boolean
}

export function isNonVeniceSession(
  session: { readonly model?: { readonly providerID?: string } } | undefined,
): boolean {
  const providerID = session?.model?.providerID
  return providerID !== undefined && providerID !== VENICE_PROVIDER_ID
}

function toneColor(tone: Tone, theme: Context["theme"]) {
  switch (tone) {
    case "success":
      return theme.text.feedback.success.base
    case "warning":
      return theme.text.feedback.warning.base
    case "error":
      return theme.text.feedback.error.base
    case "muted":
      return theme.text.muted
  }
}

export function BalanceView(props: {
  readonly context: Context
  readonly sessionID: string
  readonly state: SidebarState
}) {
  const hidden = createMemo(() => {
    const session = props.context.data.session.get(props.sessionID)
    if (isNonVeniceSession(session)) return true
    const currentModel = props.context.ui.model.current()
    if (
      !session?.model &&
      currentModel &&
      currentModel.providerID !== VENICE_PROVIDER_ID
    ) {
      return true
    }
    return false
  })

  const presentation = createMemo(() =>
    hidden()
      ? null
      : describeSidebarBalance(props.state.balance, props.state.fetching),
  )

  return (
    <Show when={presentation()}>
      {(view) => {
        const theme = props.context.theme
        const accent = () => toneColor(view().tone, theme)
        return (
          <box flexDirection="column">
            <text fg={theme.text.base}>
              <b>Venice Balance</b>
            </text>
            <For each={view().lines}>
              {(line, index) => (
                <text fg={index() === 0 ? accent() : theme.text.muted}>
                  {index() === 0 ? `◈ ${line}` : `  ${line}`}
                </text>
              )}
            </For>
          </box>
        )
      }}
    </Show>
  )
}
