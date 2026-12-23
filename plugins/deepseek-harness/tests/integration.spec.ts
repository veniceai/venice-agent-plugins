import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as VenicePlugin from '../src/index.ts'

interface RecordedRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body?: Record<string, unknown>
}

interface MockVeniceServer {
  url: string
  requests: RecordedRequest[]
  setCatalog(data: unknown[]): void
  setChatHandler(handler: (req: RecordedRequest, res: ServerResponse) => void): void
  close(): Promise<void>
}

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

async function startMockVeniceServer(initialCatalog: unknown[]): Promise<MockVeniceServer> {
  let catalogData = initialCatalog
  let chatHandler: (req: RecordedRequest, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write(sseChunk({
      id: 'chatcmpl-default',
      object: 'chat.completion.chunk',
      created: 1797990000,
      model: 'deepseek-v4-1-flash-1017-uncensored',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
    }))
    res.write(sseChunk({
      id: 'chatcmpl-default',
      object: 'chat.completion.chunk',
      created: 1797990000,
      model: 'deepseek-v4-1-flash-1017-uncensored',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }))
    res.write('data: [DONE]\n\n')
    res.end()
  }

  const requests: RecordedRequest[] = []

  const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  const server: Server = createServer((req, res) => {
    void (async () => {
      const rawBody = req.method === 'POST' ? await readBody(req) : ''
      const parsedBody = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined
      const record: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        ...parsedBody === undefined ? {} : { body: parsedBody },
      }
      requests.push(record)

      if (record.method === 'GET' && record.url.startsWith('/api/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: catalogData }))
        return
      }

      if (record.method === 'POST' && record.url === '/api/v1/chat/completions') {
        chatHandler(record, res)
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    })()
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind mock Venice server')
  }

  return {
    url: `http://127.0.0.1:${String(address.port)}/api/v1`,
    requests,
    setCatalog(data: unknown[]) {
      catalogData = data
    },
    setChatHandler(handler) {
      chatHandler = handler
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
    }),
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

async function collectChunks(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  return chunks
}

const cleanup: (() => Promise<void>)[] = []
const originalVeniceKey = process.env['VENICE_API_KEY']

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop()!
    await fn()
  }
  if (originalVeniceKey === undefined) {
    delete process.env['VENICE_API_KEY']
  } else {
    process.env['VENICE_API_KEY'] = originalVeniceKey
  }
})

async function bootHarness(options: {
  baseURL: string
  apiKey?: string
  includeVeniceSystemPrompt?: boolean
}): Promise<{ ctx: Context; disposeVenice: () => Promise<void> }> {
  if (options.apiKey === undefined) {
    delete process.env['VENICE_API_KEY']
  } else {
    process.env['VENICE_API_KEY'] = options.apiKey
  }

  const ctx = new Context()
  cleanup.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, { providers: {} })
  const veniceFiber = await ctx.plugin(VenicePlugin, {
    baseURL: options.baseURL,
    catalogRefreshIntervalMs: 0,
    ...options.includeVeniceSystemPrompt === undefined
      ? {}
      : { includeVeniceSystemPrompt: options.includeVeniceSystemPrompt },
  })
  return {
    ctx,
    disposeVenice: async () => { await veniceFiber.dispose() },
  }
}

describe('DeepSeek Harness Venice plugin integration', () => {
  it('discovers live text tool-capable models without a release and preserves DSH User-Agent', async () => {
    const server = await startMockVeniceServer([
      {
        id: 'venice-future-coder-2027',
        type: 'text',
        model_spec: {
          name: 'Venice Future Coder 2027',
          offline: false,
          deprecation: null,
          availableContextTokens: 512_000,
          maxCompletionTokens: 65_536,
          capabilities: {
            supportsFunctionCalling: true,
            supportsVision: true,
            supportsReasoning: true,
            supportsReasoningEffort: true,
            reasoningEffortOptions: ['none', 'low', 'high'],
            supportsE2EE: false,
          },
        },
      },
      {
        id: 'e2ee-hidden-model',
        type: 'text',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: true },
        },
      },
      {
        id: 'deprecated-hidden-model',
        type: 'text',
        model_spec: {
          offline: false,
          deprecation: { date: '2026-12-30T00:00:00.000Z' },
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      {
        id: 'no-tools-hidden-model',
        type: 'text',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: false, supportsE2EE: false },
        },
      },
    ])
    cleanup.push(() => server.close())

    const { ctx, disposeVenice } = await bootHarness({
      baseURL: server.url,
      apiKey: 'vnc_test_key_catalog_123',
    })

    expect(ctx.llm.listProviders()).toContainEqual({ id: 'venice', name: 'Venice AI' })

    await waitFor(async () => {
      const models = await ctx.llm.listModels('venice')
      return models.some(m => m.id === 'venice-future-coder-2027:include_venice_system_prompt=false')
    })

    const listed = await ctx.llm.listModels('venice')
    expect(listed).toEqual([
      {
        provider: 'venice',
        id: 'venice-future-coder-2027:include_venice_system_prompt=false',
        name: 'Venice Future Coder 2027',
        inputModalities: ['text', 'image'],
      },
    ])

    const catalogReq = server.requests.find(r => r.method === 'GET' && r.url === '/api/v1/models?type=text')
    expect(catalogReq).toBeDefined()
    expect(String(catalogReq?.headers['user-agent'] ?? '')).toMatch(/^deepseek-harness\//)
    expect(catalogReq?.headers['authorization']).toBe('Bearer vnc_test_key_catalog_123')

    await disposeVenice()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('streams a multi-turn tool call + follow-up with verified wire flags, suffix, and DSH User-Agent', async () => {
    const server = await startMockVeniceServer([
      {
        id: 'deepseek-v4-1-flash-1017-uncensored',
        type: 'text',
        model_spec: {
          name: 'DeepSeek V4.1 Flash 1017 Uncensored',
          offline: false,
          deprecation: null,
          availableContextTokens: 1_000_000,
          maxCompletionTokens: 131_072,
          capabilities: {
            supportsFunctionCalling: true,
            supportsVision: true,
            supportsReasoning: true,
            supportsReasoningEffort: true,
            reasoningEffortOptions: ['none', 'low', 'high', 'max'],
            supportsE2EE: false,
          },
        },
      },
      {
        id: 'z-ai-glm-5-3',
        type: 'text',
        model_spec: {
          name: 'GLM 5.3',
          offline: false,
          deprecation: null,
          availableContextTokens: 1_000_000,
          maxCompletionTokens: 131_072,
          capabilities: {
            supportsFunctionCalling: true,
            supportsVision: false,
            supportsReasoning: true,
            supportsReasoningEffort: false,
            supportsE2EE: false,
          },
        },
      },
    ])
    cleanup.push(() => server.close())

    let turn = 0
    server.setChatHandler((_req, res) => {
      turn += 1
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (turn === 1) {
        res.write(sseChunk({
          id: 'chatcmpl-turn-1',
          object: 'chat.completion.chunk',
          created: 1797990001,
          model: 'deepseek-v4-1-flash-1017-uncensored',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              reasoning_content: 'Checking file first.',
              tool_calls: [{
                index: 0,
                id: 'call_read_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"README.md"}' },
              }],
            },
            finish_reason: null,
          }],
        }))
        res.write(sseChunk({
          id: 'chatcmpl-turn-1',
          object: 'chat.completion.chunk',
          created: 1797990001,
          model: 'deepseek-v4-1-flash-1017-uncensored',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
        }))
      } else {
        res.write(sseChunk({
          id: 'chatcmpl-turn-2',
          object: 'chat.completion.chunk',
          created: 1797990002,
          model: 'deepseek-v4-1-flash-1017-uncensored',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Edit verified and tests pass.' }, finish_reason: null }],
        }))
        res.write(sseChunk({
          id: 'chatcmpl-turn-2',
          object: 'chat.completion.chunk',
          created: 1797990002,
          model: 'deepseek-v4-1-flash-1017-uncensored',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 },
        }))
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const { ctx } = await bootHarness({
      baseURL: server.url,
      apiKey: 'vnc_test_stream_key',
    })

    const modelId = 'deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false'
    await waitFor(async () => {
      const models = await ctx.llm.listModels('venice')
      return models.some(m => m.id === modelId)
    })

    const systemMsg = createSystemMessage('Follow DeepSeek Harness repository rules.')
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: 'Inspect README.md and summarize.' }],
      source: { kind: 'user' },
    })
    const tools = [{
      name: 'read_file',
      description: 'Read a file from the workspace',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    }]

    const prepared1 = await ctx.llm.prepareCall({
      provider: 'venice',
      model: modelId,
      reasoningEffort: 'high' as never,
      maxTokens: 2048,
    })
    const turn1Chunks = await collectChunks(prepared1.stream({
      ...prepared1.config,
      messages: [systemMsg, userMsg],
      tools,
      sessionId: 'session-venice-test-1' as never,
    }))

    expect(turn1Chunks.some(c => c.type === 'reasoning-delta')).toBe(true)
    const toolEnd = turn1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    expect(toolEnd).toBeDefined()
    expect(turn1Chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })

    // Verify exact Turn 1 wire payload & headers
    const chatReq1 = server.requests.filter(r => r.url === '/api/v1/chat/completions')[0]
    expect(chatReq1).toBeDefined()
    expect(String(chatReq1?.headers['user-agent'] ?? '')).toMatch(/^deepseek-harness\//)
    expect(chatReq1?.headers['authorization']).toBe('Bearer vnc_test_stream_key')

    const body1 = chatReq1?.body as Record<string, unknown>
    expect(body1['model']).toBe('deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false')
    expect(body1['store']).toBe(false)
    expect(body1['stream']).toBe(true)
    expect(body1['stream_options']).toEqual({ include_usage: true })
    expect(body1['max_completion_tokens']).toBe(2048)
    expect(body1['max_tokens']).toBeUndefined()
    expect(body1['prompt_cache_key']).toBe('session-venice-test-1')
    expect(body1['reasoning_effort']).toBe('high')
    expect(body1['safety_identifier']).toBeUndefined()
    expect(body1['messages']).toEqual([
      { role: 'developer', content: 'Follow DeepSeek Harness repository rules.' },
      { role: 'user', content: [{ type: 'text', text: 'Inspect README.md and summarize.' }] },
    ])
    const sentTools = body1['tools'] as { function: Record<string, unknown> }[]
    expect(sentTools[0]?.function['strict']).toBeUndefined()

    // Turn 2: replay assistant tool call + tool result + follow-up
    const assistantMsg = createAssistantMessage({
      content: [{
        type: 'tool-call',
        id: 'call_read_1' as ToolCallId,
        name: 'read_file',
        arguments: '{"path":"README.md"}',
      }],
      provider: 'venice',
      model: modelId,
    })
    const toolResultMsg = createToolResultMessage({
      callId: 'call_read_1' as ToolCallId,
      content: [{ type: 'text', text: '# Venice Plugin' }],
      isError: false,
    })

    const prepared2 = await ctx.llm.prepareCall({
      provider: 'venice',
      model: modelId,
      reasoningEffort: 'high' as never,
      maxTokens: 2048,
    })
    const turn2Chunks = await collectChunks(prepared2.stream({
      ...prepared2.config,
      messages: [systemMsg, userMsg, assistantMsg, toolResultMsg],
      tools,
      sessionId: 'session-venice-test-1' as never,
    }))

    expect(turn2Chunks.some(c => c.type === 'text-delta' && c.text.includes('Edit verified'))).toBe(true)
    expect(turn2Chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    const chatReq2 = server.requests.filter(r => r.url === '/api/v1/chat/completions')[1]
    const messages2 = (chatReq2?.body?.['messages'] as Record<string, unknown>[]) ?? []
    const replayedAssistant = messages2.find(m => m['role'] === 'assistant')
    expect(replayedAssistant?.['reasoning_content']).toBe('')
    expect(messages2.some(m => m['role'] === 'tool' && m['tool_call_id'] === 'call_read_1')).toBe(true)

    // Verify fixed-budget reasoning model omits reasoning_effort and sends system role
    const fixedModelId = 'z-ai-glm-5-3:include_venice_system_prompt=false'
    const preparedFixed = await ctx.llm.prepareCall({ provider: 'venice', model: fixedModelId, maxTokens: 1024 })
    await collectChunks(preparedFixed.stream({
      ...preparedFixed.config,
      messages: [systemMsg, userMsg],
    }))
    const chatReqFixed = server.requests.filter(r => r.url === '/api/v1/chat/completions')[2]
    expect(chatReqFixed?.body?.['reasoning_effort']).toBeUndefined()
    expect((chatReqFixed?.body?.['messages'] as Record<string, unknown>[])[0]?.['role']).toBe('system')

    // Verify `off` effort sends `reasoning_effort: 'none'` on models whose catalog includes `none`
    const preparedOff = await ctx.llm.prepareCall({
      provider: 'venice',
      model: modelId,
      reasoningEffort: 'off' as never,
      maxTokens: 1024,
    })
    await collectChunks(preparedOff.stream({
      ...preparedOff.config,
      messages: [systemMsg, userMsg],
    }))
    const chatReqOff = server.requests.filter(r => r.url === '/api/v1/chat/completions')[3]
    expect(chatReqOff?.body?.['reasoning_effort']).toBe('none')
  })

  it('produces actionable, secret-safe errors for missing, malformed, and rejected API keys', async () => {
    const server = await startMockVeniceServer([
      {
        id: 'venice-uncensored-1-2',
        type: 'text',
        model_spec: {
          name: 'Venice Uncensored 1.2',
          offline: false,
          availableContextTokens: 128_000,
          maxCompletionTokens: 8_192,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
    ])
    cleanup.push(() => server.close())

    const modelId = 'venice-uncensored-1-2:include_venice_system_prompt=false'

    const helloUser = createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    })

    // 1. Missing key (LlmRuntime surfaces adapter credential throws as terminal error finish chunks)
    {
      const { ctx } = await bootHarness({ baseURL: server.url })
      const prepared = await ctx.llm.prepareCall({ provider: 'venice', model: modelId })
      const chunks = await collectChunks(prepared.stream({
        ...prepared.config,
        messages: [helloUser],
      }))
      const finish = chunks.at(-1)
      expect(finish?.type).toBe('finish')
      if (finish?.type === 'finish' && finish.reason.kind === 'error') {
        expect(finish.reason.failure.code).toBe('MISSING_CREDENTIAL')
        expect(finish.reason.failure.message).toContain('VENICE_API_KEY')
        expect(finish.reason.failure.message).toContain('https://venice.ai/settings/api')
      } else {
        throw new Error('Expected terminal MISSING_CREDENTIAL error finish chunk')
      }
    }

    // 2. Malformed key (illegal header character)
    {
      const badSecret = 'vnc_bad_key\nwith_newline'
      const { ctx } = await bootHarness({ baseURL: server.url, apiKey: badSecret })
      const prepared = await ctx.llm.prepareCall({ provider: 'venice', model: modelId })
      const chunks = await collectChunks(prepared.stream({
        ...prepared.config,
        messages: [helloUser],
      }))
      const finish = chunks.at(-1)
      expect(finish?.type).toBe('finish')
      if (finish?.type === 'finish' && finish.reason.kind === 'error') {
        expect(finish.reason.failure.code).toBe('INVALID_CREDENTIAL')
        expect(finish.reason.failure.message).toContain('VENICE_API_KEY')
        expect(finish.reason.failure.message).toContain('https://venice.ai/settings/api')
        expect(finish.reason.failure.message).not.toContain('vnc_bad_key')
      } else {
        throw new Error('Expected terminal INVALID_CREDENTIAL error finish chunk')
      }
    }

    // 3. Rejected key (HTTP 401 from Venice)
    {
      const rejectedSecret = 'vnc_rejected_secret_token_999'
      server.setChatHandler((_req, res) => {
        res.writeHead(401, {
          'content-type': 'application/json',
          'x-request-id': 'req-venice-401',
        })
        res.end(JSON.stringify({
          error: `Authentication failed for Bearer ${rejectedSecret}`,
        }))
      })
      const { ctx } = await bootHarness({ baseURL: server.url, apiKey: rejectedSecret })
      const prepared = await ctx.llm.prepareCall({ provider: 'venice', model: modelId })
      const chunks = await collectChunks(prepared.stream({
        ...prepared.config,
        messages: [helloUser],
      }))
      const finish = chunks.at(-1)
      expect(finish?.type).toBe('finish')
      if (finish?.type === 'finish' && finish.reason.kind === 'error') {
        expect(finish.reason.failure.code).toBe('AUTH')
        expect(finish.reason.failure.status).toBe(401)
        expect(finish.reason.failure.message).toContain('VENICE_API_KEY')
        expect(finish.reason.failure.message).toContain('https://venice.ai/settings/api')
        expect(finish.reason.failure.message).not.toContain(rejectedSecret)
      } else {
        throw new Error('Expected terminal AUTH error finish chunk')
      }
    }
  })

  it('refreshes models on demand via /venice-refresh when commands service is mounted', async () => {
    const server = await startMockVeniceServer([
      {
        id: 'venice-uncensored-1-2',
        type: 'text',
        model_spec: {
          name: 'Venice Uncensored 1.2',
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
    ])
    cleanup.push(() => server.close())

    let registeredHandler: ((invocation: { signal: AbortSignal }) => Promise<{ kind: string; text: string }>) | undefined

    process.env['VENICE_API_KEY'] = 'vnc_refresh_cmd_key'
    const ctx = new Context()
    cleanup.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { providers: {} })
    // Provide a minimal commands stub matching ctx.commands.register()
    ctx.provide('commands' as never)
    ctx.set('commands' as never, {
      register(def: { name: string; handler: typeof registeredHandler }) {
        if (def.name === 'venice-refresh') {
          registeredHandler = def.handler
        }
        return () => { registeredHandler = undefined }
      },
    } as never)

    await ctx.plugin(VenicePlugin, {
      baseURL: server.url,
      catalogRefreshIntervalMs: 0,
    })

    await waitFor(async () => (await ctx.llm.listModels('venice')).length === 1)
    expect(registeredHandler).toBeDefined()

    // Launch a new model on Venice after boot
    server.setCatalog([
      {
        id: 'venice-uncensored-1-2',
        type: 'text',
        model_spec: {
          name: 'Venice Uncensored 1.2',
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      {
        id: 'venice-newly-launched-model',
        type: 'text',
        model_spec: {
          name: 'Venice Newly Launched',
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
    ])

    const result = await registeredHandler!({ signal: new AbortController().signal })
    expect(result.kind).toBe('success')
    expect(result.text).toContain('2')

    const models = await ctx.llm.listModels('venice')
    expect(models.map(m => m.id)).toContain('venice-newly-launched-model:include_venice_system_prompt=false')
  })
})
