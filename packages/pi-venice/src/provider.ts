import {
  type ApiStreamOptions,
  type AssistantMessageEventStream,
  type FetchFunction,
  type Model,
  type Provider,
  type ProviderStreams,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type ThinkingLevel,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
  createVeniceApiKeyAuth,
  normalizeBaseUrl,
  VENICE_BASE_URL_ENV,
  VENICE_PROVIDER_ID,
  VENICE_PROVIDER_NAME,
} from "./auth.ts";
import {
  createFallbackModels,
  fetchVeniceCatalog,
  selectDefaultModelId,
  VENICE_CATALOG_TTL_MS,
} from "./catalog.ts";

export interface CreateVeniceProviderOptions {
  baseUrl?: string;
  fetch?: FetchFunction;
  cacheTtlMs?: number;
  now?: () => number;
  api?: ProviderStreams;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Determine whether a `streamSimple` request should emit Venice's explicit
 * `venice_parameters.disable_thinking: true` toggle (matching oh-my-pi's
 * `reasoning-disable-mode "venice-disable-thinking"` rule).
 */
export function shouldDisableVeniceThinking(
  model: Pick<Model<"openai-completions">, "reasoning" | "thinkingLevelMap">,
  reasoning: ThinkingLevel | "off" | undefined,
): boolean {
  if (!model.reasoning) return false;
  if (model.thinkingLevelMap?.off === null) return false;
  return reasoning === undefined || reasoning === "off";
}

/**
 * Inject Venice-specific request defaults into a Chat Completions payload:
 * - Sets `venice_parameters.include_venice_system_prompt: false` by default
 *   so Venice's built-in system prompt does not conflict with Pi's agent prompt.
 * - Sets `venice_parameters.disable_thinking: true` when thinking is explicitly
 *   off on a reasoning model that allows disabling thinking, preserving any
 *   sibling `venice_parameters` fields.
 */
export function applyVenicePayloadDefaults(
  payload: unknown,
  options: { disableThinking: boolean },
): unknown {
  if (!isPlainObject(payload)) return payload;

  const existingVeniceParams = isPlainObject(payload.venice_parameters)
    ? payload.venice_parameters
    : {};

  const veniceParameters: Record<string, unknown> = {
    include_venice_system_prompt: false,
    ...existingVeniceParams,
  };

  const nextPayload: Record<string, unknown> = {
    ...payload,
    venice_parameters: veniceParameters,
  };

  if (options.disableThinking) {
    if (veniceParameters.disable_thinking === undefined) {
      veniceParameters.disable_thinking = true;
    }
    delete nextPayload.reasoning_effort;
  }

  return nextPayload;
}

function wrapPayloadHook<TOptions extends { onPayload?: SimpleStreamOptions["onPayload"] }>(
  options: TOptions | undefined,
  disableThinking: boolean,
): TOptions {
  const userOnPayload = options?.onPayload;
  return {
    ...options,
    async onPayload(payload: unknown, model: Model<string>) {
      const shaped = applyVenicePayloadDefaults(payload, { disableThinking });
      if (!userOnPayload) return shaped;
      const replaced = await userOnPayload(shaped, model);
      return replaced === undefined ? shaped : replaced;
    },
  } as TOptions;
}

function isStoredVeniceChatModel(
  model: unknown,
  expectedBaseUrl: string,
): model is Model<"openai-completions"> {
  if (!isPlainObject(model)) return false;
  if (model.type !== undefined && model.type !== "chat") return false;
  return (
    model.provider === VENICE_PROVIDER_ID &&
    model.api === "openai-completions" &&
    typeof model.id === "string" &&
    model.id.length > 0 &&
    typeof model.name === "string" &&
    typeof model.baseUrl === "string" &&
    normalizeBaseUrl(model.baseUrl) === expectedBaseUrl &&
    typeof model.reasoning === "boolean" &&
    typeof model.contextWindow === "number" &&
    typeof model.maxTokens === "number" &&
    Array.isArray(model.input) &&
    isPlainObject(model.cost)
  );
}

/**
 * Create the official Venice AI native `Provider` for Pi Coding Agent.
 *
 * Registers under provider ID `"venice"` with:
 * - API-key sign-in validated against `GET /api_keys/rate_limits`
 * - Dynamic `refreshModels` backed by `GET /models?type=text` with snapshot persistence
 * - Tested OpenAI-completions compatibility flags and `include_venice_system_prompt: false`
 * - Untouched Pi `User-Agent` (delegating HTTP transport & identity headers to `openAICompletionsApi`)
 */
export function createVeniceProvider(
  options: CreateVeniceProviderOptions = {},
): Provider<"openai-completions"> {
  const envBaseUrl =
    typeof process !== "undefined" ? process.env[VENICE_BASE_URL_ENV] : undefined;
  const defaultBaseUrl = normalizeBaseUrl(options.baseUrl ?? envBaseUrl);
  const cacheTtlMs = options.cacheTtlMs ?? VENICE_CATALOG_TTL_MS;
  const now = options.now ?? Date.now;
  const baseApi = options.api ?? openAICompletionsApi();

  let currentModels: readonly Model<"openai-completions">[] = createFallbackModels(defaultBaseUrl);

  return {
    id: VENICE_PROVIDER_ID,
    name: VENICE_PROVIDER_NAME,
    baseUrl: defaultBaseUrl,
    chatApis: ["openai-completions"],
    auth: {
      apiKey: createVeniceApiKeyAuth({
        baseUrl: options.baseUrl,
        fetch: options.fetch,
      }),
    },
    getModels: () => currentModels,
    getAllModels: () => currentModels,
    getDefaultModelId: () => selectDefaultModelId(currentModels),
    async refreshModels(context: RefreshModelsContext): Promise<void> {
      const effectiveBaseUrl = normalizeBaseUrl(context.baseUrl ?? defaultBaseUrl);

      let restoredFromStore = false;
      if (context.stored && Array.isArray(context.stored.models)) {
        const restored = context.stored.models.filter((model) =>
          isStoredVeniceChatModel(model, effectiveBaseUrl),
        );
        if (restored.length > 0) {
          const published = await context.publish({
            update: () => {
              currentModels = restored;
            },
          });
          if (!published) return;
          restoredFromStore = true;
        }
      }

      if (!context.allowNetwork || context.signal.aborted) return;

      const isFresh =
        restoredFromStore &&
        !context.force &&
        typeof context.stored?.checkedAt === "number" &&
        now() - context.stored.checkedAt < cacheTtlMs;

      if (isFresh) return;

      const apiKey =
        context.credential?.type === "api_key" ? context.credential.key : undefined;

      const liveModels = await fetchVeniceCatalog({
        baseUrl: effectiveBaseUrl,
        apiKey,
        signal: context.signal,
        fetch: options.fetch,
      });

      if (context.signal.aborted) return;

      await context.publish({
        persist: { models: liveModels, checkedAt: now() },
        update: () => {
          currentModels = liveModels;
        },
      });
    },
    stream(
      model: Model<"openai-completions">,
      context: TranscriptContext,
      streamOptions?: ApiStreamOptions<"openai-completions">,
    ): AssistantMessageEventStream {
      const wrappedOptions = wrapPayloadHook(streamOptions, false);
      return baseApi.stream(model, context, wrappedOptions);
    },
    streamSimple(
      model: Model<"openai-completions">,
      context: TranscriptContext,
      streamOptions?: SimpleStreamOptions,
    ): AssistantMessageEventStream {
      const disableThinking = shouldDisableVeniceThinking(
        model,
        streamOptions?.reasoning as ThinkingLevel | "off" | undefined,
      );
      const wrappedOptions = wrapPayloadHook(streamOptions, disableThinking);
      return baseApi.streamSimple(model, context, wrappedOptions);
    },
  };
}
