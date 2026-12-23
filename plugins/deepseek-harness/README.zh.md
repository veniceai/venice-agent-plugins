# @veniceai/dsh-venice

[English](README.md) | 中文

[Venice AI](https://docs.venice.ai) 官方 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）模型提供方插件。

安装一个插件包、设置 `VENICE_API_KEY`、选择模型即可开始编码，无需手动编写自定义提供方配置或猜测 OpenAI 兼容性开关。

## 插件功能

- 注册 OpenAI 兼容的 `venice` `pi-ai` 模型路由（`https://api.venice.ai/api/v1`，`api: openai-completions`，`apiKeyEnv: VENICE_API_KEY`）。
- 实时读取 Venice 模型目录（`GET /models?type=text`），仅展示在线、未弃用、非 E2EE 且支持工具调用（`supportsFunctionCalling: true`）的文本模型；Venice 上线新模型后刷新目录即可使用，无需发布新版本插件。
- 默认通过 Venice 模型特性后缀（`:include_venice_system_prompt=false`）关闭 Venice 默认系统提示词，完整保留 DeepSeek Harness 自身的指令。
- 在推理请求和目录请求中均保留 DeepSeek Harness 的 `deepseek-harness` `User-Agent`。
- 应用经验证的 Venice 线协议兼容性开关（`store`、推理模型的 `developer` 角色、`reasoning_effort`、`stream_options`、`max_completion_tokens`、`prompt_cache_key`、`prompt_cache_retention`、关闭工具 `strict`、DeepSeek V4 Flash 助手轮次 `reasoning_content` 回放，以及固定思考预算模型的努力级别保护；不会发送 `safety_identifier` 等 Venice 不支持的字段）。
- 当 `VENICE_API_KEY` 缺失、格式无效或被接口拒绝时，返回明确可操作的错误提示，且绝不泄露密钥内容。

## 环境要求

- DeepSeek Harness `>=0.3.0-rc.1 <1.0.0`（`dsh` CLI）
- Node.js 22 或更高版本
- Venice API 密钥（在 [venice.ai/settings/api](https://venice.ai/settings/api) 创建）

## 1. 安装

### 通过 npm 安装（发布后）

安装到你使用的 profile（例如 `web` 或 `headless`）：

```sh
dsh plugin --profile web add @veniceai/dsh-venice
```

### 通过 GitHub 或本地检出安装

从 `veniceai/venice-agent-plugins` 的固定提交安装：

```sh
dsh plugin --profile web add "git+https://github.com/veniceai/venice-agent-plugins.git#<commit-sha>&path:/plugins/deepseek-harness"
```

由于 pnpm >= 10 默认阻止 git 依赖的构建脚本，按提示将 `@veniceai/dsh-venice` 加入 `$DSH_HOME/profiles/web/pnpm-workspace.yaml` 的 `allowBuilds` 后重新执行 `add`：

```yaml
allowBuilds:
  '@veniceai/dsh-venice': true
```

或从本地目录安装：

```sh
dsh plugin --profile web add ./plugins/deepseek-harness
```

验证插件层已生效：

```sh
dsh --profile web --dump-config | grep -A 3 llm-venice
```

## 2. 配置 Venice API 密钥

前往 [https://venice.ai/settings/api](https://venice.ai/settings/api) 创建密钥，然后在终端导出环境变量或写入 `$DSH_HOME/.env`：

```sh
export VENICE_API_KEY="your-venice-api-key"
```

或持久化到 `$DSH_HOME/.env`：

```dotenv
VENICE_API_KEY=your-venice-api-key
```

也可以将 `VENICE_API_KEY` 保存在 DeepSeek Harness 凭据库（`$DSH_HOME/.credentials.yaml`）中。请勿将明文密钥写入 `cordis.patch.yml`。

## 3. 选择模型

DeepSeek Harness 开发者最常用的 Venice 编码模型会优先显示在列表顶部，其余符合条件的在线模型按目录顺序紧随其后：

| 模型 | 模型 ID（已关闭 Venice 默认系统提示词） |
| --- | --- |
| DeepSeek V4.1 Flash 1017 Uncensored | `deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false` |
| DeepSeek V4.1 Flash Uncensored | `deepseek-v4-1-flash-uncensored:include_venice_system_prompt=false` |
| GLM 5.3 Flash Uncensored | `glm-5-3-flash-uncensored:include_venice_system_prompt=false` |
| DeepSeek V4.1 Flash 1214 Unrestricted | `deepseek-v4-1-flash-1214-unrestricted:include_venice_system_prompt=false` |
| GLM 5.3 | `z-ai-glm-5-3:include_venice_system_prompt=false` |
| Venice Uncensored 1.2 | `venice-uncensored-1-2:include_venice_system_prompt=false` |

### 在 Web 界面中使用

1. 启动 DeepSeek Harness：

   ```sh
   dsh --profile web
   ```

2. 在输入框的模型选择器中选择 **Venice AI** 及任意已列出的模型。
3. 在会话中随时运行 `/venice-refresh` 可立即拉取 Venice 最新上线的模型（插件默认也会每 5 分钟在后台刷新一次目录）。

### 设为默认模型（CLI / headless）

若希望在 `headless` 等 profile 中默认使用 Venice，请先安装插件到对应 profile，然后在 `$DSH_HOME/profiles/headless/cordis.patch.yml` 中配置 `agent-default-model`：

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

## 4. 运行第一个任务

使用无头模式运行包含工具调用的流式编码任务：

```sh
dsh --profile headless "创建一个名为 hello.txt 的文件，写入 'Hello from Venice'，并用命令行验证文件内容。"
```

如需在同一会话中继续追问，使用输出中的会话 ID 传入 `--session-id`：

```sh
dsh --profile headless --session-id <session-id> "在文件中追加一行今天的日期，并再次验证文件内容。"
```

## 配置项

如需覆盖默认配置，可在 profile 的 `cordis.patch.yml` 中编辑 `llm-venice` 项：

```yaml
- id: llm-venice
  config:
    provider: venice                         # 路由 ID（默认：venice）
    displayName: Venice AI                   # 选择器中显示的名称
    apiKeyEnv: VENICE_API_KEY                # 凭据引用名
    baseURL: https://api.venice.ai/api/v1    # Venice API 基础地址
    includeVeniceSystemPrompt: false         # 设为 true 时不附加 :include_venice_system_prompt=false
    catalogRefreshIntervalMs: 300000         # 后台目录刷新间隔（毫秒；0 表示关闭定时刷新）
    catalogTimeoutMs: 10000                  # 目录请求超时时间（毫秒）
```

## 隐私与网络访问说明

- 提示词、工具定义、工具结果与 `VENICE_API_KEY` 会发送到 `https://api.venice.ai/api/v1`（或你配置的 `baseURL`）。
- Venice 目录将模型标记为 `private` 或 `anonymized`；`anonymized` 模型的请求会由 Venice 匿名转发给对应上游厂商。详情请参阅 [docs.venice.ai](https://docs.venice.ai)。
- 插件会在启动时、默认每 5 分钟以及运行 `/venice-refresh` 时请求 `GET {baseURL}/models?type=text`。仅在 HTTPS 或本机回环地址上发送 `Authorization` 请求头，目录请求拒绝重定向，目录数据仅保存在内存中，不写入本地文件，也不收集任何遥测数据。

## 卸载

```sh
dsh plugin --profile web remove @veniceai/dsh-venice
```

## 本地开发与测试

```sh
cd plugins/deepseek-harness
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```
