import { describe, expect, it } from "vitest"
import {
  filterAndMapVeniceModels,
  isE2eeModel,
  isModelEligible,
  mapVeniceModel,
} from "../src/models.js"
import type { VeniceModel } from "../src/venice.js"

function makeModel(overrides: Partial<VeniceModel> = {}): VeniceModel {
  return {
    id: "qwen-3-7-plus",
    type: "text",
    created: 1735000000,
    model_spec: {
      name: "Qwen 3.7 Plus",
      offline: false,
      betaModel: null,
      deprecation: null,
      availableContextTokens: 262144,
      maxCompletionTokens: 32768,
      capabilities: {
        supportsFunctionCalling: true,
        supportsVision: true,
        supportsAudioInput: true,
        supportsVideoInput: false,
        supportsReasoning: true,
        supportsReasoningEffort: true,
        reasoningEffortOptions: ["high", "low", "medium"],
        defaultReasoningEffort: "medium",
        supportsE2EE: false,
        supportsTeeAttestation: false,
      },
      pricing: {
        input: { usd: 0.5, diem: 0.5 },
        output: { usd: 2.0, diem: 2.0 },
        cache_input: { usd: 0.05, diem: 0.05 },
        cache_write: { usd: 0.625, diem: 0.625 },
        extended: {
          context_token_threshold: 256000,
          input: { usd: 1.5, diem: 1.5 },
          output: { usd: 6.0, diem: 6.0 },
          cache_input: { usd: 0.15, diem: 0.15 },
          cache_write: { usd: 1.875, diem: 1.875 },
        },
      },
    },
    ...overrides,
  }
}

describe("model filtering", () => {
  it("skips offline, deprecated, non-text, and E2EE/TEE models", () => {
    const models: VeniceModel[] = [
      makeModel({ id: "online-model" }),
      makeModel({
        id: "offline-model",
        model_spec: { ...makeModel().model_spec, offline: true },
      }),
      makeModel({
        id: "deprecated-model",
        model_spec: {
          ...makeModel().model_spec,
          deprecation: { date: "2027-01-01T00:00:00.000Z" },
        },
      }),
      makeModel({ id: "e2ee-glm-5-3-p" }),
      makeModel({
        id: "cap-e2ee-model",
        model_spec: {
          ...makeModel().model_spec,
          capabilities: {
            ...makeModel().model_spec?.capabilities,
            supportsE2EE: true,
            supportsFunctionCalling: true,
          },
        },
      }),
      makeModel({
        id: "tee-model",
        model_spec: {
          ...makeModel().model_spec,
          capabilities: {
            ...makeModel().model_spec?.capabilities,
            supportsTeeAttestation: true,
            supportsFunctionCalling: true,
          },
        },
      }),
      makeModel({ id: "flux-image", type: "image" }),
      makeModel({ id: "online-model" }), // duplicate
    ]

    const mapped = filterAndMapVeniceModels(models)
    expect(mapped.map((m) => m.id)).toEqual(["online-model"])
  })

  it("identifies E2EE models regardless of prefix casing", () => {
    expect(isE2eeModel({ id: "E2EE-test-model" })).toBe(true)
    expect(isModelEligible({ id: "E2EE-test-model", type: "text" })).toBe(false)
  })
})

describe("model mapping", () => {
  it("maps limits, capabilities, pricing with extended tier, variants, and system prompt default", () => {
    const mapped = mapVeniceModel(makeModel())

    expect(mapped.providerID).toBe("venice")
    expect(mapped.id).toBe("qwen-3-7-plus")
    expect(mapped.name).toBe("Qwen 3.7 Plus")
    expect(mapped.package).toBe("@opencode/ai/providers/venice")
    expect(mapped.status).toBe("active")
    expect(mapped.limit).toEqual({ context: 262144, output: 32768 })
    expect(mapped.capabilities).toEqual({
      tools: true,
      input: ["text", "image", "audio"],
      output: ["text"],
    })
    expect(mapped.settings).toEqual({
      veniceParameters: { includeVeniceSystemPrompt: false },
    })

    // Pricing includes base tier and extended context tier
    expect(mapped.cost).toHaveLength(2)
    expect(mapped.cost[0]).toEqual({
      input: 0.5,
      output: 2.0,
      cache: { read: 0.05, write: 0.625 },
    })
    expect(mapped.cost[1]).toEqual({
      tier: { type: "context", size: 256000 },
      input: 1.5,
      output: 6.0,
      cache: { read: 0.15, write: 1.875 },
    })

    // Variants sorted in canonical effort order
    expect(mapped.variants.map((v) => v.id)).toEqual(["low", "medium", "high"])
    expect(mapped.experimental?.defaultVariant).toBe("medium")
  })

  it("marks beta models as beta and omits variants when reasoning effort is unsupported", () => {
    const beta = makeModel({
      id: "qwen-4-beta",
      model_spec: {
        name: "Qwen 4 Beta",
        offline: false,
        betaModel: true,
        deprecation: null,
        availableContextTokens: 32000,
        maxCompletionTokens: 64000, // larger than context -> clamped
        capabilities: {
          supportsFunctionCalling: false,
          supportsVision: false,
          supportsReasoning: true,
          supportsReasoningEffort: false,
        },
      },
    })

    const mapped = mapVeniceModel(beta, { includeVeniceSystemPrompt: true })
    expect(mapped.status).toBe("beta")
    expect(mapped.limit).toEqual({ context: 32000, output: 32000 })
    expect(mapped.capabilities.tools).toBe(false)
    expect(mapped.capabilities.input).toEqual(["text"])
    expect(mapped.variants).toEqual([])
    expect(mapped.experimental).toBeUndefined()
    expect(mapped.settings).toEqual({
      veniceParameters: { includeVeniceSystemPrompt: true },
    })
  })
})
