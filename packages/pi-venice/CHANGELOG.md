# Changelog

## [0.1.0] - 2026-12-23

- Initial release of the official Venice AI provider extension for Pi Coding Agent.
- Registers `venice` with API-key sign-in validated via `GET /api_keys/rate_limits`.
- Adds dynamic model discovery (`refreshModels`) reading `GET /models?type=text` (available, non-deprecated, non-E2EE tool-capable text models).
- Applies tested Venice OpenAI-completions compatibility flags, disables Venice's default system prompt (`venice_parameters.include_venice_system_prompt: false`), and preserves Pi's `User-Agent`.
