import { describe, expect, it, vi } from 'vitest'
import {
  applyVeniceSystemPromptSuffix,
  buildFallbackVeniceModels,
  canSendCredentials,
  fetchVeniceCatalog,
  formatVeniceAuthFailure,
  mapVeniceReasoningEfforts,
  MAX_VENICE_CATALOG_BYTES,
  parseVeniceCatalog,
  redactSecret,
  stripVeniceFeatureSuffix,
  VENICE_ROUTE_COMPAT,
  VeniceCatalogError,
  veniceMaxTokensCeiling,
  veniceModelCompat,
} from '../src/index.ts'

describe('compat helpers', () => {
  it('appends include_venice_system_prompt=false unless disabled or already present', () => {
    expect(applyVeniceSystemPromptSuffix('deepseek-v4-1-flash-1017-uncensored', false))
      .toBe('deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false')
    expect(applyVeniceSystemPromptSuffix('deepseek-v4-1-flash-1017-uncensored', true))
      .toBe('deepseek-v4-1-flash-1017-uncensored')
    expect(applyVeniceSystemPromptSuffix('zai-org-glm-5-2:enable_web_search=auto', false))
      .toBe('zai-org-glm-5-2:enable_web_search=auto&include_venice_system_prompt=false')
    expect(applyVeniceSystemPromptSuffix('zai-org-glm-5-2:include_venice_system_prompt=true', false))
      .toBe('zai-org-glm-5-2:include_venice_system_prompt=true')
    expect(stripVeniceFeatureSuffix('zai-org-glm-5-2:include_venice_system_prompt=false'))
      .toBe('zai-org-glm-5-2')
  })

  it('declares verified Venice OpenAI-completions compat flags', () => {
    expect(VENICE_ROUTE_COMPAT).toEqual({
      supportsStore: true,
      supportsDeveloperRole: true,
      supportsReasoningEffort: true,
      supportsUsageInStreaming: true,
      supportsFinishReason: true,
      maxTokensField: 'max_completion_tokens',
      promptCacheKeyMode: 'enabled',
      supportsLongCacheRetention: true,
      supportsStrictMode: false,
      thinkingFormat: 'openai',
    })
  })

  it('maps Venice reasoningEffortOptions without enabling effort on fixed-budget models', () => {
    expect(mapVeniceReasoningEfforts({
      supportsReasoning: true,
      supportsReasoningEffort: true,
      reasoningEffortOptions: ['none', 'low', 'high', 'max'],
    })).toEqual({ off: 'none', low: 'low', high: 'high', max: 'max' })

    expect(mapVeniceReasoningEfforts({
      supportsReasoning: true,
      supportsReasoningEffort: true,
      reasoningEffortOptions: ['low', 'high', 'max'],
    })).toEqual({ low: 'low', high: 'high', max: 'max' })

    expect(mapVeniceReasoningEfforts({
      supportsReasoning: true,
      supportsReasoningEffort: false,
      reasoningEffortOptions: ['low', 'high'],
    })).toBe(false)

    expect(mapVeniceReasoningEfforts({
      supportsReasoning: true,
      supportsReasoningEffort: true,
      reasoningEffortOptions: ['none'],
    })).toBe(false)
  })

  it('applies per-model compat overrides and maxTokens ceilings from venice.kdl', () => {
    expect(veniceModelCompat('deepseek-v4-flash', {
      supportsReasoning: true,
      hasSelectableEfforts: true,
    })).toEqual({ requiresReasoningContentOnAssistantMessages: true })

    expect(veniceModelCompat('deepseek-v4-1-flash-1017-uncensored', {
      supportsReasoning: true,
      hasSelectableEfforts: true,
    })).toEqual({ requiresReasoningContentOnAssistantMessages: true })

    expect(veniceModelCompat('qwen3-235b', {
      supportsReasoning: true,
      hasSelectableEfforts: true,
    })).toEqual({ thinkingFormat: 'qwen' })

    expect(veniceModelCompat('z-ai-glm-5-3', {
      supportsReasoning: true,
      hasSelectableEfforts: false,
    })).toEqual({ supportsReasoningEffort: false })

    expect(veniceMaxTokensCeiling('kimi-k2.7-code', 256_000, 262_144)).toBe(32_768)
    expect(veniceMaxTokensCeiling('weird-model', 128_000, 128_000)).toBe(32_768)
    expect(veniceMaxTokensCeiling('venice-uncensored-1-2', 8_192, 128_000)).toBe(8_192)
  })
})

describe('parseVeniceCatalog', () => {
  const samplePayload = {
    object: 'list',
    data: [
      {
        id: 'brand-new-model-2027',
        type: 'text',
        model_spec: {
          name: 'Brand New Model 2027',
          offline: false,
          deprecation: null,
          privacy: 'private',
          availableContextTokens: 256_000,
          maxCompletionTokens: 32_768,
          capabilities: {
            supportsFunctionCalling: true,
            supportsVision: true,
            supportsReasoning: true,
            supportsReasoningEffort: true,
            reasoningEffortOptions: ['none', 'low', 'medium', 'high'],
            supportsE2EE: false,
          },
        },
      },
      {
        id: 'glm-5-3-flash-uncensored',
        type: 'text',
        model_spec: {
          name: 'GLM 5.3 Flash Uncensored',
          offline: false,
          deprecation: null,
          privacy: 'private',
          availableContextTokens: 1_048_576,
          maxCompletionTokens: 131_072,
          capabilities: {
            supportsFunctionCalling: true,
            supportsVision: true,
            supportsReasoning: true,
            supportsReasoningEffort: true,
            reasoningEffortOptions: ['low', 'high', 'max'],
            supportsE2EE: false,
          },
        },
      },
      {
        id: 'deepseek-v4-1-flash-1017-uncensored',
        type: 'text',
        model_spec: {
          name: 'DeepSeek V4.1 Flash 1017 Uncensored',
          offline: false,
          deprecation: null,
          privacy: 'private',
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
          privacy: 'private',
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
      // Excluded: deprecated via deprecation object
      {
        id: 'deepseek-v4-1-flash-1017',
        type: 'text',
        model_spec: {
          name: 'DeepSeek v4.1 Flash (1017)',
          offline: false,
          deprecation: {
            autoRemap: true,
            date: '2026-12-29T00:00:00.000Z',
            replacementModelId: 'deepseek-v4-1-flash-1214',
          },
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      // Excluded: deprecated boolean
      {
        id: 'old-deprecated-flag',
        type: 'text',
        deprecated: true,
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      // Excluded: offline
      {
        id: 'offline-model',
        type: 'text',
        model_spec: {
          offline: true,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      // Excluded: E2EE via capability flag
      {
        id: 'e2ee-deepseek-v4-1-flash-1017-abliterated',
        type: 'text',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: true },
        },
      },
      // Excluded: E2EE via id prefix even without capability flag
      {
        id: 'e2ee-future-model',
        type: 'text',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: true },
        },
      },
      // Excluded: no tool calling
      {
        id: 'grok-4-20-multi-agent',
        type: 'text',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: false, supportsE2EE: false },
        },
      },
      // Excluded: non-text type
      {
        id: 'krea-2-turbo',
        type: 'image',
        model_spec: {
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
      // Duplicate ID should be ignored
      {
        id: 'brand-new-model-2027',
        type: 'text',
        model_spec: {
          name: 'Duplicate',
          offline: false,
          capabilities: { supportsFunctionCalling: true, supportsE2EE: false },
        },
      },
    ],
  }

  it('keeps only available, non-deprecated, non-E2EE tool-capable text models and prioritizes top DSH models', () => {
    const models = parseVeniceCatalog(samplePayload)
    expect(models.map(m => m.id)).toEqual([
      'deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false',
      'glm-5-3-flash-uncensored:include_venice_system_prompt=false',
      'z-ai-glm-5-3:include_venice_system_prompt=false',
      'brand-new-model-2027:include_venice_system_prompt=false',
    ])

    expect(models[0]).toMatchObject({
      name: 'DeepSeek V4.1 Flash 1017 Uncensored',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text', 'image'],
      reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' },
      compat: { requiresReasoningContentOnAssistantMessages: true },
    })

    expect(models[1]).toMatchObject({
      name: 'GLM 5.3 Flash Uncensored',
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    })
    expect(models[1]?.compat).toBeUndefined()

    expect(models[2]).toMatchObject({
      name: 'GLM 5.3',
      input: ['text'],
      reasoningEfforts: false,
      compat: { supportsReasoningEffort: false },
    })
  })

  it('omits the system-prompt suffix when includeVeniceSystemPrompt is true', () => {
    const models = parseVeniceCatalog(samplePayload, { includeVeniceSystemPrompt: true })
    expect(models.every(m => !m.id.includes('include_venice_system_prompt'))).toBe(true)
  })

  it('builds non-empty fallback models with verified defaults', () => {
    const fallbacks = buildFallbackVeniceModels(false)
    expect(fallbacks.length).toBeGreaterThanOrEqual(5)
    expect(fallbacks[0]?.id).toBe('deepseek-v4-1-flash-1017-uncensored:include_venice_system_prompt=false')
  })
})

describe('fetchVeniceCatalog and error redaction', () => {
  it('only permits credentials over HTTPS or loopback HTTP', () => {
    expect(canSendCredentials('https://api.venice.ai/api/v1')).toBe(true)
    expect(canSendCredentials('http://127.0.0.1:8080/v1')).toBe(true)
    expect(canSendCredentials('http://localhost:3000/v1')).toBe(true)
    expect(canSendCredentials('http://[::1]:3000/v1')).toBe(true)
    expect(canSendCredentials('http://api.venice.ai/api/v1')).toBe(false)
    expect(canSendCredentials('not-a-url')).toBe(false)
  })

  it('sends DSH User-Agent and strips Authorization on plaintext non-loopback HTTP', async () => {
    const seen: { url: string; headers: Headers; redirect?: RequestRedirect }[] = []
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        ...init?.redirect === undefined ? {} : { redirect: init.redirect },
      })
      return new Response(JSON.stringify({
        data: [{
          id: 'venice-uncensored-1-2',
          type: 'text',
          model_spec: { capabilities: { supportsFunctionCalling: true } },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    await fetchVeniceCatalog({
      baseURL: 'https://api.venice.ai/api/v1/',
      apiKey: 'vnc_secret_test_key_12345',
      fetchImpl,
    })
    expect(seen[0]?.url).toBe('https://api.venice.ai/api/v1/models?type=text')
    expect(seen[0]?.headers.get('user-agent')).toMatch(/^deepseek-harness\//)
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer vnc_secret_test_key_12345')
    expect(seen[0]?.redirect).toBe('error')

    await fetchVeniceCatalog({
      baseURL: 'http://insecure.example.com/v1',
      apiKey: 'vnc_secret_test_key_12345',
      fetchImpl,
    })
    expect(seen[1]?.headers.get('authorization')).toBeNull()
  })

  it('returns actionable error on HTTP 401 without exposing the API key', async () => {
    const secret = 'vnc_super_secret_token_987654'
    const fetchImpl: typeof fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: `Invalid Bearer ${secret}` }),
      { status: 401 },
    ))

    await expect(fetchVeniceCatalog({
      baseURL: 'https://api.venice.ai/api/v1',
      apiKey: secret,
      apiKeyEnv: 'VENICE_API_KEY',
      fetchImpl,
    })).rejects.toThrow(VeniceCatalogError)

    try {
      await fetchVeniceCatalog({
        baseURL: 'https://api.venice.ai/api/v1',
        apiKey: secret,
        apiKeyEnv: 'VENICE_API_KEY',
        fetchImpl,
      })
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('VENICE_API_KEY')
      expect(message).toContain('https://venice.ai/settings/api')
      expect(message).toContain('HTTP 401')
      expect(message).not.toContain(secret)
    }
  })

  it('rejects oversized catalog responses', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => new Response('x', {
      status: 200,
      headers: { 'content-length': String(MAX_VENICE_CATALOG_BYTES + 1) },
    }))

    await expect(fetchVeniceCatalog({
      baseURL: 'https://api.venice.ai/api/v1',
      fetchImpl,
    })).rejects.toThrow(/exceeded/)
  })

  it('redacts secrets and Bearer tokens from error messages', () => {
    const secret = 'vnc_live_abc123xyz'
    expect(redactSecret(`Failed with ${secret} and Bearer other_tok_999`, secret))
      .toBe('Failed with [REDACTED] and Bearer [REDACTED]')
    const formatted = formatVeniceAuthFailure('missing', { apiKeyEnv: 'VENICE_API_KEY' })
    expect(formatted).toContain('VENICE_API_KEY')
    expect(formatted).toContain('https://venice.ai/settings/api')
  })
})
