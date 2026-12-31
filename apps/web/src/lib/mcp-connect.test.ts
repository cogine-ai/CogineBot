// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMcpOauth, MCP_OAUTH_CHANNEL, returnToMobileMcp } from "./mcp-connect";

describe("mcp-connect OAuth handoff contracts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("strips OAuth query parameters from browser history before redirecting back to mobile", () => {
    const callOrder: string[] = [];
    const originalLocation = window.location;
    window.history.replaceState(
      { k: 1 },
      "",
      "/mcp/oauth/callback?state=mobile-1&code=secret-code",
    );

    const replaceStateSpy = vi
      .spyOn(window.history, "replaceState")
      .mockImplementation((_state, _title, url) => {
        callOrder.push(`replaceState:${String(url)}`);
      });
    const locationReplace = vi.fn((dest: string) => {
      callOrder.push(`location.replace:${dest}`);
    });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...originalLocation,
        pathname: "/mcp/oauth/callback",
        replace: locationReplace,
      },
    });

    try {
      returnToMobileMcp("coginebot://mcp-oauth#state=mobile-1&code=secret-code");
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }

    expect(replaceStateSpy).toHaveBeenCalledWith(window.history.state, "", "/mcp/oauth/callback");
    expect(locationReplace).toHaveBeenCalledWith(
      "coginebot://mcp-oauth#state=mobile-1&code=secret-code",
    );
    expect(callOrder).toEqual([
      "replaceState:/mcp/oauth/callback",
      "location.replace:coginebot://mcp-oauth#state=mobile-1&code=secret-code",
    ]);
  });

  it("nulls opener on a pre-opened popup and completes only on a matching sessionId broadcast", async () => {
    const channels: Array<{
      name: string;
      onmessage: ((event: MessageEvent) => void) | null;
      closed: boolean;
    }> = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        name: string;
        onmessage: ((event: MessageEvent) => void) | null = null;
        closed = false;
        constructor(name: string) {
          this.name = name;
          channels.push(this);
        }
        close() {
          this.closed = true;
        }
      },
    );

    const popup = {
      opener: window as Window | null,
      name: "",
      closed: false,
      location: { href: "" },
      close: vi.fn(),
    };

    const fakeClient = {
      mcp: {
        oauth: {
          begin: vi.fn(async () => ({
            status: "authorization_required" as const,
            sessionId: "sess-42",
            authorizationUrl: "https://provider.example.test/authorize?state=sess-42",
          })),
        },
      },
    };

    window.history.replaceState({}, "", "/app/bot-nested-route");
    const pending = connectMcpOauth(
      "srv-1",
      popup as unknown as Window,
      fakeClient as unknown as Parameters<typeof connectMcpOauth>[2],
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(fakeClient.mcp.oauth.begin).toHaveBeenCalledWith({
      serverId: "srv-1",
      redirectUri: `${window.location.origin}/mcp/oauth/callback`,
    });
    expect(popup.opener).toBeNull();
    expect(popup.name).toBe(`${MCP_OAUTH_CHANNEL}-sess-42`);
    expect(popup.location.href).toBe("https://provider.example.test/authorize?state=sess-42");
    expect(channels).toHaveLength(1);

    // Mismatched sessionId must be ignored.
    channels[0]!.onmessage?.(
      new MessageEvent("message", {
        data: { type: "mcp-oauth-complete", sessionId: "sess-other" },
      }),
    );
    expect(channels[0]!.closed).toBe(false);

    // Matching sessionId settles as connected and closes the channel.
    channels[0]!.onmessage?.(
      new MessageEvent("message", {
        data: { type: "mcp-oauth-complete", sessionId: "sess-42" },
      }),
    );
    await expect(pending).resolves.toBe("connected");
    expect(channels[0]!.closed).toBe(true);
  });
});
