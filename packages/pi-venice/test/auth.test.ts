import type { AuthContext, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
  canSendCredentials,
  createVeniceApiKeyAuth,
  normalizeBaseUrl,
  validateVeniceApiKey,
  VENICE_API_SETTINGS_URL,
  VENICE_DEFAULT_BASE_URL,
} from "../src/auth.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAuthContext(env: Record<string, string | undefined> = {}): AuthContext {
  return {
    async env(name: string) {
      return env[name];
    },
    async fileExists() {
      return false;
    },
  };
}

describe("normalizeBaseUrl & canSendCredentials", () => {
  it("normalizes trailing slashes and defaults when empty", () => {
    expect(normalizeBaseUrl()).toBe(VENICE_DEFAULT_BASE_URL);
    expect(normalizeBaseUrl("   ")).toBe(VENICE_DEFAULT_BASE_URL);
    expect(normalizeBaseUrl("https://api.venice.ai/api/v1///")).toBe(VENICE_DEFAULT_BASE_URL);
    expect(normalizeBaseUrl(" http://127.0.0.1:8080/v1/ ")).toBe("http://127.0.0.1:8080/v1");
  });

  it("permits credentials over HTTPS and loopback HTTP, rejects remote HTTP", () => {
    expect(canSendCredentials("https://api.venice.ai/api/v1")).toBe(true);
    expect(canSendCredentials("http://localhost:8080/v1")).toBe(true);
    expect(canSendCredentials("http://127.0.0.1:8080/v1")).toBe(true);
    expect(canSendCredentials("http://[::1]:8080/v1")).toBe(true);
    expect(canSendCredentials("http://proxy.localhost/v1")).toBe(true);
    expect(canSendCredentials("http://api.venice.ai/api/v1")).toBe(false);
    expect(canSendCredentials("ftp://api.venice.ai/api/v1")).toBe(false);
    expect(canSendCredentials("not-a-url")).toBe(false);
  });
});

describe("validateVeniceApiKey", () => {
  it("validates a key with GET /api_keys/rate_limits and preserves Pi User-Agent", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({
        data: {
          accessPermitted: true,
          apiTier: { id: "paid", isCharged: true },
          balances: { USD: 12.5, DIEM: 4.2, BUNDLED_CREDITS: 0 },
          keyExpiration: null,
          nextEpochBegins: "2026-12-24T00:00:00.000Z",
          rateLimits: [],
        },
      });
    };

    const result = await validateVeniceApiKey("  vapi_test_secret_123  ", { fetch: mockFetch });

    expect(result).toEqual({
      accessPermitted: true,
      apiTierId: "paid",
      balances: { USD: 12.5, DIEM: 4.2, BUNDLED_CREDITS: 0 },
    });
    expect(capturedUrl).toBe("https://api.venice.ai/api/v1/api_keys/rate_limits");
    expect(capturedInit?.method).toBe("GET");
    expect(capturedInit?.redirect).toBe("error");
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer vapi_test_secret_123");
    expect(headers.Accept).toBe("application/json");
    expect(headers["User-Agent"]).toMatch(/^pi\//);
  });

  it("rejects empty keys without calling fetch", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    await expect(validateVeniceApiKey("   ", { fetch: mockFetch })).rejects.toThrow(
      /cannot be empty/i,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses to transmit keys over insecure non-loopback HTTP", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    await expect(
      validateVeniceApiKey("vapi_secret", {
        baseUrl: "http://api.venice.ai/api/v1",
        fetch: mockFetch,
      }),
    ).rejects.toThrow(/insecure endpoint/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reports clear 401 and 403 errors without leaking the API key", async () => {
    const secret = "vapi_super_secret_do_not_leak";

    await expect(
      validateVeniceApiKey(secret, {
        fetch: async () => jsonResponse({ error: "Authentication failed" }, 401),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("401");
      expect(message).toContain("Authentication failed");
      expect(message).not.toContain(secret);
      return true;
    });

    await expect(
      validateVeniceApiKey(secret, {
        fetch: async () =>
          jsonResponse(
            { error: "This API key is restricted to configured IP addresses" },
            403,
          ),
      }),
    ).rejects.toThrow(/403.*restricted to configured IP addresses/);
  });

  it("rejects keys when accessPermitted is false or response is malformed", async () => {
    await expect(
      validateVeniceApiKey("vapi_disabled", {
        fetch: async () => jsonResponse({ data: { accessPermitted: false } }),
      }),
    ).rejects.toThrow(/accessPermitted: false/);

    await expect(
      validateVeniceApiKey("vapi_bad_body", {
        fetch: async () => jsonResponse({ ok: true }),
      }),
    ).rejects.toThrow(/missing data/i);

    await expect(
      validateVeniceApiKey("vapi_bad_json", {
        fetch: async () => new Response("<html>not json</html>", { status: 200 }),
      }),
    ).rejects.toThrow(/invalid JSON/i);
  });

  it("rejects server errors and respects AbortSignal", async () => {
    await expect(
      validateVeniceApiKey("vapi_500", {
        fetch: async () => jsonResponse({ error: "Internal error" }, 500),
      }),
    ).rejects.toThrow(/HTTP 500/);

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      validateVeniceApiKey("vapi_abort", {
        signal: controller.signal,
        fetch: async (_url, init) => {
          init?.signal?.throwIfAborted();
          return jsonResponse({ data: { accessPermitted: true } });
        },
      }),
    ).rejects.toThrow(/cancelled/i);
  });
});

describe("createVeniceApiKeyAuth", () => {
  it("prompts for key, notifies API settings link, validates, and returns stored credential", async () => {
    const notifications: unknown[] = [];
    const prompts: unknown[] = [];
    const controller = new AbortController();

    const interaction: ProviderAuthInteraction = {
      signal: controller.signal,
      notify(event) {
        notifications.push(event);
      },
      async prompt(prompt) {
        prompts.push(prompt);
        return "  vapi_valid_key  ";
      },
    };

    const auth = createVeniceApiKeyAuth({
      fetch: async () => jsonResponse({ data: { accessPermitted: true } }),
    });

    const credential = await auth.login!(interaction);

    expect(credential).toEqual({ type: "api_key", key: "vapi_valid_key" });
    expect(prompts).toEqual([
      {
        type: "secret",
        message: "Enter your Venice API key",
        placeholder: "vapi_...",
      },
    ]);
    expect(notifications).toContainEqual({
      type: "info",
      message: "Create or manage your Venice API key:",
      links: [{ label: "Venice API settings", url: VENICE_API_SETTINGS_URL }],
    });
    expect(notifications).toContainEqual({
      type: "progress",
      message: "Validating API key with Venice...",
    });
  });

  it("rejects login when Venice rejects the entered key", async () => {
    const auth = createVeniceApiKeyAuth({
      fetch: async () => jsonResponse({ error: "Authentication failed" }, 401),
    });

    const interaction: ProviderAuthInteraction = {
      signal: new AbortController().signal,
      notify() {},
      async prompt() {
        return "vapi_invalid";
      },
    };

    await expect(auth.login!(interaction)).rejects.toThrow(/Invalid Venice API key/);
  });

  it("resolves stored credentials before VENICE_API_KEY and honors VENICE_BASE_URL", async () => {
    const auth = createVeniceApiKeyAuth();
    const signal = new AbortController().signal;

    const fromStored = await auth.resolve({
      ctx: makeAuthContext({ VENICE_API_KEY: "vapi_env" }),
      credential: { type: "api_key", key: "vapi_stored" },
      signal,
    });
    expect(fromStored).toEqual({
      auth: { apiKey: "vapi_stored" },
      env: undefined,
      source: "stored credential",
    });

    const fromEnv = await auth.resolve({
      ctx: makeAuthContext({
        VENICE_API_KEY: "vapi_env",
        VENICE_BASE_URL: "https://proxy.example.com/api/v1/",
      }),
      signal,
    });
    expect(fromEnv).toEqual({
      auth: {
        apiKey: "vapi_env",
        baseUrl: "https://proxy.example.com/api/v1",
      },
      source: "VENICE_API_KEY",
    });

    const unconfigured = await auth.resolve({
      ctx: makeAuthContext({}),
      signal,
    });
    expect(unconfigured).toBeUndefined();
  });
});
