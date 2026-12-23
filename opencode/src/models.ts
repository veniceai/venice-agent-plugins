import { Model, Provider } from "@opencode/plugin"
import {
  VENICE_PACKAGE,
  VENICE_PROVIDER_ID,
  type VeniceModel,
  type VeniceModelPricing,
} from "./venice.js"

const DEFAULT_CONTEXT_LIMIT = 128_000
const DEFAULT_OUTPUT_LIMIT = 16_384

const REASONING_EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const

export interface MapModelsOptions {
  readonly includeVeniceSystemPrompt?: boolean
  readonly providerID?: string
}

export function isE2eeModel(model: VeniceModel): boolean {
  if (model.id.toLowerCase().startsWith("e2ee-")) return true
  const caps = model.model_spec?.capabilities
  return (
    caps?.supportsE2EE === true || caps?.supportsTeeAttestation === true
  )
}

export function isModelEligible(model: VeniceModel): boolean {
  if (model.type && model.type !== "text") return false
  const spec = model.model_spec
  if (spec?.offline === true) return false
  if (spec?.deprecation != null) return false
  if (isE2eeModel(model)) return false
  return true
}

function buildCostEntries(
  pricing: VeniceModelPricing | undefined,
): Model.Cost[] {
  if (!pricing?.input || !pricing?.output) return []

  const makeEntry = (
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
    tier?: { readonly type: "context"; readonly size: number },
  ): Model.Cost =>
    ({
      ...(tier ? { tier } : {}),
      input,
      output,
      cache: {
        read: cacheRead,
        write: cacheWrite,
      },
    }) as Model.Cost

  const entries: Model.Cost[] = [
    makeEntry(
      pricing.input.usd,
      pricing.output.usd,
      pricing.cache_input?.usd ?? 0,
      pricing.cache_write?.usd ?? 0,
    ),
  ]

  const ext = pricing.extended
  if (ext && ext.input && ext.output) {
    entries.push(
      makeEntry(
        ext.input.usd,
        ext.output.usd,
        ext.cache_input?.usd ?? pricing.cache_input?.usd ?? 0,
        ext.cache_write?.usd ?? pricing.cache_write?.usd ?? 0,
        { type: "context", size: ext.context_token_threshold },
      ),
    )
  }

  return entries
}

function buildVariants(model: VeniceModel): {
  readonly variants: Model.Variant[]
  readonly defaultVariant?: Model.VariantID
} {
  const caps = model.model_spec?.capabilities
  if (
    caps?.supportsReasoningEffort !== true ||
    !caps.reasoningEffortOptions?.length
  ) {
    return { variants: [] }
  }

  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of caps.reasoningEffortOptions) {
    const value = raw.trim().toLowerCase()
    if (!value || seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }

  normalized.sort((a, b) => {
    const ia = REASONING_EFFORT_ORDER.indexOf(
      a as (typeof REASONING_EFFORT_ORDER)[number],
    )
    const ib = REASONING_EFFORT_ORDER.indexOf(
      b as (typeof REASONING_EFFORT_ORDER)[number],
    )
    if (ia === -1 && ib === -1) return a.localeCompare(b)
    if (ia === -1) return 1
    if (ib === -1) return -1
    return ia - ib
  })

  const variants: Model.Variant[] = normalized.map((effort) => ({
    id: Model.VariantID.make(effort),
    settings: {
      reasoningEffort: effort,
    },
  }))

  const defaultEffort = caps.defaultReasoningEffort?.trim().toLowerCase()
  const defaultVariant =
    defaultEffort && seen.has(defaultEffort)
      ? Model.VariantID.make(defaultEffort)
      : undefined

  return {
    variants,
    ...(defaultVariant ? { defaultVariant } : {}),
  }
}

export function mapVeniceModel(
  model: VeniceModel,
  options: MapModelsOptions = {},
): Model.Info {
  const providerID = Provider.ID.make(options.providerID ?? VENICE_PROVIDER_ID)
  const modelID = Model.ID.make(model.id)
  const spec = model.model_spec
  const caps = spec?.capabilities
  const includeVeniceSystemPrompt = options.includeVeniceSystemPrompt ?? false

  const inputModalities: string[] = ["text"]
  if (caps?.supportsVision === true) inputModalities.push("image")
  if (caps?.supportsAudioInput === true) inputModalities.push("audio")
  if (caps?.supportsVideoInput === true) inputModalities.push("video")

  const { variants, defaultVariant } = buildVariants(model)
  const contextLimit = spec?.availableContextTokens ?? DEFAULT_CONTEXT_LIMIT
  const outputLimit = Math.min(
    spec?.maxCompletionTokens ?? DEFAULT_OUTPUT_LIMIT,
    contextLimit,
  )

  return {
    id: modelID,
    modelID,
    providerID,
    type: "chat",
    name: spec?.name ?? model.id,
    package: VENICE_PACKAGE,
    settings: {
      veniceParameters: {
        includeVeniceSystemPrompt,
      },
    },
    capabilities: {
      tools: caps?.supportsFunctionCalling === true,
      input: inputModalities,
      output: ["text"],
    },
    variants,
    ...(defaultVariant ? { experimental: { defaultVariant } } : {}),
    time: {
      released: model.created ? model.created * 1000 : 0,
    },
    cost: buildCostEntries(spec?.pricing),
    status: spec?.betaModel === true ? "beta" : "active",
    enabled: true,
    limit: {
      context: contextLimit,
      output: outputLimit,
    },
  }
}

export function filterAndMapVeniceModels(
  models: readonly VeniceModel[],
  options: MapModelsOptions = {},
): Model.Info[] {
  const result: Model.Info[] = []
  const seen = new Set<string>()
  for (const model of models) {
    if (seen.has(model.id)) continue
    if (!isModelEligible(model)) continue
    seen.add(model.id)
    result.push(mapVeniceModel(model, options))
  }
  return result
}
