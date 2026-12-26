import type { AuthEvent, Context, OAuthCredential } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
  RetiredModelCredentialError,
  resolveModelAuth,
  serializeModelSecret,
  terminalOAuthRefreshErrorMarker,
} from "./pi-oauth.js";
import {
  createOpenCodeOAuthAuth,
  normalizeOpenCodeServerUrl,
  OPENCODE_CONSOLE_URL,
  OPENCODE_GO_OAUTH_PROVIDER,
  OPENCODE_OAUTH_CLIENT_ID,
  OPENCODE_OAUTH_PROVIDER,
  resolveOpenCodeVerificationUri,
  revokeOpenCodeOAuthToken,
  withOpenCodeOAuth,
} from "./pi-opencode-oauth.js";
import { reliableModelStream, resolveRuntimeModel } from "./pi-runtime.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpenCode OAuth URL normalization and verification", () => {
  it("normalizes default, trailing-slash, and retired console.opencode.ai URLs", () => {
    expect(normalizeOpenCodeServerUrl()).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("   ")).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("https://opencode.ai/console/")).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("https://opencode.ai/")).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("https://console.opencode.ai")).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("https://console.opencode.ai/")).toBe(OPENCODE_CONSOLE_URL);
    expect(normalizeOpenCodeServerUrl("https://CONSOLE.OPENCODE.AI/legacy")).toBe(
      OPENCODE_CONSOLE_URL,
    );
  });

  it.each([
    "http://opencode.ai/console",
    "https://evil.example/console",
    "https://user:pass@opencode.ai/console",
    "https://opencode.ai/console?next=1",
    "https://opencode.ai/console#frag",
    "https://opencode.ai/other",
    "not-a-url",
  ])("rejects invalid server URL %s", (value) => {
    expect(() => normalizeOpenCodeServerUrl(value)).toThrow();
  });

  it("resolves relative verification_uri_complete against https://opencode.ai/console/", () => {
    expect(
      resolveOpenCodeVerificationUri(
        "/console/device?user_code=FAKE-1234&client_id=opencode-cli",
        OPENCODE_CONSOLE_URL,
      ),
    ).toBe("https://opencode.ai/console/device?user_code=FAKE-1234&client_id=opencode-cli");
    expect(
      resolveOpenCodeVerificationUri(
        "https://opencode.ai/console/device?user_code=FAKE-1234",
        OPENCODE_CONSOLE_URL,
      ),
    ).toBe("https://opencode.ai/console/device?user_code=FAKE-1234");
  });

  it.each([
    "http://opencode.ai/console/device",
    "javascript:alert(1)",
    "https://evil.example/console/device",
    "//evil.example/console/device",
    "https://user:pass@opencode.ai/console/device",
    "",
  ])("rejects unsafe verification URI %s", (uri) => {
    expect(() => resolveOpenCodeVerificationUri(uri, OPENCODE_CONSOLE_URL)).toThrow();
  });
});

describe("OpenCode device-code OAuth login", () => {
  it("completes device-code login across authorization_pending, slow_down, user and org lookups", async () => {
    let clock = 1_700_000_000_000;
    const sleeps: number[] = [];
    const requests: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
    let pollCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, headers, body });

      if (url === "https://opencode.ai/console/auth/device/code") {
        return jsonResponse({
          device_code: "fake-device-code",
          user_code: "FAKE-CODE",
          verification_uri: "/console/device",
          verification_uri_complete: "/console/device?user_code=FAKE-CODE&client_id=opencode-cli",
          expires_in: 600,
          interval: 5,
        });
      }
      if (url === "https://opencode.ai/console/auth/device/token") {
        pollCount += 1;
        if (pollCount === 1) return jsonResponse({ error: "authorization_pending" }, 400);
        if (pollCount === 2) return jsonResponse({ error: "slow_down" }, 400);
        return jsonResponse({
          access_token: "fake-access-token",
          refresh_token: "fake-refresh-token",
          expires_in: 3600,
          org_id: "org-beta",
        });
      }
      if (url === "https://opencode.ai/console/api/user") {
        return jsonResponse({ id: "usr-123", email: "ignored@example.test" });
      }
      if (url === "https://opencode.ai/console/api/orgs") {
        return jsonResponse([
          { id: "org-alpha", name: "Alpha" },
          { id: "org-beta", name: "Beta Team" },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const events: AuthEvent[] = [];
    const auth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: fakeFetch,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(auth.isSubscription).toBe(true);
    expect(auth.loginLabel).toBe("Sign in with OpenCode Go");

    const credential = await auth.login({
      signal: new AbortController().signal,
      prompt: async () => {
        throw new Error("unexpected prompt");
      },
      notify: (event) => events.push(event),
    });

    expect(events).toEqual([
      {
        type: "device_code",
        userCode: "FAKE-CODE",
        verificationUri:
          "https://opencode.ai/console/device?user_code=FAKE-CODE&client_id=opencode-cli",
        expiresInSeconds: 600,
        intervalSeconds: 5,
      },
    ]);
    expect(sleeps).toEqual([5_000, 5_000, 10_000]);
    expect(requests[0]?.body).toEqual({
      client_id: OPENCODE_OAUTH_CLIENT_ID,
      supports_org_scope: true,
    });
    expect(requests[0]?.headers.get("accept")).toBe("application/json");
    expect(requests[0]?.headers.get("user-agent")).toMatch(/rakazo/);
    expect(requests[1]?.body).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "fake-device-code",
      client_id: OPENCODE_OAUTH_CLIENT_ID,
    });
    expect(requests[4]?.headers.get("authorization")).toBe("Bearer fake-access-token");
    expect(requests[5]?.headers.get("authorization")).toBe("Bearer fake-access-token");

    expect(credential).toEqual({
      type: "oauth",
      access: "fake-access-token",
      refresh: "fake-refresh-token",
      expires: clock + 3_600_000,
      serverUrl: OPENCODE_CONSOLE_URL,
      accountId: "usr-123",
      orgId: "org-beta",
      orgName: "Beta Team",
    });
    expect("email" in credential).toBe(false);
  });

  it("selects the first org alphabetically when token.org_id is absent", async () => {
    let clock = 1_700_000_000_000;
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/auth/device/code")) {
        return jsonResponse({
          device_code: "fake-dev",
          user_code: "FAKE-2",
          verification_uri: "/console/device",
          expires_in: 600,
          interval: 5,
        });
      }
      if (url.endsWith("/auth/device/token")) {
        return jsonResponse({
          access_token: "fake-zen-access",
          refresh_token: "fake-zen-refresh",
          expires_in: 1800,
        });
      }
      if (url.endsWith("/api/user")) return new Response(null, { status: 500 });
      if (url.endsWith("/api/orgs")) {
        return jsonResponse([
          { id: "org-z", name: "Zeta" },
          { id: "org-a", name: "Acme" },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const auth = createOpenCodeOAuthAuth(OPENCODE_OAUTH_PROVIDER, {
      fetch: fakeFetch,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(auth.isSubscription).toBe(false);
    expect(auth.loginLabel).toBe("Sign in with OpenCode");

    const credential = await auth.login({
      signal: new AbortController().signal,
      prompt: async () => "",
      notify: () => undefined,
    });

    expect(credential).toMatchObject({
      type: "oauth",
      access: "fake-zen-access",
      refresh: "fake-zen-refresh",
      orgId: "org-a",
      orgName: "Acme",
    });
    expect(credential.accountId).toBeUndefined();
  });

  it("rejects mismatched token.org_id against /api/orgs and allows empty org list", async () => {
    const makeFetch =
      (tokenOrgId: string | undefined, orgs: unknown[]): typeof fetch =>
      async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/auth/device/code")) {
          return jsonResponse({
            device_code: "fake-dev",
            user_code: "FAKE-3",
            verification_uri: "/console/device",
            expires_in: 600,
            interval: 1,
          });
        }
        if (url.endsWith("/auth/device/token")) {
          return jsonResponse({
            access_token: "fake-access",
            refresh_token: "fake-refresh",
            expires_in: 600,
            ...(tokenOrgId ? { org_id: tokenOrgId } : {}),
          });
        }
        if (url.endsWith("/api/user")) return jsonResponse({ id: "usr-1" });
        if (url.endsWith("/api/orgs")) return jsonResponse(orgs);
        throw new Error(`Unexpected URL: ${url}`);
      };

    const mismatchAuth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: makeFetch("org-missing", [{ id: "org-other", name: "Other" }]),
      sleep: async () => undefined,
    });
    await expect(
      mismatchAuth.login({
        signal: new AbortController().signal,
        prompt: async () => "",
        notify: () => undefined,
      }),
    ).rejects.toThrow(/workspace could not be verified/i);

    const personalAuth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: makeFetch(undefined, []),
      sleep: async () => undefined,
    });
    const personal = await personalAuth.login({
      signal: new AbortController().signal,
      prompt: async () => "",
      notify: () => undefined,
    });
    expect(personal.orgId).toBeUndefined();
    expect(personal.accountId).toBe("usr-1");
  });

  it("fails cleanly on access_denied without leaking device_code or user_code", async () => {
    const auth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/auth/device/code")) {
          return jsonResponse({
            device_code: "secret-device-code-value",
            user_code: "SECRET-USER-CODE",
            verification_uri: "/console/device",
            expires_in: 600,
            interval: 1,
          });
        }
        return jsonResponse(
          { error: "access_denied", error_description: "secret-device-code-value" },
          400,
        );
      },
      sleep: async () => undefined,
    });

    const err = await auth
      .login({
        signal: new AbortController().signal,
        prompt: async () => "",
        notify: () => undefined,
      })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("OpenCode sign-in was cancelled.");
    expect((err as Error).message).not.toContain("secret-device-code-value");
    expect((err as Error).message).not.toContain("SECRET-USER-CODE");
  });
});

describe("OpenCode OAuth refresh, retirement, revocation, and inference headers", () => {
  it("normalizes retired console.opencode.ai during refresh and rotates tokens", async () => {
    let seenUrl = "";
    let seenBody: unknown;
    const auth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      now: () => 1_700_000_000_000,
      fetch: async (input, init) => {
        seenUrl = typeof input === "string" ? input : input.toString();
        seenBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        return jsonResponse({
          access_token: "fake-rotated-access",
          refresh_token: "fake-rotated-refresh",
          expires_in: 7200,
        });
      },
    });

    const refreshed = await auth.refresh(
      {
        type: "oauth",
        access: "fake-old-access",
        refresh: "fake-old-refresh",
        expires: 0,
        serverUrl: "https://console.opencode.ai/",
        accountId: "usr-1",
        orgId: "org-1",
        orgName: "My Org",
      },
      new AbortController().signal,
    );

    expect(seenUrl).toBe("https://opencode.ai/console/auth/device/token");
    expect(seenBody).toEqual({
      grant_type: "refresh_token",
      refresh_token: "fake-old-refresh",
      client_id: OPENCODE_OAUTH_CLIENT_ID,
    });
    expect(refreshed).toEqual({
      type: "oauth",
      access: "fake-rotated-access",
      refresh: "fake-rotated-refresh",
      expires: 1_700_007_200_000,
      serverUrl: OPENCODE_CONSOLE_URL,
      accountId: "usr-1",
      orgId: "org-1",
      orgName: "My Org",
    });
  });

  it("retires credential on HTTP 400 invalid_grant and keeps it alive on HTTP 500", async () => {
    const expiredSecret = serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: "fake-expired-access",
        refresh: "fake-dead-refresh",
        expires: 0,
        serverUrl: OPENCODE_CONSOLE_URL,
        orgId: "org-1",
      },
    });

    const terminalAuth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: async () => jsonResponse({ error: "invalid_grant" }, 400),
    });
    const retire = vi.fn(async () => true);
    const terminalError = await resolveModelAuth(expiredSecret, OPENCODE_GO_OAUTH_PROVIDER, {
      oauth: terminalAuth,
      retire,
    }).catch((error: unknown) => error);
    expect(terminalOAuthRefreshErrorMarker(terminalError)).toBe("invalid_grant");
    expect(retire).toHaveBeenCalledWith(
      "terminal-refresh-failure",
      "invalid_grant",
      expect.objectContaining({ refresh: "fake-dead-refresh" }),
    );
    expect(terminalError).not.toBeInstanceOf(RetiredModelCredentialError);

    const transientAuth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER, {
      fetch: async () => jsonResponse({ error: "invalid_grant" }, 500),
    });
    const transientRetire = vi.fn(async () => true);
    const transientError = await resolveModelAuth(expiredSecret, OPENCODE_GO_OAUTH_PROVIDER, {
      oauth: transientAuth,
      retire: transientRetire,
    }).catch((error: unknown) => error);
    expect(terminalOAuthRefreshErrorMarker(transientError)).toBeUndefined();
    expect(transientRetire).not.toHaveBeenCalled();
  });

  it("produces Bearer Authorization and x-org-id from toAuth only when orgId is set", async () => {
    const auth = createOpenCodeOAuthAuth(OPENCODE_GO_OAUTH_PROVIDER);
    expect(
      await auth.toAuth({
        type: "oauth",
        access: "fake-token",
        refresh: "fake-refresh",
        expires: Date.now() + 60_000,
        orgId: "org-42",
      }),
    ).toEqual({
      apiKey: "fake-token",
      headers: {
        Authorization: "Bearer fake-token",
        "x-org-id": "org-42",
      },
    });
    expect(
      await auth.toAuth({
        type: "oauth",
        access: "fake-token",
        refresh: "fake-refresh",
        expires: Date.now() + 60_000,
      }),
    ).toEqual({
      apiKey: "fake-token",
      headers: {
        Authorization: "Bearer fake-token",
      },
    });
  });

  it.each([
    { provider: OPENCODE_GO_OAUTH_PROVIDER, modelId: "glm-5.3" },
    { provider: OPENCODE_OAUTH_PROVIDER, modelId: "glm-5.3" },
    { provider: OPENCODE_GO_OAUTH_PROVIDER, modelId: "claude-haiku-5-5" },
  ])(
    "sends Authorization Bearer, x-org-id, x-opencode-session, and x-opencode-client for $provider/$modelId OAuth",
    async ({ provider, modelId }) => {
      const resolved = resolveRuntimeModel({
        provider,
        id: modelId,
        oauth: {
          credential: {
            type: "oauth",
            access: "fake-oauth-access",
            refresh: "fake-oauth-refresh",
            expires: Date.now() + 3_600_000,
            orgId: "org-stream-1",
          },
        },
      });
      expect(resolved.model?.provider).toBe(provider);

      let capturedHeaders: Headers | undefined;
      const stream = reliableModelStream(
        resolved.models,
        resolved.model!,
        { messages: [{ role: "user", content: "ping", timestamp: 0 }] } as Context,
        {
          sessionId: "thread-1:bot-1",
          fetch: async (input, init) => {
            capturedHeaders = new Headers(
              init?.headers ?? (input instanceof Request ? input.headers : undefined),
            );
            return jsonResponse({ error: { message: "unauthorized" } }, 401);
          },
        },
        undefined,
        () => resolved.credentials?.accessToken,
      );
      for await (const _event of stream) {
        // drain
      }
      await stream.result();

      expect(capturedHeaders?.get("authorization")).toBe("Bearer fake-oauth-access");
      expect(capturedHeaders?.get("x-org-id")).toBe("org-stream-1");
      expect(capturedHeaders?.get("x-opencode-session")).toBe("thread-1:bot-1");
      expect(capturedHeaders?.get("x-opencode-client")).toBe("rakazo");
    },
  );

  it("preserves legacy API-key requests for opencode-go without injecting x-org-id", async () => {
    const resolved = resolveRuntimeModel({
      provider: OPENCODE_GO_OAUTH_PROVIDER,
      id: "glm-5.3",
      apiKey: "oc_sk_fake_key_12345",
    });
    expect(resolved.model?.provider).toBe(OPENCODE_GO_OAUTH_PROVIDER);

    let capturedHeaders: Headers | undefined;
    const stream = reliableModelStream(
      resolved.models,
      resolved.model!,
      { messages: [{ role: "user", content: "ping", timestamp: 0 }] } as Context,
      {
        sessionId: "thread-2:bot-2",
        apiKey: resolved.apiKey,
        fetch: async (input, init) => {
          capturedHeaders = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          return jsonResponse({ error: { message: "unauthorized" } }, 401);
        },
      },
      undefined,
      resolved.apiKey,
    );
    for await (const _event of stream) {
      // drain
    }
    await stream.result();

    expect(capturedHeaders?.get("authorization")).toBe("Bearer oc_sk_fake_key_12345");
    expect(capturedHeaders?.get("x-org-id")).toBeNull();
    expect(capturedHeaders?.get("x-opencode-session")).toBe("thread-2:bot-2");
    expect(capturedHeaders?.get("x-opencode-client")).toBe("rakazo");
  });

  it("refreshes an expired OpenCode OAuth token mid-run and sends updated auth headers", async () => {
    const persisted: OAuthCredential[] = [];
    const resolved = resolveRuntimeModel({
      provider: OPENCODE_GO_OAUTH_PROVIDER,
      id: "glm-5.3",
      oauth: {
        credential: {
          type: "oauth",
          access: "fake-stale-access",
          refresh: "fake-stale-refresh",
          expires: 0,
          orgId: "org-midrun",
        },
        persist: async (next) => {
          persisted.push({ ...next, type: "oauth" });
        },
      },
    });
    withOpenCodeOAuth(resolved.models as never, {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        expect(url).toBe("https://opencode.ai/console/auth/device/token");
        return jsonResponse({
          access_token: "fake-fresh-access",
          refresh_token: "fake-fresh-refresh",
          expires_in: 3600,
        });
      },
    });

    let capturedHeaders: Headers | undefined;
    const stream = reliableModelStream(
      resolved.models,
      resolved.model!,
      { messages: [{ role: "user", content: "ping", timestamp: 0 }] } as Context,
      {
        sessionId: "thread-3:bot-3",
        fetch: async (input, init) => {
          capturedHeaders = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          return jsonResponse({ error: { message: "unauthorized" } }, 401);
        },
      },
      undefined,
      () => resolved.credentials?.accessToken,
    );
    for await (const _event of stream) {
      // drain
    }
    await stream.result();

    expect(capturedHeaders?.get("authorization")).toBe("Bearer fake-fresh-access");
    expect(capturedHeaders?.get("x-org-id")).toBe("org-midrun");
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      access: "fake-fresh-access",
      refresh: "fake-fresh-refresh",
      orgId: "org-midrun",
    });
  });

  it("revokes OpenCode OAuth refresh token best-effort and normalizes legacy console URL", async () => {
    let seenUrl = "";
    let seenBody: unknown;
    const ok = await revokeOpenCodeOAuthToken(
      {
        type: "oauth",
        access: "fake-access",
        refresh: "fake-refresh",
        expires: Date.now() + 60_000,
        serverUrl: "https://console.opencode.ai",
      },
      {
        fetch: async (input, init) => {
          seenUrl = typeof input === "string" ? input : input.toString();
          seenBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          return new Response(null, { status: 200 });
        },
      },
    );
    expect(ok).toBe(true);
    expect(seenUrl).toBe("https://opencode.ai/console/auth/oauth/revoke");
    expect(seenBody).toEqual({
      token: "fake-refresh",
      token_type_hint: "refresh_token",
      client_id: OPENCODE_OAUTH_CLIENT_ID,
    });

    const failed = await revokeOpenCodeOAuthToken(
      {
        type: "oauth",
        access: "fake-access",
        refresh: "fake-refresh",
        expires: Date.now() + 60_000,
      },
      {
        fetch: async () => {
          throw new Error("network down");
        },
      },
    );
    expect(failed).toBe(false);
  });
});
