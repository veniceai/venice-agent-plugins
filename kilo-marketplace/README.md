# Venice AI — Kilo Marketplace Assets

Submission assets, verification instructions, and schema validation tests for listing Venice AI in [`Kilo-Org/kilo-marketplace`](https://github.com/Kilo-Org/kilo-marketplace).

## What is included

| Directory | Marketplace resource | Upstream source |
| --- | --- | --- |
| [`mcps/venice/MCP.yaml`](mcps/venice/MCP.yaml) | Venice AI MCP server (`@veniceai/mcp-server`, 45 tools) | [`veniceai/venice-mcp-server`](https://github.com/veniceai/venice-mcp-server) |
| [`skills/`](skills/) | 28 Venice AI API & workflow skills with Kilo `metadata.source` provenance | [`veniceai/skills`](https://github.com/veniceai/skills) |
| [`plugins/@veniceai/opencode-plugin/PLUGIN.yaml`](plugins/@veniceai/opencode-plugin/PLUGIN.yaml) | Official Venice OpenCode-format plugin (`@veniceai/opencode-plugin`, from ENG-2750) | [`veniceai/venice-agent-plugins`](https://github.com/veniceai/venice-agent-plugins) (`opencode/`) |

> **Why the OpenCode plugin works in Kilo:** Kilo's CLI and VS Code extension are forked from OpenCode and load OpenCode-format plugins (`@opencode/plugin` v2) directly.

## Validate locally

From `kilo-marketplace/`:

```bash
pnpm install
pnpm test
```

The test suite enforces the same schema checks as `Kilo-Org/kilo-marketplace`'s generators (`bin/generate-plugins-marketplace.ts`, `bin/generate-mcps-marketplace.ts`, `bin/generate-skill-marketplace.ts`) and `skills-ref`:

- `PLUGIN.yaml` directory-to-`id` match, npm package name and registry specifier validation, allowed plugin categories (`providers`), and absence of `tags`.
- `MCP.yaml` directory-to-`id` match, allowed MCP categories, valid JSON in every install method, declared `parameters` for every `{{PLACEHOLDER}}`, and absence of `tags`.
- `skills/*/SKILL.md` Agent Skills frontmatter rules (`name`, `description` <= 1024 chars, allowed fields only), `metadata.category`, `metadata.source` (`repository`, `path`, `license_path`, `ref`, 40-char `commit` SHA), bundled `LICENSE`, and relative link resolution.

### Refreshing skills from `veniceai/skills`

When `veniceai/skills` changes, re-sync the marketplace copies before opening a PR to `Kilo-Org/kilo-marketplace`:

```bash
# Clones veniceai/skills@main and updates all 28 skills + commit SHA:
pnpm run sync:skills

# Or sync from an existing local checkout:
node scripts/sync-skills.mjs --source /path/to/veniceai-skills --commit <40-char-sha>
```

---

## Testing in Kilo CLI and VS Code Extension

Before submitting the plugin PR to `Kilo-Org/kilo-marketplace`, verify `@veniceai/opencode-plugin` in both **Kilo CLI** and the **Kilo Code VS Code extension** (Kilo's PR template asks which targets were tested).

### Prerequisites

- Node.js 20 or newer
- A Venice INFERENCE API key from [venice.ai/settings/api](https://venice.ai/settings/api) (ideally with a spend limit)
- [Kilo CLI](https://kilo.ai/docs/code-with-ai/platforms/cli) (`npm install -g @kilocode/cli`)
- [Kilo Code for VS Code](https://marketplace.visualstudio.com/items?itemName=kilocode.Kilo-Code) (current release or Pre-Release)
- `@veniceai/opencode-plugin` published on npm (or built locally from `opencode/` and referenced via `file:` in your local `kilo.json` during pre-publish testing; never submit `file:` to the catalog)

### 1. Configure Kilo to load the Venice plugin

Kilo CLI and the VS Code extension share `~/.config/kilo/kilo.json` (global) and `./kilo.json` (project). Add `@veniceai/opencode-plugin` to the `plugin` array:

```json
{
  "plugin": ["@veniceai/opencode-plugin"]
}
```

For pre-publish local testing against a checkout of `veniceai/venice-agent-plugins`:

```json
{
  "plugin": ["file:///absolute/path/to/venice-agent-plugins/opencode"]
}
```

> Verify that the plugin's `package.json` declares its supported Kilo targets (`exports["./server"]` for Kilo server/provider hooks and `exports["./tui"]` for the TUI balance sidebar) as required by [`Kilo-Org/kilo-marketplace/plugins/README.md`](https://github.com/Kilo-Org/kilo-marketplace/blob/main/plugins/README.md#package-requirements).

### 2. Test matrix (run in both Kilo CLI and VS Code extension)

| Check | How to test | Expected result |
| --- | --- | --- |
| **Sign-in (bad key)** | Start `kilo` (or open Kilo Code in VS Code), choose **Venice AI** auth, and enter an invalid key (e.g. `bad-key`). | Fails immediately at sign-in via `GET /api_keys/rate_limits` with a clear 401 message (no key leaked in error text). |
| **Sign-in (valid key)** | Re-run sign-in with your real Venice API key. | Succeeds immediately and stores credentials cleanly. |
| **Live model list** | Open the model picker and compare against `curl -s https://api.venice.ai/api/v1/models?type=text \| jq -r '.data[].id'`. | Shows current online text models directly from Venice's API (not stale `models.dev`), excluding offline, deprecated, and E2EE models. |
| **Tool calls** | Select a tool-capable Venice model (e.g. `venice/z-ai-glm-5-3-flash` or `venice/zai-org-glm-5-2`) and prompt: *"List the files in this directory and read README.md, then summarize it in one sentence."* | Agent invokes file-list/read tools without 422 errors and summarizes the file. |
| **Reasoning** | Select a reasoning-capable Venice model (e.g. `venice/deepseek-v4-pro` or `venice/qwen-3-7-max`), toggle reasoning effort if exposed, and prompt: *"Explain in 3 bullets why binary search needs sorted input."* | Reasoning output renders cleanly and completes without parameter errors. |
| **System prompt default** | Inspect request payload (or use Venice's local debug proxy) or ask the model to follow a strict output format. | `venice_parameters.include_venice_system_prompt` is `false` by default so Venice's chat persona does not override Kilo's system prompt. |
| **402 error message** | Test with an empty-balance or $0 spend-limit key. | Explains out-of-credit / spend limit and links to `https://venice.ai/settings/api`. |
| **TUI balance sidebar (CLI)** | Check the Kilo CLI TUI sidebar while signed in to Venice. | Displays current USD and DIEM balances from `GET /api_keys/rate_limits` without requiring an Admin API key. |
| **MCP server (`venice`)** | Install `mcps/venice/MCP.yaml` in Kilo and call a read-only tool such as `venice_list_models`. | Connects over stdio via `npx -y --ignore-scripts @veniceai/mcp-server@0.3.2` and returns live Venice models. |
| **Skills (`venice-*`)** | Load a skill such as `venice-chat` or `venice-create-image` in Kilo and ask an API/workflow question. | Skill activates cleanly and relative resources (e.g. `venice-text-routing/snapshots/text-routing.json`) resolve from the installed skill directory. |

---

## Submitting to `Kilo-Org/kilo-marketplace`

Submit in **two separate PRs** (or three if splitting MCP and skills), because the MCP server and skills do not need to wait for `@veniceai/opencode-plugin` to be published on npm:

1. **PR 1 — Venice MCP server & Venice skills** (ready now; no dependency on ENG-2750)
2. **PR 2 — Venice plugin (`@veniceai/opencode-plugin`)** (once ENG-2750 is published to npm and tested in Kilo CLI + VS Code)

> **Optional follow-up:** If you later add `skills:` companion references inside `mcps/venice/MCP.yaml`, follow Kilo's [companion release order](https://github.com/Kilo-Org/kilo-marketplace/blob/main/CONTRIBUTING.md#validation-and-publication): merge the skills PR first, wait for Kilo's `Package Skills` workflow to publish `skills-latest/<id>.tar.gz`, and only then add `skills:` to `mcps/venice/MCP.yaml`.

### Step-by-step submission commands

Fork and clone `Kilo-Org/kilo-marketplace`, then copy the assets from this directory:

#### PR 1: MCP server + skills

```bash
git clone https://github.com/<your-fork>/kilo-marketplace.git
cd kilo-marketplace
git checkout -b add-venice-mcp-and-skills

# Copy Venice MCP server and all 28 Venice skills
cp -r /path/to/venice-agent-plugins/kilo-marketplace/mcps/venice mcps/
cp -r /path/to/venice-agent-plugins/kilo-marketplace/skills/venice-* skills/

# Regenerate catalogs and run Kilo's checks (Node 20 + pnpm 9)
cd bin
pnpm install
pnpm exec tsx generate-skill-marketplace.ts
pnpm exec tsx generate-mcps-marketplace.ts
pnpm test
pnpm run typecheck:mcps
cd ..

# Validate every Venice skill with Agent Skills skills-ref (same check as CI)
# pip install git+https://github.com/agentskills/agentskills.git#subdirectory=skills-ref
for d in skills/venice-*/; do
  skills-ref validate "$d"
done

# Verify update-skills.ts refreshes cleanly (required by Kilo's REVIEW.md)
npx tsx bin/update-skills.ts venice-api-overview venice-chat venice-text-routing

git status
```

Commit `mcps/venice/`, `mcps/marketplace.yaml`, `skills/venice-*/`, and `skills/marketplace.yaml`, push to your fork, and open a PR against `Kilo-Org/kilo-marketplace`.

#### PR 2: Venice plugin (after `@veniceai/opencode-plugin` is published on npm)

Confirm the published package name matches `plugins/@veniceai/opencode-plugin/PLUGIN.yaml` (update the directory path, `id`, and `content` if the final npm package name differs), then:

```bash
cd kilo-marketplace
git checkout main && git pull
git checkout -b add-venice-plugin

# Copy the plugin manifest (note the scoped path plugins/@veniceai/opencode-plugin/)
mkdir -p plugins/@veniceai
cp -r /path/to/venice-agent-plugins/kilo-marketplace/plugins/@veniceai/opencode-plugin plugins/@veniceai/

# Regenerate plugins/marketplace.yaml and run Kilo's plugin checks
cd bin
pnpm install
pnpm exec tsx generate-plugins-marketplace.ts
pnpm test
pnpm run typecheck:plugins
cd ..

git diff plugins/marketplace.yaml
```

Commit `plugins/@veniceai/opencode-plugin/PLUGIN.yaml` and the regenerated `plugins/marketplace.yaml`, push, and open a PR to `Kilo-Org/kilo-marketplace` stating:
- What the plugin does and its npm package / source repo URL
- Which Kilo targets were tested (**Kilo CLI** and **Kilo Code VS Code extension**) and what was verified (sign-in, live model list, tool calls, reasoning, TUI balance sidebar)

> **Never edit `plugins/marketplace.yaml`, `mcps/marketplace.yaml`, or `skills/marketplace.yaml` by hand.** Always regenerate them with the scripts in `Kilo-Org/kilo-marketplace/bin/`.
