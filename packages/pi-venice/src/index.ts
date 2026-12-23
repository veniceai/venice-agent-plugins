import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createVeniceProvider } from "./provider.ts";

export {
  canSendCredentials,
  createVeniceApiKeyAuth,
  normalizeBaseUrl,
  validateVeniceApiKey,
  VENICE_API_KEY_ENV,
  VENICE_API_SETTINGS_URL,
  VENICE_BASE_URL_ENV,
  VENICE_DEFAULT_BASE_URL,
  VENICE_PROVIDER_ID,
  VENICE_PROVIDER_NAME,
  type CreateVeniceApiKeyAuthOptions,
  type ValidateVeniceApiKeyOptions,
  type VeniceRateLimitsSummary,
} from "./auth.ts";
export {
  buildVeniceCompat,
  buildVeniceThinkingLevelMap,
  createFallbackModels,
  fetchVeniceCatalog,
  isEligibleVeniceTextModel,
  mapVeniceModel,
  parseVeniceCatalog,
  PREFERRED_DEFAULT_MODEL_IDS,
  selectDefaultModelId,
  VENICE_CATALOG_TIMEOUT_MS,
  VENICE_CATALOG_TTL_MS,
  type FetchVeniceCatalogOptions,
  type VenicePriceValue,
  type VeniceRawCapabilities,
  type VeniceRawExtendedPricing,
  type VeniceRawModel,
  type VeniceRawModelSpec,
  type VeniceRawPricing,
  type VeniceRawPricingRates,
} from "./catalog.ts";
export {
  applyVenicePayloadDefaults,
  createVeniceProvider,
  shouldDisableVeniceThinking,
  type CreateVeniceProviderOptions,
} from "./provider.ts";

export default function veniceExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createVeniceProvider());
}
