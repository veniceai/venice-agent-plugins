# @veniceai/pi-venice

Official [Venice AI](https://venice.ai) provider extension for [Pi Coding Agent](https://pi.dev).

Registers `venice` as a native Pi provider backed by Venice's OpenAI-compatible API (`https://api.venice.ai/api/v1`), with validated API-key sign-in, live model discovery, tested compatibility flags, and Venice's default system prompt turned off.

## Install

```bash
pi install npm:@veniceai/pi-venice
```

Or try it for a single session without adding it to settings:

```bash
pi -e npm:@veniceai/pi-venice
```

For local development from this checkout:

```bash
pi -e ./packages/pi-venice
```

## Authenticate

Sign in interactively inside Pi:

```text
/login venice
```

Create or manage keys at [venice.ai/settings/api](https://venice.ai/settings/api). Before saving the key to `~/.pi/agent/auth.json`, the sign-in flow checks it against `GET /api_keys/rate_limits` (which costs nothing and works with both Inference and Admin keys) and confirms `accessPermitted: true`.

You can also configure credentials via environment variables:

```bash
export VENICE_API_KEY="vapi_..."
# Optional custom endpoint override:
# export VENICE_BASE_URL="https://api.venice.ai/api/v1"
```

Stored credentials from `/login venice` take precedence over `VENICE_API_KEY`. Standard Pi `models.json` overrides under `providers.venice` compose on top of this extension.

## Select a model

Run `/model` and search for `venice` (or run `pi --list-models venice`).

`refreshModels` reads `GET /models?type=text` and filters the live catalog to:

- `type === "text"`
- available (`offline !== true`)
- non-deprecated (`deprecation == null`)
- non-E2EE (`supportsE2EE !== true`)
- tool-capable (`supportsFunctionCalling === true`)

New Venice models appear automatically on catalog refresh (`pi update --models` or opening `/model`) without waiting for an extension release. Pi persists the last successful snapshot for offline startup and falls back to a curated list of current Venice coding models if the first fetch is unavailable.

## Request behavior and compatibility

- **Venice system prompt off by default:** every request sets `venice_parameters.include_venice_system_prompt: false` so Venice's built-in system prompt does not conflict with Pi's coding-agent prompt.
- **Reasoning controls:** maps each model's live `supportsReasoning`, `supportsReasoningEffort`, and `reasoningEffortOptions` onto Pi's `thinkingLevelMap` (including opt-in `xhigh` and `max` levels where supported). Fixed-budget reasoning models omit `reasoning_effort` so they do not 400. Turning thinking off on toggleable reasoning models sends `venice_parameters.disable_thinking: true`.
- **Tested OpenAI-completions flags:** uses `thinkingFormat: "openai"` across all Venice models (including Qwen, since Venice rejects DashScope's top-level `enable_thinking`), `max_completion_tokens`, streaming usage (`stream_options.include_usage: true`), `system` role messages, `prompt_cache_key` from Pi's session ID, and `reasoning_content` replay on assistant turns for DeepSeek V4 / V4.1 reasoning models.
- **Pricing metadata:** maps Venice's per-million USD rates (`input`, `output`, `cache_input`, `cache_write`) and long-context `pricing.extended` thresholds onto Pi's `cost.tiers`.
- **User-Agent preserved:** leaves Pi's default `User-Agent` header (`pi/<version> ...`) intact on chat, catalog, and validation requests.

## Privacy and network access

- Prompts, tool definitions, tool results, and your Venice API key are sent to `https://api.venice.ai/api/v1` (or `VENICE_BASE_URL` / a `models.json` `baseUrl` override). Bearer credentials are transmitted only over HTTPS or to loopback addresses, with redirects disabled on auth and catalog requests.
- `/login venice` calls `GET /api_keys/rate_limits` once to validate the entered key.
- `refreshModels` calls `GET /models?type=text` and stores the parsed model list through Pi's built-in `ModelsStore`.
- Venice's catalog marks each model as `private` or `anonymized`. Requests to anonymized models (such as Claude, GPT, and Gemini via Venice) are forwarded by Venice to the upstream vendor. See [docs.venice.ai](https://docs.venice.ai) for details.
- This package collects no telemetry and has zero runtime dependencies.

## Development

```bash
cd packages/pi-venice
npm install
npm run typecheck
npm test
npm run pack:check
```

All automated tests mock network requests and require no API key.

## Credits

This official extension builds on prior work and lessons from the Pi community:

- [`tunnckoCore/pi-venice`](https://github.com/tunnckoCore/pi-venice) — early npm-published Venice extension for Pi
- [`Soleone/pi-ext`](https://github.com/Soleone/pi-ext) — dynamic Venice catalog fetching and issue [`earendil-works/pi#1174`](https://github.com/earendil-works/pi/issues/1174)
- [`fgrehm/dot-ai`](https://github.com/fgrehm/dot-ai) — disabling Venice's default system prompt for Pi agent sessions
- [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) — Venice compatibility rules (`packages/catalog/src/compat/rules/providers/venice.kdl`)

## License

MIT
