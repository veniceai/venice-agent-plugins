# @veniceai/dsh-venice

English | [中文](README.zh.md)

Official [Venice AI](https://docs.venice.ai) model provider plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

Install one bundle, set `VENICE_API_KEY`, pick a Venice model, and start coding without hand-writing a custom provider configuration or guessing OpenAI-compatibility flags.

## What this plugin provides

- Registers a `venice` OpenAI-compatible `pi-ai` provider route (`https://api.venice.ai/api/v1`, `api: openai-completions`, `apiKeyEnv: VENICE_API_KEY`).
- Discovers models from Venice's live catalog (`GET /models?type=text`), offering available, non-deprecated, non-E2EE text models that support tool calls. New Venice models appear automatically on refresh without requiring a plugin release.
- Turns Venice's default system prompt off via Venice's Model Feature Suffix (`:include_venice_system_prompt=false`), so DeepSeek Harness's own instructions apply unchanged.
- Preserves DeepSeek Harness's `deepseek-harness` `User-Agent` on both inference and catalog requests.
- Applies verified compatibility settings for Venice (`store`, `developer` role for reasoning models, `reasoning_effort`, `stream_options`, `max_completion_tokens`, `prompt_cache_key`, `prompt_cache_retention`, strict-tool opt-out, DeepSeek V4 Flash assistant `reasoning_content` replay, and fixed-budget effort guards; unsupported OpenAI fields such as `safety_identifier` are never sent).
- Produces actionable, secret-safe error messages when `VENICE_API_KEY` is missing, malformed, or rejected by Venice.

## Requirements

- DeepSeek Harness `>=0.3.0-rc.1 <1.0.0` (`dsh` CLI)
- Node.js 22 or newer
- A Venice API key from [venice.ai/settings/api](https://venice.ai/settings/api)

## 1. Install

### From npm (once published)

Install into the profile you use (for example `web` or `headless`):

```sh
dsh plugin --profile web add @veniceai/dsh-venice
```

### From GitHub or a local checkout

Install from a pinned commit in `veniceai/venice-agent-plugins`:

```sh
dsh plugin --profile web add "git+https://github.com/veniceai/venice-agent-plugins.git#<commit-sha>&path:/plugins/deepseek-harness"
```

Because pnpm >= 10 blocks build scripts on git dependencies by default, add `@veniceai/dsh-venice` to `allowBuilds` in `$DSH_HOME/profiles/web/pnpm-workspace.yaml` when prompted and re-run the `add` command:

```yaml
allowBuilds:
  '@veniceai/dsh-venice': true
```

Or install from a local checkout:

```sh
dsh plugin --profile web add ./plugins/deepseek-harness
```

Verify that the bundle layer is composed cleanly:

```sh
dsh --profile web --dump-config | grep -A 3 llm-venice
```

## 2. Set your Venice API key

Create a key at [https://venice.ai/settings/api](https://venice.ai/settings/api), then either export it in your shell or add it to `$DSH_HOME/.env`:

```sh
export VENICE_API_KEY="your-venice-api-key"
```

Or persist it in `$DSH_HOME/.env`:

```dotenv
VENICE_API_KEY=your-venice-api-key
```

You can also store `VENICE_API_KEY` in DeepSeek Harness's credential store (`$DSH_HOME/.credentials.yaml`). Never place the raw API key inside `cordis.patch.yml`.

## 3. Choose a model

Popular coding models on Venice appear at the top of the model picker, followed by all other eligible live models from `GET /models?type=text`:

| Model | Model ID (Venice system prompt off) |
| --- | --- |
| DeepSeek V4.1 Flash 1017 Uncensored | `deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false` |
| DeepSeek V4.1 Flash Uncensored | `deepseek-v4-1-flash-uncensored:include_venice_system_prompt=false` |
| GLM 5.3 Flash Uncensored | `glm-5-3-flash-uncensored:include_venice_system_prompt=false` |
| DeepSeek V4.1 Flash 1214 Unrestricted | `deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false` |
| GLM 5.3 | `z-ai-glm-5-3:include_venice_system_prompt=false` |
| Venice Uncensored 1.2 | `venice-uncensored-1-2:include_venice_system_prompt=false` |

### In the Web UI

1. Start DeepSeek Harness:

   ```sh
   dsh --profile web
   ```

2. Open the model selector in the composer, choose **Venice AI**, and pick any listed model.
3. Run `/venice-refresh` inside a session at any time to immediately pull newly launched Venice models (the plugin also refreshes in the background every 5 minutes).

### As the default model (CLI / headless)

To make Venice your default provider in a profile (for example `headless`), install the plugin into that profile and set `agent-default-model` in `$DSH_HOME/profiles/headless/cordis.patch.yml`:

```sh
dsh plugin --profile headless add @veniceai/dsh-venice
```

```yaml
# $DSH_HOME/profiles/headless/cordis.patch.yml
- id: agent-default-model
  config:
    provider: venice
    model: deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false
```

## 4. Run your first task

Run a streamed coding task with tool calls in headless mode:

```sh
dsh --profile headless "Create a file named hello.txt containing 'Hello from Venice' and verify its contents with a shell command."
```

To continue the same session with a follow-up turn, pass `--session-id <id>` from the run output:

```sh
dsh --profile headless --session-id <session-id> "Append a second line with today's date and verify the file again."
```

## Configuration

Override defaults for the `llm-venice` row in your profile's `cordis.patch.yml` if needed:

```yaml
- id: llm-venice
  config:
    provider: venice                         # Route ID (default: venice)
    displayName: Venice AI                   # Label in selectors
    apiKeyEnv: VENICE_API_KEY                # Credential reference name
    baseURL: https://api.venice.ai/api/v1    # Venice API endpoint
    includeVeniceSystemPrompt: false         # true omits :include_venice_system_prompt=false
    catalogRefreshIntervalMs: 300000         # Background refresh interval ms (0 disables)
    catalogTimeoutMs: 10000                  # Catalog fetch timeout ms
```

## Privacy and network access

- Prompts, tool schemas, tool outputs, and your `VENICE_API_KEY` are sent to `https://api.venice.ai/api/v1` (or your configured `baseURL`).
- Venice labels each model as `private` or `anonymized` in its catalog; requests to anonymized models are proxied by Venice to their upstream vendor. See [docs.venice.ai](https://docs.venice.ai) for details.
- The plugin fetches `GET {baseURL}/models?type=text` on startup, every 5 minutes by default, and on `/venice-refresh`. It sends `Authorization` only over HTTPS or loopback URLs, refuses redirects on catalog fetches, keeps the catalog in memory only, writes no files, and collects no telemetry.

## Uninstall

```sh
dsh plugin --profile web remove @veniceai/dsh-venice
```

## Development

```sh
cd plugins/deepseek-harness
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```
