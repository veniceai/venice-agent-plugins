# @veniceai/opencode-plugin

Official [Venice AI](https://docs.venice.ai) plugin for [OpenCode](https://opencode.ai) v2 (`@opencode/plugin`).

OpenCode ships a built-in Venice provider backed by the static `models.dev` catalog. This plugin replaces that static list with Venice's live model catalog, validates your API key during sign-in, turns off Venice's default system prompt, explains 401 and 402 errors clearly, and displays your USD and DIEM balances in the OpenCode TUI sidebar without requiring an admin API key.

## Features

- **Validated sign-in:** `/connect` (or `opencode auth login venice`) asks for your Venice API key once and verifies it with `GET /api_keys/rate_limits` before saving, so an invalid or non-inference key fails at sign-in instead of on your first prompt. Setting `VENICE_API_KEY` in the environment continues to work as well.
- **Live model catalog:** Fetches `GET /models?type=text` live and maps context windows, output limits, pricing (including long-context extended tiers), multimodal capabilities, and reasoning-effort variants. Automatically skips offline, deprecated, and E2EE models (E2EE models reject tool calling).
- **Venice system prompt off by default:** Sets `include_venice_system_prompt: false` on Venice requests so OpenCode's own agent instructions are not combined with Venice's default chat system prompt.
- **Actionable 401 and 402 errors:**
  - **HTTP 402** explains that your account is out of credit or the key hit its spend limit, with a direct link to [venice.ai/settings/api](https://venice.ai/settings/api), without marking your sign-in as expired.
  - **HTTP 401** explains that Venice rejected the API key without exposing the key and flags the connection for re-authentication.
- **TUI sidebar USD & DIEM balance:** Shows your current DIEM and USD balances (and bundled credits when present) in the OpenCode session sidebar using `GET /api_keys/rate_limits`, which works with any valid inference key — no Admin API key needed. Press `<leader>v` (or run **Refresh Venice Balance** from the command palette) to refresh on demand.

## Requirements

- OpenCode v2 (`@opencode/plugin` >= 2.6.0)
- A Venice AI account and API key from [venice.ai/settings/api](https://venice.ai/settings/api)

## Installation

### From npm (once published)

```bash
opencode plugin add @veniceai/opencode-plugin
```

Or add it to your `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@veniceai/opencode-plugin"]
}
```

### From a local checkout

Build the package first, then point OpenCode at the built `opencode/` directory:

```bash
cd opencode
pnpm install
pnpm build
```

Then register it in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/venice-agent-plugins/opencode"]
}
```

OpenCode loads both the server entrypoint (`.`) and the TUI sidebar entrypoint (`./tui`) automatically from a single plugin entry.

## Sign-in

Run `/connect` inside OpenCode (or `opencode auth login venice` in your terminal), choose **Venice**, and paste an API key from [venice.ai/settings/api](https://venice.ai/settings/api).

The plugin calls `GET /api_keys/rate_limits` before storing the key:

- If Venice returns HTTP 401 or `accessPermitted: false`, sign-in stops with an explanation and nothing is saved.
- If validation succeeds, OpenCode stores the key in its credential store, loads the live Venice text model catalog, and populates the sidebar balance.

You can also authenticate via the `VENICE_API_KEY` environment variable without running `/connect`.

## Configuration

All options are optional and can be passed via the object form in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@veniceai/opencode-plugin",
      "options": {
        "baseURL": "https://api.venice.ai/api/v1",
        "includeVeniceSystemPrompt": false,
        "modelsRefreshIntervalMs": 300000,
        "balanceRefreshIntervalMs": 60000
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `baseURL` | `https://api.venice.ai/api/v1` | Venice API base URL. Credentials are sent only over HTTPS or loopback HTTP (`localhost`, `127.0.0.1`, `::1`). |
| `includeVeniceSystemPrompt` | `false` | Whether to include Venice's default system prompt (`venice_parameters.include_venice_system_prompt`). |
| `modelsRefreshIntervalMs` | `300000` (5 min) | Background refresh interval for `GET /models?type=text` (minimum `10000`). |
| `balanceRefreshIntervalMs` | `60000` (1 min) | Sidebar balance heartbeat interval in the TUI (minimum `10000`). |
| `balanceCacheTtlMs` | `30000` (30 sec) | Server-side cache TTL for non-forced balance RPC reads. |

## TUI Sidebar & Keybinding

The sidebar section **Venice Balance** appears automatically in Venice sessions and hides itself when a session uses another provider. Open or close the sidebar with `<leader>b`.

| Key | Command | Action |
| --- | --- | --- |
| `<leader>v` | `venice.balance.refresh` | Refresh USD and DIEM balance immediately |

## Privacy and Network Access

- Prompts, tool definitions, tool results, and your Venice API key are sent to `https://api.venice.ai/api/v1` (or your configured `baseURL`).
- Venice's catalog includes both private models (served on Venice infrastructure) and anonymized models (proxied upstream by Venice). See the [Venice documentation](https://docs.venice.ai) for model privacy details.
- The server plugin calls `GET /models?type=text` to keep the model list current and `GET /api_keys/rate_limits` to validate keys at sign-in and report USD/DIEM balances to the TUI over OpenCode's local RPC channel.
- API keys are never logged, echoed in error messages, or forwarded across redirects or remote plaintext HTTP URLs. No telemetry is collected.

## Development

```bash
cd opencode
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

All automated tests mock network requests and require no API key.

## Acknowledgments

This official plugin builds on the ideas and developer-experience lessons pioneered by two community OpenCode plugins:

- **[Tomahawkd](https://github.com/Tomahawkd)** — author of [`opencode-venice-auth`](https://github.com/Tomahawkd/opencode-venice-auth), which introduced sign-in validation against `GET /api_keys/rate_limits`, live model discovery from `GET /models?type=text` with E2EE/deprecated filtering, and distinguishing HTTP 402 balance/spend-limit errors from HTTP 401 auth errors.
- **[jcyamo](https://codeberg.org/jcyamo)** — author of [`@jcyamo/opencode-venice-balance`](https://codeberg.org/jcyamo/opencode-venice-balance), which pioneered the OpenCode TUI sidebar balance widget, `<leader>v` refresh workflow, and Venice-session visibility behavior.

## License

MIT
