import { readFileSync } from "node:fs";
import { openSpaceTarget } from "./mobile-scope";

vi.mock("./ai-consent", () => ({ promptAiConsent: vi.fn() }));

import {
  findSubagent,
  isServerUnreachable,
  observeMemoryCleanup,
  ReplyAnnouncements,
  selectRunStatus,
  selectSubagent,
  threadClearCancelledRunIds,
  withLiveStreamingProgress,
} from "@rakazo/core";
import * as SecureStore from "expo-secure-store";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promptAiConsent } from "./ai-consent";
import type { MobileMessage, MobileSnapshot } from "./api.js";
import {
  adoptDeletedSpaceFallback,
  applyMobileThreadEvent,
  authHeaders,
  blockText,
  captureApiRequestContext,
  changePassword,
  clearSpace,
  currentApiBase,
  currentSpaceSelectionGeneration,
  deleteAccount,
  fetchAccountSecurity,
  IDLE_TIMEOUT_MS,
  isServerReachable,
  isSpaceSelectionPending,
  isSpaceSelectionSettled,
  loadApiBase,
  MAX_MOBILE_AUTH_RESPONSE_BYTES,
  MAX_MOBILE_RPC_RESPONSE_BYTES,
  mergeMobileSnapshot,
  mobileThreadRefreshResult,
  noteSubscriptionRequired,
  passwordResetCapabilities,
  prependMobileMessagePage,
  requestAccountDeletionCode,
  requestPasswordReset,
  resetApiBase,
  rpc,
  saveApiBase,
  selectedSpaceId,
  selectInitialSpace,
  selectSpace,
  shouldApplyMobileThreadRefresh,
  signIn,
  signOut,
  signUp,
  subscribeSelectedSpace,
  subscribeServerReachable,
  subscribeSessionRejected,
  subscribeSpaceSelectionPending,
  subscribeSubscriptionRequired,
  subscribeThread,
  subscribeWorkbench,
} from "./api.js";
import {
  AVATAR_STYLE_KEY,
  clearAvatarStyle,
  getCachedAvatarStyle,
  saveAvatarStyle,
} from "./avatar-style.js";
import {
  persistedIntegrationsCacheScope,
  readIntegrationsCache,
  writeIntegrationsCache,
} from "./integrations-cache.js";
import { resumeLiveNotifications } from "./live-notifications.js";
import { messageCardSegments } from "./message-presentation.js";
import type { RejectedDraftContent } from "./rejected-session-draft";
import {
  discardRejectedSessionDraft,
  registerRejectedSessionDraftCapture,
  restoreRejectedSessionDraft,
} from "./rejected-session-draft";
import { savedThreadSnapshot } from "./saved-chats";
import * as SessionModule from "./session.js";
import {
  clearSessionToken,
  restoreSessionToken,
  saveSessionToken,
  snapshotSessionToken,
} from "./session.js";
import type { UnsentDisk } from "./thread-feedback.js";
import { configureUnsentSends } from "./thread-feedback.js";

const cachedIntegrationFiles = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get exists() {
      return true;
    }
    create() {}
  }
  class File extends Directory {
    override get exists() {
      return cachedIntegrationFiles.has(this.uri);
    }
    textSync() {
      return cachedIntegrationFiles.get(this.uri);
    }
    write(text: string) {
      cachedIntegrationFiles.set(this.uri, text);
    }
  }
  return { Directory, File, Paths: { cache: "test-cache" } };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock("./live-notifications.js", () => ({
  resumeLiveNotifications: vi.fn(async () => undefined),
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("./network-cache.js", () => ({ clearNetworkCache: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("mobile API authentication", () => {
  it("reports same-ID selection pending from cleanup through durable settlement on its separate channel", async () => {
    await selectSpace("space-a");
    let releaseCleanup!: () => void, releaseWrite!: () => void;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        }),
    );
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve;
        }),
    );
    const pendingEvents: boolean[] = [];
    const spaceEvents = vi.fn();
    const stopPending = subscribeSpaceSelectionPending(() =>
      pendingEvents.push(isSpaceSelectionPending()),
    );
    const stopSpace = subscribeSelectedSpace(spaceEvents);
    try {
      const selecting = selectSpace("space-a");
      expect(isSpaceSelectionPending()).toBe(true);
      expect(isSpaceSelectionSettled()).toBe(false);
      expect(selectedSpaceId()).toBe("space-a");
      releaseCleanup();
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
      expect(isSpaceSelectionPending()).toBe(true);
      const originalSpaceEvents = spaceEvents.mock.calls.length;
      releaseWrite();
      await expect(selecting).resolves.toBe(true);
      expect(isSpaceSelectionPending()).toBe(false);
      expect(isSpaceSelectionSettled()).toBe(true);
      expect(pendingEvents).toEqual([true, false]);
      expect(spaceEvents).toHaveBeenCalledTimes(originalSpaceEvents);
    } finally {
      stopPending();
      stopSpace();
    }
  });

  it("clears the pending observation if an existing selection listener interrupts publication", async () => {
    const stop = subscribeSelectedSpace(() => {
      throw new Error("existing observer interrupted");
    });
    try {
      await expect(selectSpace("space-interrupted")).rejects.toThrow(
        "existing observer interrupted",
      );
      expect(isSpaceSelectionPending()).toBe(false);
    } finally {
      stop();
    }
  });

  it("keeps the current selection pending while its captured token is loading", async () => {
    await saveSessionToken("synthetic-token-owner");
    let release!: (value: string) => void;
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const selecting = selectSpace("space-token");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(isSpaceSelectionPending()).toBe(true);
    release("synthetic-token-owner");
    await expect(selecting).resolves.toBe(true);
    expect(isSpaceSelectionPending()).toBe(false);
  });

  it("does not let an older finally clear the latest pending selection", async () => {
    let finishA!: () => void, finishB!: () => void;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-a")
        await new Promise<void>((resolve) => {
          finishA = resolve;
        });
      if (key === "rakazo.space_id" && value === "space-b" && !finishB)
        await new Promise<void>((resolve) => {
          finishB = resolve;
        });
    });
    const a = selectSpace("space-a");
    await vi.waitFor(() => expect(finishA).toBeTypeOf("function"));
    const b = selectSpace("space-b");
    await vi.waitFor(() => expect(finishB).toBeTypeOf("function"));
    finishA();
    await a;
    expect(isSpaceSelectionPending()).toBe(true);
    finishB();
    await b;
    expect(isSpaceSelectionPending()).toBe(false);
  });

  it.each(["API", "session"])(
    "invalidates an abandoned pending observation across %s replacement",
    async (boundary) => {
      let release!: () => void;
      vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const events: boolean[] = [];
      const stop = subscribeSpaceSelectionPending(() => events.push(isSpaceSelectionPending()));
      try {
        const selecting = selectSpace("space-old");
        expect(isSpaceSelectionPending()).toBe(true);
        if (boundary === "API") await saveApiBase("https://replacement.example.test");
        else await restoreSessionToken("replacement-owner");
        expect(isSpaceSelectionPending()).toBe(false);
        expect(events).toContain(false);
        release();
        await selecting;
        expect(isSpaceSelectionPending()).toBe(false);
      } finally {
        stop();
        if (boundary === "API") await resetApiBase();
      }
    },
  );

  it("settles early false, failed cleanup and rollback without letting observer errors change receipts", async () => {
    const stop = subscribeSpaceSelectionPending(() => {
      throw new Error("observer failed");
    });
    try {
      await expect(selectSpace("space-unused", { isCurrent: () => false })).resolves.toBe(false);
      expect(isSpaceSelectionPending()).toBe(false);
      vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error("locked"));
      vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("locked"));
      await expect(selectSpace("space-cleanup-failed")).resolves.toBe(false);
      expect(isSpaceSelectionPending()).toBe(false);
      await expect(selectSpace("space-original")).resolves.toBe(true);
      vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
        if (key === "rakazo.space_id" && value === "space-failed") throw new Error("locked");
      });
      await expect(selectSpace("space-failed")).resolves.toBe(false);
      expect(isSpaceSelectionPending()).toBe(false);
      expect(selectedSpaceId()).toBe("space-original");
    } finally {
      stop();
    }
  });

  it.each(["session", "space", "same space", "API", "round trip"])(
    "does not navigate after a stale %s selection",
    async (boundary) => {
      let release!: () => void;
      vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const open = vi.fn(),
        failure = vi.fn();
      const pending = openSpaceTarget("space-held", open, failure);
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      if (boundary === "session") await restoreSessionToken("other-owner");
      else if (boundary === "API") await saveApiBase("https://replacement.example.test");
      else if (boundary === "round trip") {
        await selectSpace("space-other");
        await selectSpace("space-held");
      } else await selectSpace(boundary === "space" ? "space-new" : "space-held");
      release();
      await pending;
      expect(open).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
      if (boundary === "API") await resetApiBase();
    },
  );

  it("opens only the current selected target and surfaces a current storage failure", async () => {
    const open = vi.fn(),
      failure = vi.fn();
    await openSpaceTarget("space-new", open, failure);
    expect(open).toHaveBeenCalledTimes(1);
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("locked"));
    await openSpaceTarget("space-other", open, failure);
    expect(open).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
  });

  it.each(["clear", "adopt", "load"])(
    "invalidates a pending observation after an external Space %s",
    async (boundary) => {
      let release!: () => void;
      vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const selecting = selectSpace("space-held");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(isSpaceSelectionPending()).toBe(true);
      if (boundary === "clear") await clearSpace();
      else if (boundary === "adopt") await adoptDeletedSpaceFallback("space-new");
      else await loadApiBase();
      expect(isSpaceSelectionPending()).toBe(false);
      release();
      await selecting;
    },
  );

  it("changes the selection generation across A to B to A and sign-out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({})),
    );
    const initial = currentSpaceSelectionGeneration();
    await selectSpace("space-a");
    await selectSpace("space-b");
    await selectSpace("space-a");
    expect(selectedSpaceId()).toBe("space-a");
    expect(currentSpaceSelectionGeneration()).toBeGreaterThanOrEqual(initial + 3);
    const selectedGeneration = currentSpaceSelectionGeneration();
    await signOut();
    expect(currentSpaceSelectionGeneration()).toBeGreaterThan(selectedGeneration);
  });
  it("does not send a captured old bearer after the session changes", async () => {
    await saveSessionToken("fake-session-a");
    const context = await captureApiRequestContext();
    await saveSessionToken("fake-session-b");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(rpc("bots/list", {}, { requestContext: context })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["preferences/update", "preferences/adoptTimezone", "me"])(
    "captures %s without a revoked selected Space while preserving default callers",
    async (procedure) => {
      await saveSessionToken("fake-account-session");
      vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) =>
        key === "rakazo.session_token" ? "fake-account-session" : null,
      );
      await selectSpace("revoked-space");
      const account = await captureApiRequestContext(null);
      const space = await captureApiRequestContext();
      expect(account.headers).toEqual({ authorization: "Bearer fake-account-session" });
      expect(space.headers["x-rakazo-space-id"]).toBe("revoked-space");
      const fetchMock = vi.fn(async (_url: string, options: RequestInit) =>
        new Headers(options.headers).has("x-rakazo-space-id")
          ? rpcErrorResponse(401, "UNAUTHORIZED", "Space access revoked")
          : jsonResponse({ json: { userId: "user-a", spaceId: "default-space", timezone: "UTC" } }),
      );
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        rpc(procedure, { timezone: "UTC" }, { requestContext: account }),
      ).resolves.toEqual({ userId: "user-a", spaceId: "default-space", timezone: "UTC" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(selectedSpaceId()).toBe("revoked-space");
      await expect(snapshotSessionToken()).resolves.toMatchObject({
        ok: true,
        value: "fake-account-session",
      });
      await saveSessionToken("replacement-session");
      await expect(
        rpc(procedure, { timezone: "UTC" }, { requestContext: account }),
      ).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("retains structured RPC conflict data for native recovery classification", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            json: {
              code: "CONFLICT",
              status: 409,
              message: "Instructions changed",
              data: { reason: "instructions_changed" },
            },
          },
          { status: 409 },
        ),
      ),
    );
    await expect(
      rpc("bots/update", { botId: "bot-a", instructions: "new", expectedInstructions: "old" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
      data: { reason: "instructions_changed" },
    });
  });

  it("preserves selected Space identity and its offline cache after an account-scoped Me read", async () => {
    const storage = new Map<string, string>();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    await saveSessionToken("fake-verified-owner");
    await selectSpace("space-b");
    const fetch = vi.fn(async (_url: string, options: RequestInit) =>
      jsonResponse({
        json: {
          userId: "user-a",
          spaceId: new Headers(options.headers).get("x-rakazo-space-id") ?? "default-a",
          timezone: "UTC",
        },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await rpc("me");
    const verifiedB = await persistedIntegrationsCacheScope();
    expect(verifiedB).toMatchObject({
      userId: "user-a",
      spaceId: "space-b",
      selectionId: "space-b",
    });
    const snapshot = { catalog: [], connections: [] };
    writeIntegrationsCache(verifiedB!, snapshot);
    const durableB = storage.get("rakazo.integrations-scope");
    const accountContext = await captureApiRequestContext(null);
    await expect(rpc("me", {}, { requestContext: accountContext })).resolves.toMatchObject({
      spaceId: "default-a",
    });
    fetch.mockRejectedValue(new TypeError("Network request failed"));
    fetch.mockClear();
    const restoredB = await persistedIntegrationsCacheScope();
    expect(restoredB).toMatchObject({
      userId: "user-a",
      spaceId: "space-b",
      selectionId: "space-b",
    });
    expect(readIntegrationsCache(restoredB!)).toEqual(snapshot);
    expect(storage.get("rakazo.integrations-scope")).toBe(durableB);
    expect(selectedSpaceId()).toBe("space-b");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("verifies the default Space only when no Space is selected", async () => {
    const storage = await verifiedScopeStorage();
    await clearSpace();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ json: { userId: "user-a", spaceId: "default-a" } })),
    );
    await rpc("me", {}, { requestContext: await captureApiRequestContext(null) });
    expect(await persistedIntegrationsCacheScope()).toMatchObject({
      userId: "user-a",
      spaceId: "default-a",
      selectionId: null,
    });
    expect(JSON.parse(storage.get("rakazo.integrations-scope")!)).toMatchObject({
      userId: "user-a",
      spaceId: "default-a",
      selectionId: null,
    });
  });

  it("does not claim that a selected Space was verified by a different Space response", async () => {
    const storage = await verifiedScopeStorage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ json: { userId: "user-a", spaceId: "default-a" } })),
    );
    await rpc("me");
    expect(storage.has("rakazo.integrations-scope")).toBe(false);
    expect(await persistedIntegrationsCacheScope()).toBeNull();
    expect(selectedSpaceId()).toBe("space-b");
  });

  it.each(["Space", "ABA", "session", "API"])(
    "does not persist a Me response after %s ownership changes",
    async (kind) => {
      const storage = await verifiedScopeStorage();
      let finish!: (response: Response) => void;
      const fetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetch);
      const request = rpc("me");
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      try {
        if (kind === "Space" || kind === "ABA") await selectSpace("space-c");
        if (kind === "ABA") await selectSpace("space-b");
        if (kind === "session") await saveSessionToken("replacement-owner");
        if (kind === "API") {
          storage.set("rakazo.api_base", "https://replacement.example.test");
          await loadApiBase();
        }
        finish(jsonResponse({ json: { userId: "user-a", spaceId: "space-b" } }));
        await request;
        expect(storage.has("rakazo.integrations-scope")).toBe(false);
        expect(await persistedIntegrationsCacheScope()).toBeNull();
      } finally {
        if (kind === "API") await resetApiBase();
      }
    },
  );

  it.each(["Space", "ABA", "session", "API"])(
    "rechecks %s ownership while a verified identity save waits for its token",
    async (kind) => {
      const storage = await verifiedScopeStorage();
      let holdNextTokenRead = false;
      let release!: (token: string) => void;
      vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
        if (key === "rakazo.session_token" && holdNextTokenRead) {
          holdNextTokenRead = false;
          return new Promise<string>((resolve) => {
            release = resolve;
          });
        }
        return storage.get(key) ?? null;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          holdNextTokenRead = true;
          return jsonResponse({ json: { userId: "user-a", spaceId: "space-b" } });
        }),
      );
      const request = rpc("me");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      let changingSession: Promise<void> | undefined;
      try {
        if (kind === "Space" || kind === "ABA") await selectSpace("space-c");
        if (kind === "ABA") await selectSpace("space-b");
        if (kind === "session") changingSession = saveSessionToken("replacement-owner");
        if (kind === "API") {
          storage.set("rakazo.api_base", "https://replacement.example.test");
          await loadApiBase();
        }
        release("fake-verified-owner");
        await request;
        await changingSession;
        expect(storage.has("rakazo.integrations-scope")).toBe(false);
        expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
          "rakazo.integrations-scope",
          expect.any(String),
        );
      } finally {
        if (kind === "API") await resetApiBase();
      }
    },
  );

  it.each(["Space", "ABA", "session", "API"])(
    "rechecks %s ownership before a queued identity save starts",
    async (kind) => {
      const storage = await verifiedScopeStorage();
      const saveScope = vi.spyOn(SessionModule, "saveVerifiedIntegrationsScope");
      let release!: () => void;
      let writeStarted = false;
      vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
        if (key === "rakazo.integrations-scope" && !writeStarted) {
          writeStarted = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        storage.set(key, value);
      });
      const fetch = vi.fn(async () =>
        jsonResponse({ json: { userId: "user-a", spaceId: "space-b" } }),
      );
      vi.stubGlobal("fetch", fetch);
      const first = rpc("me");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      const queued = rpc("me");
      await vi.waitFor(() => expect(saveScope).toHaveBeenCalledTimes(2));
      // Both calls reached the real scope queue; the first native write still holds it.
      let changingSession: Promise<void> | undefined;
      try {
        if (kind === "Space" || kind === "ABA") await selectSpace("space-c");
        if (kind === "ABA") await selectSpace("space-b");
        if (kind === "session") changingSession = saveSessionToken("replacement-owner");
        if (kind === "API") {
          storage.set("rakazo.api_base", "https://replacement.example.test");
          await loadApiBase();
        }
        release();
        await Promise.all([first, queued]);
        await changingSession;
        expect(
          vi
            .mocked(SecureStore.setItemAsync)
            .mock.calls.filter(([key]) => key === "rakazo.integrations-scope"),
        ).toHaveLength(1);
        if (kind === "session") expect(storage.has("rakazo.integrations-scope")).toBe(false);
      } finally {
        if (kind === "API") await resetApiBase();
      }
    },
  );

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.setItemAsync).mockReset();
    vi.mocked(SecureStore.deleteItemAsync).mockReset();
    vi.mocked(resumeLiveNotifications).mockClear();
    await restoreSessionToken("");
  });

  it("persists a successful sign-in token and sends the native origin", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ token: "session-token" }));
    vi.stubGlobal("fetch", fetchMock);

    await signIn("ada@example.com", "correct horse");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/api/auth/sign-in/email",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json", origin: "coginebot://" },
        body: JSON.stringify({ email: "ada@example.com", password: "correct horse" }),
      }),
    );
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("rakazo.session_token", "session-token");
    expect(resumeLiveNotifications).not.toHaveBeenCalled();
  });

  it("deletes unsent messages left on disk when a new account signs in", async () => {
    const clear = vi.fn();
    configureUnsentSends({
      request: rpc,
      serverReachable: () => true,
      scope: () => null,
      disk: { clear, save: vi.fn() } as unknown as UnsentDisk,
      errorText: String,
      notDelivered: vi.fn(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ token: "session-token" })),
    );
    await signIn("ada@example.com", "correct horse");
    expect(clear).toHaveBeenCalledOnce();
  });

  it("creates an account and persists its session token", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ token: "signup-token" }));
    vi.stubGlobal("fetch", fetchMock);

    await signUp("new@example.com", "correct horse", "New User");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/api/auth/sign-up/email",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json", origin: "coginebot://" },
        body: JSON.stringify({
          email: "new@example.com",
          password: "correct horse",
          name: "New User",
        }),
      }),
    );
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("rakazo.session_token", "signup-token");
  });

  it("loads password recovery capability and requests a server-approved redirect", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          passwordAuth: true,
          sso: null,
          passwordReset: true,
          resetUrl: "https://rakazo.test/reset-password",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(passwordResetCapabilities()).resolves.toEqual({
      passwordAuth: true,
      sso: null,
      passwordReset: true,
      resetUrl: "https://rakazo.test/reset-password",
    });
    await requestPasswordReset("ada@example.test", "https://rakazo.test/reset-password");

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:3100/api/auth/request-password-reset",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          email: "ada@example.test",
          redirectTo: "https://rakazo.test/reset-password",
        }),
      }),
    );
  });

  it("accepts complete pre-SSO capabilities as password-only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          passwordReset: true,
          resetUrl: "https://rakazo.test/reset-password",
          billing: false,
        }),
      ),
    );
    await expect(passwordResetCapabilities()).resolves.toEqual({
      passwordAuth: true,
      sso: null,
      passwordReset: true,
      resetUrl: "https://rakazo.test/reset-password",
      billing: false,
    });
  });

  it("uses original password change and deletion endpoints after account-security 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ status: true }))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchAccountSecurity()).resolves.toEqual({
      hasPassword: true,
      passwordChangeEnabled: true,
      freshOidcAuth: false,
      ssoLinked: false,
      emailDeletion: false,
      sso: null,
    });
    await changePassword("old-password", "new-password");
    await deleteAccount("new-password");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("/api/auth/change-password");
    expect(fetchMock.mock.calls[3]?.[0]).toContain("/api/auth/delete-user");
    expect(JSON.parse(fetchMock.mock.calls[3]?.[1]?.body)).toEqual({ password: "new-password" });
  });

  it.each([401, 500])("does not fall back for account-security HTTP %s", async (status) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({}, { status })),
    );
    await expect(fetchAccountSecurity()).rejects.toThrow();
  });

  it("rejects malformed account-security responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ hasPassword: true })),
    );
    await expect(fetchAccountSecurity()).rejects.toThrow();
  });

  it("rejects a malformed capabilities response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not-json", { status: 200 })),
    );

    await expect(passwordResetCapabilities()).rejects.toThrow();
  });

  it.each([
    {},
    { passwordReset: false, resetUrl: null, sso: null },
    { passwordReset: "false", resetUrl: null },
    { passwordReset: false, resetUrl: "invalid" },
    { passwordReset: false, resetUrl: null, billing: "false" },
    { passwordAuth: "false", sso: null, passwordReset: false, resetUrl: null },
    { passwordAuth: true, passwordReset: false, resetUrl: null, sso: {} },
  ])("rejects malformed successful capability shapes", async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(body)),
    );
    await expect(passwordResetCapabilities()).rejects.toThrow();
  });

  it("changes a password with the bearer session and revokes other sessions", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi.fn(async () => jsonResponse({ status: true }));
    vi.stubGlobal("fetch", fetchMock);

    await changePassword("old-password", "new-password");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/api/auth/change-password",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer session-token" }),
        body: JSON.stringify({
          currentPassword: "old-password",
          newPassword: "new-password",
          revokeOtherSessions: true,
        }),
      }),
    );
  });

  it("keeps the session the server issues after revoking the others", async () => {
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) =>
      key === "rakazo.session_token" ? "session-token" : null,
    );
    await selectInitialSpace("space-default");
    vi.mocked(resumeLiveNotifications).mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ token: "rotated-token", user: { id: "user-1" } })),
    );

    await changePassword("old-password", "new-password");

    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("rakazo.session_token", "rotated-token");
    expect(resumeLiveNotifications).toHaveBeenCalledWith(
      "http://127.0.0.1:3100",
      "rotated-token",
      "space-default",
    );
  });

  it("drops a rotated token when sign-out clears the session before the response", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    await selectSpace("space-default");
    vi.mocked(resumeLiveNotifications).mockClear();
    const { fetchMock, resolveFetch, fetchStarted } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);

    const pending = changePassword("old-password", "new-password");
    await fetchStarted;
    await clearSessionToken();
    resolveFetch(jsonResponse({ token: "rotated-token", user: { id: "user-1" } }));
    await pending;

    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
      "rakazo.session_token",
      "rotated-token",
    );
    expect(resumeLiveNotifications).not.toHaveBeenCalled();
  });

  it("keeps the rotated token when the session store is unreadable at response time", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    const { fetchMock, resolveFetch, fetchStarted } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);

    const pending = changePassword("old-password", "new-password");
    await fetchStarted;
    vi.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error("keychain locked"));
    resolveFetch(jsonResponse({ token: "rotated-token", user: { id: "user-1" } }));
    await pending;

    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("rakazo.session_token", "rotated-token");
  });

  it("keeps the rotated token in memory and reports a failed keychain write", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ token: "rotated-token", user: { id: "user-1" } })),
    );
    vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error("keychain unavailable"));

    await expect(changePassword("old-password", "new-password")).rejects.toThrow(
      "keychain unavailable",
    );

    await expect(authHeaders()).resolves.toMatchObject({ authorization: "Bearer rotated-token" });
  });

  it("resumes live notifications with the rotated token when the keychain write fails", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    await selectSpace("space-default");
    vi.mocked(resumeLiveNotifications).mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ token: "rotated-token", user: { id: "user-1" } })),
    );
    vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error("keychain unavailable"));

    await expect(changePassword("old-password", "new-password")).rejects.toThrow(
      "keychain unavailable",
    );

    expect(resumeLiveNotifications).toHaveBeenCalledWith(
      "http://127.0.0.1:3100",
      "rotated-token",
      "space-default",
    );
  });

  it("drops a rotated token when the server changes before the response", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    await selectSpace("space-default");
    vi.mocked(resumeLiveNotifications).mockClear();
    const { fetchMock, resolveFetch, fetchStarted } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);

    const pending = changePassword("old-password", "new-password");
    try {
      await fetchStarted;
      await expect(saveApiBase("https://second-server.example")).resolves.toMatchObject({
        ok: true,
      });
      resolveFetch(jsonResponse({ token: "rotated-token", user: { id: "user-1" } }));
      await pending;

      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:3100/api/auth/change-password",
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: "Bearer session-token" }),
        }),
      );
      expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
        "rakazo.session_token",
        "rotated-token",
      );
      expect(resumeLiveNotifications).not.toHaveBeenCalled();
    } finally {
      await resetApiBase();
    }
  });

  it("does not send a password or bearer token to a persisted public HTTP server", async () => {
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.api_base") return "http://app.example.test";
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    const fetchMock = vi.fn(async () => jsonResponse({ status: true }));
    vi.stubGlobal("fetch", fetchMock);

    await loadApiBase();
    await changePassword("old-password", "new-password");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/api/auth/change-password",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer session-token" }),
      }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringMatching(/^http:\/\/app\.example\.test/),
      expect.anything(),
    );
  });

  it("starts notifications only after the inbox selects the default space", async () => {
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) =>
      key === "rakazo.session_token" ? "session-token" : null,
    );

    await expect(selectInitialSpace("space-default")).resolves.toBe(true);

    expect(selectedSpaceId()).toBe("space-default");
    expect(resumeLiveNotifications).toHaveBeenCalledWith(
      "http://127.0.0.1:3100",
      "session-token",
      "space-default",
    );
  });

  it("surfaces the server message and does not persist a failed sign-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "Invalid credentials" }, { status: 401 })),
    );

    await expect(signIn("ada@example.com", "wrong")).rejects.toThrow("Invalid credentials");
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it("does not retain an oversized sign-in response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { token: "must-not-be-read" },
          { headers: { "content-length": String(MAX_MOBILE_AUTH_RESPONSE_BYTES + 1) } },
        ),
      ),
    );

    await expect(signIn("ada@example.com", "correct horse")).rejects.toThrow(
      new Error("Something went wrong. Try again."),
    );
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it("maps a sign-up validation dump to field copy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            code: "VALIDATION_ERROR",
            message:
              "[body.email] Invalid email address; [body.password] Too small: expected string to have >=1 characters",
          },
          { status: 400 },
        ),
      ),
    );

    await expect(signUp("ada", "", "Ada")).rejects.toThrow(new Error("Enter a valid email"));
  });

  it("says the server is unreachable instead of the native fetch failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError(
          "fetch failed: UnexpectedException: Could not connect to the server. (at ExpoModulesCore/Promise.swift:56)",
        );
      }),
    );

    await expect(signIn("ada@example.com", "correct horse")).rejects.toThrow(
      new Error("Could not reach the server"),
    );
    await expect(rpc("bots/list")).rejects.toThrow(new Error("Could not reach the server"));
  });

  it("times out and cancels a stalled sign-in response body", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ cancel }))),
    );

    const pending = signIn("ada@example.com", "correct horse");
    const rejection = expect(pending).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(8_000);

    await rejection;
    expect(cancel).toHaveBeenCalledOnce();
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it("reports an rpc that hit its timeout as a timeout, not as a canceled fetch", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("fetch failed: FetchRequestCanceledException")),
            );
          }),
      ),
    );

    const pending = rpc("computer/status", { botId: "bot" });
    const rejection = expect(pending).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
  });

  it("reports a stalled rpc response body as a timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ cancel }))),
    );

    const pending = rpc("computer/status", { botId: "bot" });
    const rejection = expect(pending).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports a caller's cancellation with the caller's reason", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("fetch failed: FetchRequestCanceledException")),
            );
          }),
      ),
    );

    const external = new AbortController();
    const pending = rpc("computer/status", { botId: "bot" }, { signal: external.signal });
    const rejection = expect(pending).rejects.toThrow("screen closed");
    await vi.advanceTimersByTimeAsync(0);
    external.abort(new Error("screen closed"));
    await rejection;
  });

  it("lets a call opt into a longer timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi.fn(
      (_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          setTimeout(() => resolve(new Response(JSON.stringify({ json: { ok: true } }))), 20_000);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = rpc<{ ok: boolean }>("computer/boot", { botId: "bot" }, { timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("publishes only reachability transitions and preserves transport causes", async () => {
    const changed = vi.fn();
    const unsubscribe = subscribeServerReachable(changed);
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError("Network request failed"))
        .mockResolvedValueOnce(rpcErrorResponse(404, "NOT_FOUND", "Bot does not exist")),
    );
    try {
      expect(isServerUnreachable(await rpc("bots/list").catch((error) => error))).toBe(true);
      expect(isServerReachable()).toBe(false);
      await expect(rpc("bots/get")).rejects.toThrow("Bot does not exist");
      expect(isServerReachable()).toBe(true);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("counts an rpc timeout as unreachable and a reopened live connection as reachable again", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("fetch failed: FetchRequestCanceledException")),
            );
          }),
      ),
    );
    const pending = rpc("threads/get", { botId: "bot" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(isServerUnreachable(await pending)).toBe(true);
    expect(isServerReachable()).toBe(false);

    const reachableAgain = vi.fn();
    const unsubscribe = subscribeServerReachable(reachableAgain);
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(new ReadableStream({ start: (c) => c.close() }))),
      );
      await subscribeThread({ botId: "bot" }, -1, vi.fn(), new AbortController().signal);
      expect(isServerReachable()).toBe(true);
      expect(reachableAgain).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("clears the local session even when the sign-out request fails", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("offline"))),
    );

    await expect(signOut()).resolves.toBe(true);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.session_token");
  });

  it("finishes sign-out when a settings refresh gets a 401 during the local wipe", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await saveSessionToken("synthetic-session");
    await selectSpace("space-a");
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith("/unregisterPush") || url.endsWith("/sign-out")
        ? jsonResponse({ json: null })
        : rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const changes = vi.fn();
    const stop = subscribeSelectedSpace(changes);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
      if (key === "rakazo.session_token") {
        await rpc("usage/summary").catch(() => undefined);
      }
    });
    try {
      await expect(signOut()).resolves.toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/rpc/notifications/unregisterPush",
        "/api/auth/sign-out",
        "/rpc/usage/summary",
      ]);
      expect(changes).toHaveBeenCalledOnce();
      expect(selectedSpaceId()).toBeNull();
      expect(storage.has("rakazo.space_id")).toBe(false);
    } finally {
      stop();
      await clearSpace();
    }
  });

  it.each([200, 503])(
    "reports a provisional Space until the recovery probe settles (%i)",
    async (status) => {
      mockSecureStore(new Map());
      await saveSessionToken("synthetic-session");
      await selectSpace("space-a");
      const probe = deferredFetch();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url.endsWith("/spaces/list")
            ? probe.fetchMock()
            : rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"),
        ),
      );
      const events: boolean[] = [];
      const stop = subscribeSpaceSelectionPending(() => events.push(isSpaceSelectionSettled()));
      const request = rpc("integrationSetup/get").catch(() => undefined);
      try {
        await probe.fetchStarted;
        expect(selectedSpaceId()).toBeNull();
        expect(isSpaceSelectionSettled()).toBe(false);
        probe.resolveFetch(
          status === 200 ? jsonResponse({ json: [] }) : rpcErrorResponse(503, "BUSY", "Busy"),
        );
        await request;
        expect(events).toEqual([false, true]);
        expect(isSpaceSelectionSettled()).toBe(true);
        expect(selectedSpaceId()).toBe(status === 200 ? null : "space-a");
      } finally {
        stop();
        probe.resolveFetch(jsonResponse({ json: [] }));
        await request;
        await clearSpace();
      }
    },
  );

  it("does not restore a Space after sign-out clears a pending recovery", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await saveSessionToken("synthetic-session");
    await selectSpace("space-a");
    const probe = deferredFetch();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/usage/summary"))
          return rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized");
        if (url.endsWith("/spaces/list")) return probe.fetchMock();
        return jsonResponse({ json: null });
      }),
    );
    const pending = rpc("usage/summary").catch((error) => error);
    try {
      await probe.fetchStarted;
      await expect(signOut()).resolves.toBe(true);
      const generation = currentSpaceSelectionGeneration();
      probe.resolveFetch(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
      await expect(pending).resolves.toMatchObject({ status: 401 });
      expect(selectedSpaceId()).toBeNull();
      expect(currentSpaceSelectionGeneration()).toBe(generation);
      expect(storage.has("rakazo.space_id")).toBe(false);
    } finally {
      await clearSpace();
    }
  });

  it("unregisters push delivery before invalidating the session", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ json: null }))
      .mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    await signOut();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:3100/rpc/notifications/unregisterPush",
      "http://127.0.0.1:3100/api/auth/sign-out",
    ]);
  });

  it("sends sign-out with a JSON body so the server ends the session", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ json: null }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);

    await signOut();

    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(init.headers).toMatchObject({ "content-type": "application/json" });
    expect(init.body).toBe("{}");
  });

  it("continues sign-out when push unregistration times out", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        (_url, options: RequestInit) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      )
      .mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    const pending = signOut();
    await vi.advanceTimersByTimeAsync(8_000);
    await pending;

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:3100/rpc/notifications/unregisterPush",
      "http://127.0.0.1:3100/api/auth/sign-out",
    ]);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.session_token");
  });

  it("clears the local session when the sign-out request stalls", async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ json: null }))
      .mockImplementationOnce(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", fetchMock);

    const pending = signOut();
    await vi.advanceTimersByTimeAsync(8_000);
    await pending;

    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.session_token");
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.space_id");
  });

  it("unregisters push delivery before deleting the account", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ json: null }))
      .mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    await deleteAccount("correct horse");

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:3100/rpc/notifications/unregisterPush",
      "http://127.0.0.1:3100/api/auth/delete-user",
    ]);
  });

  it("sends authenticated RPC input and reports structured RPC errors", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ json: { ok: true } }))
      .mockResolvedValueOnce(rpcErrorResponse(404, "NOT_FOUND", "Bot does not exist"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc<{ ok: boolean }>("bots/get", { botId: "bot-1" })).resolves.toEqual({
      ok: true,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:3100/rpc/bots/get",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer session-token" }),
        body: JSON.stringify({ json: { botId: "bot-1" } }),
      }),
    );
    await expect(rpc("bots/get", { botId: "missing" })).rejects.toThrow("Bot does not exist");
  });

  it("shows the server's message instead of the procedure name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(400, "BAD_REQUEST", "Connect a model to start a run.")),
    );

    await expect(rpc("bots/create", { name: "Ada" })).rejects.toThrow(
      new Error("Connect a model to start a run."),
    );
  });

  it.each([
    ["an empty", new Response(null, { status: 404 })],
    [
      "an HTML",
      new Response("<html>Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
    ],
  ])("reports a failure with %s body without a parser error", async (_body, response) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    await expect(rpc("bots/create", { name: "Ada" })).rejects.toThrow(
      new Error("Something went wrong. Try again."),
    );
  });

  it("keeps the Space when a non-401 failure mentions unauthorized", async () => {
    const store = new Map<string, string>();
    mockSecureStore(store);
    await selectSpace("space-support");
    const fetchMock = vi.fn(async () =>
      rpcErrorResponse(400, "BAD_REQUEST", "Model server returned 401 Unauthorized"),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc("models/probeOpenAiCompatible", {})).rejects.toThrow(
      "Model server returned 401 Unauthorized",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(selectedSpaceId()).toBe("space-support");
    expect(store.get("rakazo.space_id")).toBe("space-support");
  });

  it("blocks messages, attachments and Page routine runs when AI sharing is declined", async () => {
    vi.mocked(promptAiConsent).mockResolvedValue(false);
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        json: {
          scope: "account-space",
          version: "2026-09-14",
          recipients: [
            { key: "provider", name: "Example AI", use: "model", detail: "", allowed: false },
          ],
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const proc of ["threads/send", "artifacts/create", "routines/create"]) {
      await expect(rpc(proc, { botId: "bot-1", text: "private content" })).rejects.toThrow(
        "AI data sharing",
      );
    }
    await expect(
      rpc("routines/runFromPage", {
        pageId: "page-1",
        version: 1,
        routineId: "r1",
        revision: "a".repeat(64),
      }),
    ).rejects.toThrow("AI data sharing");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body)).json).toEqual({
      routineId: "r1",
      uses: ["model", "memory"],
    });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toContain("/rpc/aiConsent/status");
      expect(init?.body).not.toContain("private content");
    }
  });

  it("blocks an atomic image send if a mentioned routine's model has not been authorized", async () => {
    vi.mocked(promptAiConsent).mockResolvedValue(false);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const query = JSON.parse(String(init?.body)).json;
      return jsonResponse({
        json: {
          scope: "account-space",
          version: "2026-09-14",
          recipients: [
            {
              key: query.routineId ? "routine-model" : "thread-model",
              name: "Example AI",
              use: "model",
              detail: "",
              allowed: !query.routineId,
            },
          ],
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      rpc("threads/sendWithRoutines", {
        botId: "bot-1",
        routineIds: ["routine-1"],
        artifactIds: ["image-1"],
        text: "private content",
      }),
    ).rejects.toThrow("AI data sharing");
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/rpc/aiConsent/status",
      "/rpc/aiConsent/status",
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).json)).toEqual([
      { botId: "bot-1", uses: ["model", "memory"] },
      { routineId: "routine-1", uses: ["model", "memory"] },
    ]);
  });

  it.each([true, false])("explains the mobile upgrade requirement with JSON=%s", async (json) => {
    const fetchMock = vi.fn(async () =>
      json
        ? rpcErrorResponse(404, "NOT_FOUND", "Not found")
        : new Response("404 Not Found", { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(rpc("threads/send", { botId: "bot" })).rejects.toThrow("Update your server");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["throws", "rejects", "stalls"])(
    "reports the upgrade message when body cancellation %s",
    async (mode) => {
      const cancel = vi.fn(() => {
        if (mode === "throws") throw new Error("cancel failed");
        if (mode === "rejects") return Promise.reject(new Error("cancel failed"));
        return new Promise<void>(() => {});
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ status: 404, body: { cancel } })),
      );
      await expect(rpc("threads/send", { botId: "bot" })).rejects.toThrow("Update your server");
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("records mobile consent before submitting and uses the deployment policy URL", async () => {
    vi.mocked(promptAiConsent).mockResolvedValue(true);
    const calls: string[] = [];
    const recipient = {
      key: "provider",
      name: "Example AI",
      use: "model",
      detail: "",
      allowed: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        return jsonResponse({
          json: path.endsWith("/status")
            ? {
                scope: "account-space",
                version: "2026-09-14",
                recipients: [recipient],
                privacyUrl: "https://example.com/privacy",
              }
            : { ok: true },
        });
      }),
    );
    await rpc("threads/send", { botId: "bot-1", text: "authorized content" });
    expect(calls).toEqual(["/rpc/aiConsent/status", "/rpc/aiConsent/allow", "/rpc/threads/send"]);
    expect(promptAiConsent).toHaveBeenLastCalledWith(recipient, "https://example.com/privacy");
  });

  it("coalesces concurrent mobile consent checks before sending each request once", async () => {
    vi.mocked(promptAiConsent).mockClear();
    vi.mocked(promptAiConsent).mockResolvedValue(true);
    const calls: string[] = [];
    const recipient = {
      key: "provider",
      name: "Example AI",
      use: "model",
      detail: "",
      allowed: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path.endsWith("/status"))
          return jsonResponse({
            json: {
              scope: "account-space",
              version: "2026-09-14",
              recipients: [recipient],
            },
          });
        return jsonResponse({ json: { ok: true } });
      }),
    );

    await Promise.all([
      rpc("threads/send", { botId: "bot-1", text: "first" }),
      rpc("threads/send", { botId: "bot-1", text: "second" }),
    ]);

    expect(promptAiConsent).toHaveBeenCalledTimes(1);
    expect(calls.filter((path) => path.endsWith("/aiConsent/status"))).toHaveLength(2);
    expect(calls.filter((path) => path.endsWith("/aiConsent/allow"))).toHaveLength(1);
    expect(calls.filter((path) => path.endsWith("/threads/send"))).toHaveLength(2);
  });

  it("coalesces a concurrent refusal without granting or replaying the action", async () => {
    vi.mocked(promptAiConsent).mockClear();
    vi.mocked(promptAiConsent).mockResolvedValue(false);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        return jsonResponse({
          json: {
            scope: "account-space",
            version: "2026-09-14",
            recipients: [
              {
                key: "provider",
                name: "Example AI",
                use: "model",
                detail: "",
                allowed: false,
              },
            ],
          },
        });
      }),
    );

    const results = await Promise.allSettled([
      rpc("threads/send", { botId: "bot-1", text: "keep this draft" }),
      rpc("threads/send", { botId: "bot-1", text: "keep this draft" }),
    ]);

    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(promptAiConsent).toHaveBeenCalledTimes(1);
    expect(calls.filter((path) => path.endsWith("/aiConsent/allow"))).toHaveLength(0);
    expect(calls.filter((path) => path.endsWith("/threads/send"))).toHaveLength(0);
  });

  it("rejects an oversized RPC response before parsing it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { json: { ok: true } },
          { headers: { "content-length": String(MAX_MOBILE_RPC_RESPONSE_BYTES + 1) } },
        ),
      ),
    );

    await expect(rpc("bots/get")).rejects.toThrow(new Error("Something went wrong. Try again."));
  });

  it("shares the selected space with direct API requests", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("session-token");
    await selectSpace("space-support");

    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });
  });

  it("does not switch spaces when the selection cannot be persisted", async () => {
    await expect(selectSpace("space-support")).resolves.toBe(true);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id") throw new Error("device locked");
    });

    await expect(selectSpace("space-social")).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-support");

    vi.mocked(SecureStore.setItemAsync).mockReset();
    await selectSpace("");
  });

  it("does not switch spaces when stale recovery cannot be cleared", async () => {
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback") throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_rollback" && value === "") throw new Error("device locked");
    });

    await expect(selectSpace("space-social")).resolves.toBe(false);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith("rakazo.space_id", "space-social");
    expect(selectedSpaceId()).toBe("space-support");

    vi.mocked(SecureStore.setItemAsync).mockReset();
    vi.mocked(SecureStore.deleteItemAsync).mockReset();
    await selectSpace("");
  });

  it("refuses sign-in when a previous space cannot be cleared", async () => {
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback") throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_rollback" && value === "") throw new Error("device locked");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ token: "new-session-token" })),
    );

    await expect(signIn("ada@example.com", "correct horse")).rejects.toThrow(
      "Could not clear the previous space",
    );
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
      "rakazo.session_token",
      "new-session-token",
    );
    expect(selectedSpaceId()).toBe("space-support");

    vi.mocked(SecureStore.setItemAsync).mockReset();
    vi.mocked(SecureStore.deleteItemAsync).mockReset();
    await selectSpace("");
  });

  it("clears server-specific session and space state when the API endpoint changes", async () => {
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockClear();

    await expect(saveApiBase("https://second-server.example")).resolves.toMatchObject({ ok: true });

    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.session_token");
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("rakazo.space_id");
    await resetApiBase();
  });

  it("refuses to switch endpoints when SecureStore cannot clear credentials", async () => {
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error("device locked"));
    vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error("device locked"));

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not clear the previous server session",
    });
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
      "rakazo.api_base",
      "https://second-server.example",
    );
  });

  it("restores notifications to the selected space when endpoint rollback succeeds", async () => {
    const previousApiBase = currentApiBase();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    await selectSpace("space-social");
    await selectSpace("space-support");
    vi.mocked(resumeLiveNotifications).mockClear();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id") throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.session_token" || (key === "rakazo.space_id" && value === "")) {
        throw new Error("device locked");
      }
    });

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not clear the previous server session",
    });
    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
      "rakazo.api_base",
      "https://second-server.example",
    );
    expect(resumeLiveNotifications).toHaveBeenCalledWith(
      previousApiBase,
      "session-token",
      "space-support",
    );
  });

  it("restores the avatar style when an endpoint switch rolls the session back", async () => {
    await saveAvatarStyle("organic");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    await selectSpace("space-support");
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.api_base") throw new Error("device locked");
    });

    try {
      await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
        ok: false,
        error: "Could not save the server URL",
      });
      expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(AVATAR_STYLE_KEY);
      expect(SecureStore.setItemAsync).toHaveBeenCalledWith(AVATAR_STYLE_KEY, "organic");
      expect(getCachedAvatarStyle()).toBe("organic");
      await expect(authHeaders()).resolves.toEqual({
        authorization: "Bearer session-token",
        "x-rakazo-space-id": "space-support",
      });
    } finally {
      vi.mocked(SecureStore.setItemAsync).mockReset();
      vi.mocked(SecureStore.deleteItemAsync).mockReset();
      await clearAvatarStyle();
    }
  });

  it("restores credentials when the new endpoint cannot be persisted", async () => {
    const previous = currentApiBase();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    await selectSpace("space-support");
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.api_base") throw new Error("device locked");
    });

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not save the server URL",
    });
    expect(currentApiBase()).toBe(previous);
    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });
  });

  it("restores a persisted space when its initial load failed", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    await loadApiBase();
    const previous = currentApiBase();
    let spaceReads = 0;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key !== "rakazo.space_id") return null;
      spaceReads += 1;
      if (spaceReads === 1) throw new Error("device locked");
      return "space-support";
    });
    await loadApiBase();
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.api_base") throw new Error("device locked");
    });

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not save the server URL",
    });
    expect(currentApiBase()).toBe(previous);
    await expect(authHeaders()).resolves.toEqual({
      "x-rakazo-space-id": "space-support",
    });
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("rakazo.space_id", "space-support");
  });

  it("refuses an endpoint switch when the active space cannot be snapshotted", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    await loadApiBase();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id") throw new Error("device locked");
      return null;
    });
    await loadApiBase();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not clear the previous server session",
    });
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it("preserves credentials when the active session cannot be snapshotted", async () => {
    await saveSessionToken("session-token");
    await selectSpace("space-support");
    vi.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error("device locked"));
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    const previous = currentApiBase();
    const next =
      previous === "https://second-server.example"
        ? "https://third-server.example"
        : "https://second-server.example";

    await expect(saveApiBase(next)).resolves.toEqual({
      ok: false,
      error: "Could not clear the previous server session",
    });
    expect(currentApiBase()).toBe(previous);
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();

    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) =>
      key === "rakazo.session_token" ? "session-token" : null,
    );
    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });
  });

  it("keeps an invalidated empty session fail closed during credential rollback", async () => {
    await saveSessionToken("session-token");
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.session_token" && value === "") throw new Error("device locked");
    });
    await expect(clearSessionToken()).resolves.toBe(false);
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("stale-session-token");
    const previous = currentApiBase();
    const next =
      previous === "https://second-server.example"
        ? "https://third-server.example"
        : "https://second-server.example";

    await expect(saveApiBase(next)).resolves.toEqual({
      ok: false,
      error: "Could not clear the previous server session",
    });
    expect(currentApiBase()).toBe(previous);
    await expect(snapshotSessionToken()).resolves.toEqual({ ok: true, value: "" });

    await saveSessionToken("session-token");
  });

  it("keeps the in-memory session across consecutive failed endpoint switches", async () => {
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id") throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.session_token" || (key === "rakazo.space_id" && value === "")) {
        throw new Error("device locked");
      }
    });

    await expect(saveApiBase("https://second-server.example")).resolves.toMatchObject({
      ok: false,
    });
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    await expect(saveApiBase("https://third-server.example")).resolves.toMatchObject({ ok: false });

    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(
      "rakazo.api_base",
      expect.stringMatching(/second-server|third-server/),
    );
  });

  it("restores credentials when resetting the endpoint cannot be persisted", async () => {
    await saveApiBase("https://second-server.example");
    const previous = currentApiBase();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "session-token";
      return null;
    });
    await selectSpace("space-support");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.api_base") throw new Error("device locked");
    });

    await expect(resetApiBase()).resolves.toEqual({
      ok: false,
      error: "Could not clear the custom server URL",
    });
    expect(currentApiBase()).toBe(previous);
    await expect(authHeaders()).resolves.toEqual({
      authorization: "Bearer session-token",
      "x-rakazo-space-id": "space-support",
    });

    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.setItemAsync).mockReset();
    vi.mocked(SecureStore.deleteItemAsync).mockReset();
    await resetApiBase();
  });

  it("recovers a deleted-space fallback over a stale saved selection after restart", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-deleted"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id") throw new Error("device locked");
      storage.set(key, value);
    });
    await loadApiBase();

    await expect(selectSpace("space-personal")).resolves.toBe(false);
    await expect(adoptDeletedSpaceFallback("space-personal")).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-personal");
    // Stale deleted id is cleared even while the replacement write stays locked.
    expect(storage.has("rakazo.space_id")).toBe(false);
    expect(storage.get("rakazo.space_rollback")).toBe(
      JSON.stringify({ apiBase: "http://127.0.0.1:3100", spaceId: "space-personal" }),
    );

    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();
    expect(restartedApi.selectedSpaceId()).toBe("space-personal");
    expect(storage.get("rakazo.space_id")).toBe("space-personal");
    expect(storage.has("rakazo.space_rollback")).toBe(false);
  });

  it("clears a deleted selection when every SecureStore write fails after delete", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-deleted"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async () => {
      throw new Error("device locked");
    });
    await loadApiBase();

    await expect(selectSpace("space-personal")).resolves.toBe(false);
    await expect(adoptDeletedSpaceFallback("space-personal")).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-personal");
    expect(storage.has("rakazo.space_id")).toBe(false);
    expect(storage.has("rakazo.space_rollback")).toBe(false);

    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();
    // Cleared selection lets startup fall through to the server default.
    expect(restartedApi.selectedSpaceId()).toBeNull();
    await expect(restartedApi.selectInitialSpace("space-personal")).resolves.toBe(true);
    expect(restartedApi.selectedSpaceId()).toBe("space-personal");
    expect(storage.get("rakazo.space_id")).toBe("space-personal");
  });

  it("drops a stale deleted selection when rollback recovery cannot rewrite SPACE_KEY", async () => {
    const storage = new Map<string, string>([
      ["rakazo.space_id", "space-deleted"],
      [
        "rakazo.space_rollback",
        JSON.stringify({ apiBase: "http://127.0.0.1:3100", spaceId: "space-personal" }),
      ],
    ]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async () => {
      throw new Error("device locked");
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();

    expect(restartedApi.selectedSpaceId()).toBe("space-personal");
    expect(storage.has("rakazo.space_id")).toBe(false);
    expect(storage.get("rakazo.space_rollback")).toBe(
      JSON.stringify({ apiBase: "http://127.0.0.1:3100", spaceId: "space-personal" }),
    );
  });

  it("recovers after restart when SecureStore could neither write nor clear after delete", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async () => {
      throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async () => {
      throw new Error("device locked");
    });
    await loadApiBase();

    await expect(selectSpace("space-personal")).resolves.toBe(false);
    await expect(adoptDeletedSpaceFallback("space-personal")).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-personal");
    expect(storage.get("rakazo.space_id")).toBe("space-deleted");

    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();
    expect(restartedApi.selectedSpaceId()).toBe("space-deleted");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(jsonResponse({ json: { spaces: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(restartedApi.rpc("spaces/list")).resolves.toEqual({ spaces: [] });
    expect(restartedApi.selectedSpaceId()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-deleted");
    expect(fetchMock.mock.calls[1]![1].headers["x-rakazo-space-id"]).toBeUndefined();
  });

  it("does not let a stale rollback override a saved deleted-space fallback", async () => {
    const apiBase = "http://127.0.0.1:3100";
    const storage = new Map<string, string>([
      ["rakazo.space_id", "space-deleted"],
      ["rakazo.space_rollback", JSON.stringify({ apiBase, spaceId: "space-old" })],
    ]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback") throw new Error("device locked");
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      // clearStoredValue falls back to writing ""; keep that failing for rollback
      // so only an overwrite of the rollback payload can neutralize it.
      if (key === "rakazo.space_rollback" && value === "") throw new Error("device locked");
      storage.set(key, value);
    });
    await loadApiBase();

    await expect(adoptDeletedSpaceFallback("space-personal")).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-personal");
    expect(storage.get("rakazo.space_id")).toBe("space-personal");
    // Neutralization overwrote the stale rollback; best-effort clear may leave
    // the matching recovery payload when delete/empty writes stay locked.
    expect(storage.get("rakazo.space_rollback")).toBe(
      JSON.stringify({ apiBase, spaceId: "space-personal" }),
    );

    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();
    expect(restartedApi.selectedSpaceId()).toBe("space-personal");
    expect(storage.get("rakazo.space_id")).toBe("space-personal");
  });

  it("does not write SPACE_KEY beside a stale rollback when neutralization fails", async () => {
    const apiBase = "http://127.0.0.1:3100";
    const storage = new Map<string, string>([
      ["rakazo.space_id", "space-deleted"],
      ["rakazo.space_rollback", JSON.stringify({ apiBase, spaceId: "space-old" })],
    ]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async () => {
      throw new Error("device locked");
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_rollback") throw new Error("device locked");
      // Block recoverSpaceRollback during loadApiBase, and block SPACE_KEY clears.
      // Writes of the new fallback id would succeed — the bug was doing that write
      // before neutralization, then failing to undo it.
      if (key === "rakazo.space_id" && (value === "" || value === "space-old")) {
        throw new Error("device locked");
      }
      storage.set(key, value);
    });
    await loadApiBase();

    await expect(adoptDeletedSpaceFallback("space-personal")).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-personal");
    // Must not leave the new selection durable beside the stale rollback.
    expect(storage.get("rakazo.space_id")).toBe("space-deleted");
    expect(storage.get("rakazo.space_rollback")).toBe(
      JSON.stringify({ apiBase, spaceId: "space-old" }),
    );

    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_rollback") throw new Error("device locked");
      storage.set(key, value);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();
    // Restart may still recover the old rollback target, but must not have
    // replaced a newer SPACE_KEY fallback with it.
    expect(restartedApi.selectedSpaceId()).toBe("space-old");
    expect(storage.get("rakazo.space_id")).toBe("space-old");
  });

  it("keeps the Space selection when unauthorized is a session failure", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "expired-token";
      return storage.get(key) ?? null;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();
    expect(selectedSpaceId()).toBe("space-support");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc("spaces/list")).rejects.toThrow("Unauthorized");
    expect(selectedSpaceId()).toBe("space-support");
    expect(storage.get("rakazo.space_id")).toBe("space-support");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-support");
    expect(fetchMock.mock.calls[1]![1].headers["x-rakazo-space-id"]).toBeUndefined();
  });

  it("keeps a Space selected during unauthorized recovery when the retry succeeds", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();

    let resolveRetry!: (value: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRetry = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const pending = rpc("spaces/list");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(selectSpace("space-new")).resolves.toBe(true);
    resolveRetry(jsonResponse({ json: { spaces: [] } }));

    await expect(pending).resolves.toEqual({ spaces: [] });
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
  });

  it("keeps a Space selected during unauthorized recovery when the retry fails", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();

    let resolveRetry!: (value: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRetry = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const pending = rpc("spaces/list");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(selectSpace("space-new")).resolves.toBe(true);
    resolveRetry(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));

    await expect(pending).rejects.toThrow("Unauthorized");
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
  });

  it("ignores a 401 from a request sent before the user switched Spaces", async () => {
    const storage = signedInSpaceStore("space-a");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();
    expect(selectedSpaceId()).toBe("space-a");

    let resolveStale!: (value: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveStale = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stale = rpc("bots/list");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-a");
    await expect(selectSpace("space-b")).resolves.toBe(true);
    resolveStale(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));

    // The stale request fails without probing or touching the new selection;
    // Space B's own requests run recovery if B is itself inaccessible.
    await expect(stale).rejects.toThrow("Unauthorized");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(selectedSpaceId()).toBe("space-b");
    expect(storage.get("rakazo.space_id")).toBe("space-b");
  });

  it("ignores a stale 401 after switching away and back to the same Space", async () => {
    const storage = signedInSpaceStore("space-a");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();
    expect(selectedSpaceId()).toBe("space-a");

    let resolveStale!: (value: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveStale = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stale = rpc("bots/list");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-a");
    await expect(selectSpace("space-b")).resolves.toBe(true);
    await expect(selectSpace("space-a")).resolves.toBe(true);
    resolveStale(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));

    // ID-only matching would treat this obsolete Space A response as current
    // after A → B → A; the selection epoch must keep recovery from clearing
    // the newer Space A selection.
    await expect(stale).rejects.toThrow("Unauthorized");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(selectedSpaceId()).toBe("space-a");
    expect(storage.get("rakazo.space_id")).toBe("space-a");
  });

  it("restores a rejected editor only after a fresh same-owner Me proof", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-rejected-editor-token");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "draft-space",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const content: RejectedDraftContent = {
      text: "Unsent editor text",
      attachments: [{ name: "notes.txt", mimeType: "text/plain", contentBase64: "ZmlsZQ==" }],
    };
    const stop = registerRejectedSessionDraftCapture(() => ({
      scope,
      sessionGeneration: generation,
      content,
    }));
    const restored = vi.fn(() => true);
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
      );
      await expect(rpc("me")).rejects.toThrow("Unauthorized");
      expect(await SessionModule.loadSessionToken()).toBe("");
      await saveSessionToken("synthetic-restored-editor-token");
      await SessionModule.saveVerifiedIntegrationsScope(SessionModule.currentSessionGeneration(), {
        apiBase: scope.apiBase,
        userId: scope.userId,
        spaceId: scope.spaceId,
        selectionId: null,
      });
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).not.toHaveBeenCalled();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await rpc("me");
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(true);
      expect(restored).toHaveBeenCalledWith(content);
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).toHaveBeenCalledOnce();
    } finally {
      stop();
      discardRejectedSessionDraft();
    }
  });

  it("discards a rejected editor after a different authenticated Me owner even if the old owner returns", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-rejected-editor-token");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "draft-space",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const stop = registerRejectedSessionDraftCapture(() => ({
      scope,
      sessionGeneration: generation,
      content: { text: "Owner-only draft", attachments: [] },
    }));
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
      );
      await expect(rpc("me")).rejects.toThrow();
      await saveSessionToken("synthetic-different-owner-token");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({ json: { userId: "different-owner", spaceId: scope.spaceId } }),
        ),
      );
      await rpc("me");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await rpc("me");
      const restored = vi.fn(() => true);
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).not.toHaveBeenCalled();
    } finally {
      stop();
      discardRejectedSessionDraft();
    }
  });

  it("discards a rejected editor across an actual API A-to-B-to-A reload without a session change", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-rejected-editor-token");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "draft-space",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const stop = registerRejectedSessionDraftCapture(() => ({
      scope,
      sessionGeneration: generation,
      content: { text: "API-owned draft", attachments: [] },
    }));
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
      );
      await expect(rpc("me")).rejects.toThrow();
      await saveSessionToken("synthetic-restored-editor-token");
      const authenticated = SessionModule.currentSessionGeneration();
      storage.set("rakazo.api_base", "https://replacement.example.test");
      await loadApiBase();
      storage.delete("rakazo.api_base");
      await loadApiBase();
      expect(currentApiBase()).toBe(scope.apiBase);
      expect(SessionModule.currentSessionGeneration()).toBe(authenticated);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await rpc("me");
      const restored = vi.fn(() => true);
      expect(restoreRejectedSessionDraft(scope, authenticated, restored)).toBe(false);
      expect(restored).not.toHaveBeenCalled();
    } finally {
      stop();
      discardRejectedSessionDraft();
    }
  });

  it("does not verify a rejected editor from a Me response abandoned across automatic Space selection", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-rejected-editor-token");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "draft-space",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const stop = registerRejectedSessionDraftCapture(() => ({
      scope,
      sessionGeneration: generation,
      content: { text: "Still unsent", attachments: [] },
    }));
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
      );
      await expect(rpc("me")).rejects.toThrow();
      await saveSessionToken("synthetic-restored-editor-token");
      const pendingFetch = deferredFetch();
      vi.stubGlobal("fetch", pendingFetch.fetchMock);
      const pending = rpc("me");
      await pendingFetch.fetchStarted;
      await selectInitialSpace("temporary-space");
      pendingFetch.resolveFetch(
        jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } }),
      );
      await pending;
      const restored = vi.fn(() => true);
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).not.toHaveBeenCalled();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await selectSpace(scope.spaceId);
      await rpc("me");
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(true);
    } finally {
      stop();
      discardRejectedSessionDraft();
    }
  });

  it.each([
    "automatic default",
    "explicit other",
    "explicit clear",
    "abandoned selection",
  ] as const)(
    "applies rejected-editor ownership after post-auth %s Space navigation",
    async (navigation) => {
      const storage = new Map<string, string>();
      mockSecureStore(storage);
      await loadApiBase();
      await saveSessionToken("synthetic-rejected-editor-session");
      await selectSpace("space-a");
      const scope = {
        apiBase: currentApiBase(),
        userId: "draft-owner",
        spaceId: "space-a",
        targetKind: "bot" as const,
        targetId: "bot-a",
        threadId: "thread-a",
      };
      const generation = SessionModule.currentSessionGeneration();
      const stop = registerRejectedSessionDraftCapture(() =>
        selectedSpaceId() === scope.spaceId
          ? {
              scope,
              sessionGeneration: generation,
              content: { text: "Private editor before selected-Space rejection", attachments: [] },
            }
          : null,
      );
      try {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
        );
        await expect(rpc("me")).rejects.toMatchObject({ status: 401 });
        await saveSessionToken("synthetic-restored-editor-session");
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            jsonResponse({ json: { userId: scope.userId, spaceId: "default-space" } }),
          ),
        );
        await rpc("me");
        await expect(selectInitialSpace("default-space")).resolves.toBe(true);
        if (navigation === "explicit other") await selectSpace("space-b");
        if (navigation === "explicit clear") await clearSpace();
        if (navigation === "abandoned selection") {
          await expect(selectSpace("space-b", { isCurrent: () => false })).resolves.toBe(false);
        }
        await selectSpace(scope.spaceId);
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } }),
          ),
        );
        await rpc("me");
        const restored = vi.fn(() => true);
        const permitted =
          navigation === "automatic default" || navigation === "abandoned selection";
        expect(
          restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
        ).toBe(permitted);
        expect(restored).toHaveBeenCalledTimes(permitted ? 1 : 0);
      } finally {
        stop();
        discardRejectedSessionDraft();
      }
    },
  );

  it.each(["sign-in", "sign-out", "API ABA"] as const)(
    "does not navigate for an old rejected session after %s during its credential wipe",
    async (boundary) => {
      const store = new Map<string, string>();
      mockSecureStore(store);
      await loadApiBase();
      await saveSessionToken("synthetic-old-rejected-session");
      let finishWipe!: () => void;
      let held = false;
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        if (key === "rakazo.session_token" && !held) {
          held = true;
          await new Promise<void>((resolve) => {
            finishWipe = resolve;
          });
        }
        store.delete(key);
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url.endsWith("/rpc/me")
            ? rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")
            : url.endsWith("/api/auth/sign-in/email")
              ? jsonResponse({ token: "synthetic-new-session" })
              : jsonResponse({ json: null }),
        ),
      );
      const rejected = vi.fn();
      const stop = subscribeSessionRejected(rejected);
      const pending = rpc("me").catch((error) => error);
      let boundaryTask: Promise<unknown> | undefined;
      try {
        await vi.waitFor(() => expect(finishWipe).toBeTypeOf("function"));
        const rejectedGeneration = SessionModule.currentSessionGeneration();
        if (boundary === "sign-in") {
          boundaryTask = signIn("draft@example.test", "synthetic-password");
          await vi.waitFor(() =>
            expect(SessionModule.currentSessionGeneration()).toBeGreaterThan(rejectedGeneration),
          );
        } else if (boundary === "sign-out") {
          boundaryTask = signOut();
          await vi.waitFor(() =>
            expect(SessionModule.currentSessionGeneration()).toBeGreaterThan(rejectedGeneration),
          );
        } else {
          const current = SessionModule.currentSessionGeneration();
          store.set("rakazo.api_base", "https://temporary.example.test");
          await loadApiBase();
          store.delete("rakazo.api_base");
          await loadApiBase();
          expect(SessionModule.currentSessionGeneration()).toBe(current);
        }
        finishWipe();
        await boundaryTask;
        await expect(pending).resolves.toMatchObject({ status: 401 });
        expect(rejected).not.toHaveBeenCalled();
        if (boundary === "sign-in")
          expect(await SessionModule.loadSessionToken()).toBe("synthetic-new-session");
      } finally {
        finishWipe?.();
        await Promise.allSettled([pending, ...(boundaryTask ? [boundaryTask] : [])]);
        stop();
      }
    },
  );

  it("still reports rejected-session navigation when credential storage cannot be cleared", async () => {
    const store = new Map<string, string>();
    mockSecureStore(store);
    await loadApiBase();
    await saveSessionToken("synthetic-rejected-session");
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") throw new Error("Synthetic storage locked");
      store.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.session_token" && value === "")
        throw new Error("Synthetic storage locked");
      store.set(key, value);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
    );
    const rejected = vi.fn();
    const stop = subscribeSessionRejected(rejected);
    try {
      await expect(rpc("me")).rejects.toMatchObject({ status: 401 });
      expect(rejected).toHaveBeenCalledOnce();
      expect(await SessionModule.loadSessionToken()).toBe("");
    } finally {
      stop();
    }
  });

  it.each(["new sign-in", "API ABA"] as const)(
    "does not start a selected-Space probe for a 401 before %s",
    async (boundary) => {
      const storage = new Map<string, string>();
      mockSecureStore(storage);
      await loadApiBase();
      await saveSessionToken("synthetic-old-selected-session");
      await selectSpace("space-a");
      let respond!: (response: Response) => void;
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              respond = resolve;
            }),
        )
        .mockImplementation(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
      vi.stubGlobal("fetch", fetchMock);
      const rejected = vi.fn();
      const stop = subscribeSessionRejected(rejected);
      const pending = rpc("me").catch((error) => error);
      try {
        await vi.waitFor(() => expect(respond).toBeTypeOf("function"));
        if (boundary === "new sign-in") await saveSessionToken("synthetic-new-selected-session");
        else {
          const apiBase = currentApiBase();
          storage.set("rakazo.api_base", "https://replacement.example.test");
          await loadApiBase();
          storage.delete("rakazo.api_base");
          await loadApiBase();
          expect(currentApiBase()).toBe(apiBase);
        }
        const generation = SessionModule.currentSessionGeneration();
        respond(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
        await expect(pending).resolves.toMatchObject({ status: 401 });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(SessionModule.currentSessionGeneration()).toBe(generation);
        expect(await SessionModule.loadSessionToken()).toBe(
          boundary === "new sign-in"
            ? "synthetic-new-selected-session"
            : "synthetic-old-selected-session",
        );
        expect(selectedSpaceId()).toBe("space-a");
        expect(rejected).not.toHaveBeenCalled();
      } finally {
        respond?.(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
        await pending;
        stop();
      }
    },
  );

  it("does not retain an editor when the selected-Space authorization probe succeeds", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-valid-session");
    await selectSpace("space-a");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "space-a",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const draftText = "Selected-Space editor must stay request-local";
    const stop = registerRejectedSessionDraftCapture(() =>
      selectedSpaceId() === scope.spaceId
        ? { scope, sessionGeneration: generation, content: { text: draftText, attachments: [] } }
        : null,
    );
    const rejected = vi.fn();
    const stopRejected = subscribeSessionRejected(rejected);
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      new Headers(init.headers).has("x-rakazo-space-id")
        ? rpcErrorResponse(401, "UNAUTHORIZED", "Space access revoked")
        : jsonResponse({ json: { userId: scope.userId, spaceId: "default-space" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(rpc("me")).resolves.toEqual({ userId: scope.userId, spaceId: "default-space" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(rejected).not.toHaveBeenCalled();
      expect(await SessionModule.loadSessionToken()).toBe("synthetic-valid-session");
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(draftText);
      await saveSessionToken("synthetic-later-login");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await rpc("me");
      const restored = vi.fn(() => true);
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).not.toHaveBeenCalled();
    } finally {
      stop();
      stopRejected();
      discardRejectedSessionDraft();
    }
  });

  it.each(["Space ABA", "API ABA"] as const)(
    "drops a request-local rejected editor after %s while the no-Space probe is pending",
    async (boundary) => {
      const storage = new Map<string, string>();
      mockSecureStore(storage);
      await loadApiBase();
      await saveSessionToken("synthetic-probed-session");
      await selectSpace("space-a");
      const scope = {
        apiBase: currentApiBase(),
        userId: "draft-owner",
        spaceId: "space-a",
        targetKind: "bot" as const,
        targetId: "bot-a",
        threadId: "thread-a",
      };
      const generation = SessionModule.currentSessionGeneration();
      const draftText = "Request-local editor must not survive a scope ABA";
      const stop = registerRejectedSessionDraftCapture(() =>
        selectedSpaceId() === scope.spaceId
          ? { scope, sessionGeneration: generation, content: { text: draftText, attachments: [] } }
          : null,
      );
      let resolveProbe!: (value: Response) => void;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
        new Headers(init.headers).has("x-rakazo-space-id")
          ? rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")
          : new Promise<Response>((resolve) => {
              resolveProbe = resolve;
            }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const rejected = vi.fn();
      const stopRejected = subscribeSessionRejected(rejected);
      const pending = rpc("me").catch((error) => error);
      try {
        await vi.waitFor(() => expect(resolveProbe).toBeTypeOf("function"));
        if (boundary === "Space ABA") {
          await selectSpace("space-b");
          await selectSpace("space-a");
        } else {
          storage.set("rakazo.api_base", "https://replacement.example.test");
          await loadApiBase();
          storage.delete("rakazo.api_base");
          await loadApiBase();
          expect(currentApiBase()).toBe(scope.apiBase);
        }
        resolveProbe(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
        await expect(pending).resolves.toMatchObject({ status: 401 });
        expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(draftText);
        if (boundary === "API ABA") {
          expect(rejected).not.toHaveBeenCalled();
          expect(SessionModule.currentSessionGeneration()).toBe(generation);
          expect(await SessionModule.loadSessionToken()).toBe("synthetic-probed-session");
        } else {
          expect(rejected).toHaveBeenCalledOnce();
          expect(await SessionModule.loadSessionToken()).toBe("");
        }
        await saveSessionToken("synthetic-restored-session");
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } }),
          ),
        );
        await rpc("me");
        const restored = vi.fn(() => true);
        expect(
          restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
        ).toBe(false);
        expect(restored).not.toHaveBeenCalled();
      } finally {
        resolveProbe?.(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
        await pending;
        stop();
        stopRejected();
        discardRejectedSessionDraft();
      }
    },
  );

  it("drops the quarantined editor when its request aborts during the rejected credential wipe", async () => {
    const storage = new Map<string, string>();
    mockSecureStore(storage);
    await loadApiBase();
    await saveSessionToken("synthetic-aborted-session");
    const scope = {
      apiBase: currentApiBase(),
      userId: "draft-owner",
      spaceId: "space-a",
      targetKind: "bot" as const,
      targetId: "bot-a",
      threadId: "thread-a",
    };
    const generation = SessionModule.currentSessionGeneration();
    const stop = registerRejectedSessionDraftCapture(() => ({
      scope,
      sessionGeneration: generation,
      content: { text: "Cancelled request editor", attachments: [] },
    }));
    let releaseWipe!: () => void;
    let held = false;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token" && !held) {
        held = true;
        await new Promise<void>((resolve) => {
          releaseWipe = resolve;
        });
      }
      storage.delete(key);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized")),
    );
    const controller = new AbortController();
    const pending = rpc("me", {}, { signal: controller.signal }).catch((error) => error);
    try {
      await vi.waitFor(() => expect(releaseWipe).toBeTypeOf("function"));
      controller.abort();
      releaseWipe();
      await pending;
      await saveSessionToken("synthetic-later-session");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ json: { userId: scope.userId, spaceId: scope.spaceId } })),
      );
      await rpc("me");
      const restored = vi.fn(() => true);
      expect(
        restoreRejectedSessionDraft(scope, SessionModule.currentSessionGeneration(), restored),
      ).toBe(false);
      expect(restored).not.toHaveBeenCalled();
    } finally {
      releaseWipe?.();
      await pending;
      stop();
      discardRejectedSessionDraft();
    }
  });

  it("clears a session the server rejects and reports it once", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "revoked-token"]]);
    mockSecureStore(store);
    await loadApiBase();
    const rejected = vi.fn();
    const unsubscribe = subscribeSessionRejected(rejected);
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
    vi.stubGlobal("fetch", fetchMock);

    try {
      // Home polls several reads at once; every one of them comes back 401.
      await Promise.all([
        expect(rpc("me")).rejects.toThrow("Unauthorized"),
        expect(rpc("bots/list")).rejects.toThrow("Unauthorized"),
      ]);
      expect(rejected).toHaveBeenCalledOnce();
      expect(store.has("rakazo.session_token")).toBe(false);
      expect(
        vi
          .mocked(SecureStore.deleteItemAsync)
          .mock.calls.filter(([key]) => key === "rakazo.session_token"),
      ).toHaveLength(1);

      // Later requests carry no session and cannot reject it again.
      await expect(rpc("me")).rejects.toThrow("Unauthorized");
      expect(fetchMock.mock.calls[2]![1].headers.authorization).toBeUndefined();
      expect(rejected).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("checks Space access before treating a 401 as a rejected session", async () => {
    const store = new Map<string, string>([
      ["rakazo.session_token", "session-token"],
      ["rakazo.space_id", "space-removed"],
    ]);
    mockSecureStore(store);
    await loadApiBase();
    const rejected = vi.fn();
    const unsubscribe = subscribeSessionRejected(rejected);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(jsonResponse({ json: { spaces: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      await expect(rpc("spaces/list")).resolves.toEqual({ spaces: [] });
      expect(rejected).not.toHaveBeenCalled();
      expect(store.get("rakazo.session_token")).toBe("session-token");
      expect(selectedSpaceId()).toBeNull();

      // When the probe without a Space is refused too, the session itself is
      // gone. The selection is left alone until sign-in resets it.
      await selectSpace("space-support");
      fetchMock
        .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
        .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
      await expect(rpc("bots/list")).rejects.toThrow("Unauthorized");
      expect(fetchMock.mock.calls[3]![1].headers["x-rakazo-space-id"]).toBeUndefined();
      expect(rejected).toHaveBeenCalledOnce();
      expect(store.has("rakazo.session_token")).toBe(false);
      expect(selectedSpaceId()).toBe("space-support");
    } finally {
      unsubscribe();
    }
  });

  it.each([
    ["a network error", () => Promise.reject(new TypeError("Network request failed"))],
    ["a server error", async () => rpcErrorResponse(503, "INTERNAL_SERVER_ERROR", "Unavailable")],
    ["a forbidden request", async () => rpcErrorResponse(403, "FORBIDDEN", "Forbidden")],
    [
      "a non-401 failure that mentions unauthorized",
      async () => rpcErrorResponse(400, "BAD_REQUEST", "Model server returned 401 Unauthorized"),
    ],
  ])("keeps the session after %s", async (_failure, respond) => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    await loadApiBase();
    const rejected = vi.fn();
    const unsubscribe = subscribeSessionRejected(rejected);
    vi.stubGlobal("fetch", vi.fn(respond));

    try {
      await expect(rpc("bots/list")).rejects.toThrow();
      expect(rejected).not.toHaveBeenCalled();
      expect(store.get("rakazo.session_token")).toBe("session-token");
    } finally {
      unsubscribe();
    }
  });

  it("keeps the session a password change on this device is replacing", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "session-token"]]);
    mockSecureStore(store);
    await loadApiBase();
    const rejected = vi.fn();
    const unsubscribe = subscribeSessionRejected(rejected);
    let resolveChange!: (response: Response) => void;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/api/auth/change-password")) {
        return new Promise<Response>((resolve) => {
          resolveChange = resolve;
        });
      }
      return rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const pending = changePassword("old-password", "new-password");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      // The server already revoked the old token; a poll lands before the new one arrives.
      await expect(rpc("bots/list")).rejects.toThrow("Unauthorized");
      resolveChange(jsonResponse({ token: "rotated-token", user: { id: "user-1" } }));
      await pending;

      expect(rejected).not.toHaveBeenCalled();
      expect(store.get("rakazo.session_token")).toBe("rotated-token");
    } finally {
      unsubscribe();
    }
  });

  it("keeps a newer session when a request from the old one is refused", async () => {
    const store = new Map<string, string>([["rakazo.session_token", "old-token"]]);
    mockSecureStore(store);
    await loadApiBase();
    const rejected = vi.fn();
    const unsubscribe = subscribeSessionRejected(rejected);
    const { fetchMock, fetchStarted, resolveFetch } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);

    try {
      const stale = rpc("bots/list");
      await fetchStarted;
      await saveSessionToken("new-token");
      resolveFetch(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));

      await expect(stale).rejects.toThrow("Unauthorized");
      expect(rejected).not.toHaveBeenCalled();
      expect(store.get("rakazo.session_token")).toBe("new-token");
    } finally {
      unsubscribe();
    }
  });

  it("heals durable divergence when persisting a new Space fails", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    await loadApiBase();
    await expect(selectSpace("space-support")).resolves.toBe(true);
    // A concurrent recovery persisted the claimed id, then the selection
    // write below fails and rolls the claim back.
    storage.set("rakazo.space_id", "space-new");
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-new") {
        throw new Error("device locked");
      }
      storage.set(key, value);
    });

    await expect(selectSpace("space-new")).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-support");
    expect(storage.get("rakazo.space_id")).toBe("space-support");
  });

  it("keeps a newer overlapping selection when an older persist fails", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    let rejectA!: (reason: Error) => void;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-a") {
        await new Promise<never>((_, reject) => {
          rejectA = reject;
        });
      }
      storage.set(key, value);
    });
    await loadApiBase();

    const pendingA = selectSpace("space-a");
    await vi.waitFor(() => expect(selectedSpaceId()).toBe("space-a"));
    await expect(selectSpace("space-b")).resolves.toBe(true);
    rejectA(new Error("device locked"));

    await expect(pendingA).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-b");
    expect(storage.get("rakazo.space_id")).toBe("space-b");
  });

  it("does not commit a selection superseded during rollback cleanup", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-current"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    let releaseOlderCleanup!: () => void;
    let heldOlderCleanup = false;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback" && !heldOlderCleanup) {
        heldOlderCleanup = true;
        await new Promise<void>((resolve) => {
          releaseOlderCleanup = resolve;
        });
      }
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();
    expect(selectedSpaceId()).toBe("space-current");

    const pendingOlder = selectSpace("space-older");
    await vi.waitFor(() => expect(heldOlderCleanup).toBe(true));
    await expect(selectSpace("space-newer")).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-newer");
    expect(storage.get("rakazo.space_id")).toBe("space-newer");

    releaseOlderCleanup();
    await expect(pendingOlder).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-newer");
    expect(storage.get("rakazo.space_id")).toBe("space-newer");
  });

  it("does not resume notifications for a selection superseded during persistence", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-start"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-old") {
        started();
        await held;
      }
      storage.set(key, value);
    });
    await loadApiBase();
    await restoreSessionToken("fake-selection-owner");
    vi.mocked(resumeLiveNotifications).mockClear();
    const older = selectSpace("space-old");
    await ready;
    try {
      await expect(selectSpace("space-new")).resolves.toBe(true);
    } finally {
      release();
    }
    await expect(older).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
    expect(resumeLiveNotifications).toHaveBeenCalledTimes(1);
    expect(resumeLiveNotifications).toHaveBeenCalledWith(
      currentApiBase(),
      "fake-selection-owner",
      "space-new",
    );
  });

  it("does not claim a Space after its route closes during selection cleanup", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-current"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();
    let open = true;
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback") {
        started();
        await held;
      }
      storage.delete(key);
    });
    vi.mocked(resumeLiveNotifications).mockClear();
    const selecting = selectSpace("space-other", { isCurrent: () => open });
    await ready;
    open = false;
    release();
    await expect(selecting).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-current");
    expect(storage.get("rakazo.space_id")).toBe("space-current");
    expect(resumeLiveNotifications).not.toHaveBeenCalled();
  });

  it("does not resurrect a cleared Space when an older selection write finishes last", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-start"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-old") {
        started();
        await held;
      }
      storage.set(key, value);
    });
    await loadApiBase();
    await restoreSessionToken("fake-selection-owner");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({})),
    );
    vi.mocked(resumeLiveNotifications).mockClear();
    const older = selectSpace("space-old");
    await ready;
    try {
      await signOut();
    } finally {
      release();
    }
    await expect(older).resolves.toBe(true);
    expect(selectedSpaceId()).toBeNull();
    expect(storage.get("rakazo.space_id") || null).toBeNull();
    expect(resumeLiveNotifications).not.toHaveBeenCalled();
  });

  it("clears a stale selection write that finishes between durable and memory cleanup", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-start"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    const heldWrite = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeReady = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-old") {
        writeStarted();
        await heldWrite;
      }
      storage.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    await loadApiBase();
    await restoreSessionToken("fake-selection-owner");
    const older = selectSpace("space-old");
    await writeReady;
    await clearSessionToken();
    let releaseCleanup!: () => void;
    let cleanupStarted!: () => void;
    const heldCleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const cleanupReady = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_rollback") {
        cleanupStarted();
        await heldCleanup;
      }
      storage.delete(key);
    });
    const clearing = clearSpace();
    await cleanupReady;
    releaseWrite();
    await expect(older).resolves.toBe(true);
    releaseCleanup();
    await expect(clearing).resolves.toBe(true);
    expect(selectedSpaceId()).toBeNull();
    expect(storage.get("rakazo.space_id") || null).toBeNull();
  });

  it("keeps a newer Space when clearing the old selection finishes late", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-start"]]);
    mockSecureStore(storage);
    await loadApiBase();
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let once = false;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id" && !once) {
        once = true;
        started();
        await held;
      }
      storage.delete(key);
    });
    const clearing = clearSpace();
    await ready;
    await expect(selectSpace("space-new")).resolves.toBe(true);
    release();
    await expect(clearing).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
  });

  it("does not resume a selection after its route closes during the durable write", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-start"]]);
    mockSecureStore(storage);
    await loadApiBase();
    await restoreSessionToken("fake-selection-owner");
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id") {
        started();
        await held;
      }
      storage.set(key, value);
    });
    let open = true;
    vi.mocked(resumeLiveNotifications).mockClear();
    const selecting = selectSpace("space-new", { isCurrent: () => open });
    await ready;
    open = false;
    release();
    await expect(selecting).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
    expect(resumeLiveNotifications).not.toHaveBeenCalled();
  });

  it("converges durable state to the latest overlapping selection", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    let resolveA!: () => void;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-a") {
        await new Promise<void>((resolve) => {
          resolveA = resolve;
        });
      }
      storage.set(key, value);
    });
    await loadApiBase();

    const pendingA = selectSpace("space-a");
    await vi.waitFor(() => expect(selectedSpaceId()).toBe("space-a"));
    await expect(selectSpace("space-b")).resolves.toBe(true);
    // The older write lands stale after the newer one completed.
    resolveA();

    await expect(pendingA).resolves.toBe(true);
    expect(selectedSpaceId()).toBe("space-b");
    expect(storage.get("rakazo.space_id")).toBe("space-b");
  });

  it("keeps a later A claim when an earlier A→B→A persist fails", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    let firstAWriteCount = 0;
    let rejectFirstA!: (reason: Error) => void;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-a") {
        firstAWriteCount += 1;
        if (firstAWriteCount === 1) {
          await new Promise<never>((_, reject) => {
            rejectFirstA = reject;
          });
        }
      }
      storage.set(key, value);
    });
    await loadApiBase();

    const pendingFirstA = selectSpace("space-a");
    await vi.waitFor(() => expect(selectedSpaceId()).toBe("space-a"));
    await expect(selectSpace("space-b")).resolves.toBe(true);
    await expect(selectSpace("space-a")).resolves.toBe(true);
    expect(storage.get("rakazo.space_id")).toBe("space-a");
    rejectFirstA(new Error("device locked"));

    await expect(pendingFirstA).resolves.toBe(false);
    expect(selectedSpaceId()).toBe("space-a");
    expect(storage.get("rakazo.space_id")).toBe("space-a");
  });

  it("does not let auth cleanup overwrite a newer selection with a stale snapshot", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    let injected = false;
    let holdCleanupReconcile = false;
    let releaseCleanupWrite!: () => void;
    const cleanupWriteHeld = new Promise<void>((resolve) => {
      releaseCleanupWrite = resolve;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id" && !injected) {
        injected = true;
        // Finish selecting B before cleanup snapshots it for reconcile.
        await expect(selectSpace("space-b")).resolves.toBe(true);
        holdCleanupReconcile = true;
      }
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.space_id" && value === "space-b" && holdCleanupReconcile) {
        holdCleanupReconcile = false;
        // Hold only the post-clear reconcile write of the B snapshot.
        await cleanupWriteHeld;
      }
      storage.set(key, value);
    });
    await loadApiBase();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(jsonResponse({ json: { spaces: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    const pendingRpc = rpc("spaces/list");
    await vi.waitFor(() => expect(selectedSpaceId()).toBe("space-b"));
    await expect(selectSpace("space-c")).resolves.toBe(true);
    expect(storage.get("rakazo.space_id")).toBe("space-c");
    releaseCleanupWrite();

    await expect(pendingRpc).resolves.toEqual({ spaces: [] });
    expect(selectedSpaceId()).toBe("space-c");
    expect(storage.get("rakazo.space_id")).toBe("space-c");
  });

  it("re-persists a Space selected while recovery cleanup is in flight", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    let injected = false;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.space_id" && !injected) {
        injected = true;
        await expect(selectSpace("space-new")).resolves.toBe(true);
      }
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(jsonResponse({ json: { spaces: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc("spaces/list")).resolves.toEqual({ spaces: [] });
    expect(injected).toBe(true);
    expect(selectedSpaceId()).toBe("space-new");
    expect(storage.get("rakazo.space_id")).toBe("space-new");
  });

  it("does not retry a mutating RPC against the default Space after Space auth failure", async () => {
    const storage = signedInSpaceStore("space-deleted");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(jsonResponse({ json: { spaces: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc("bots/create", { name: "Wrong space bot" })).rejects.toThrow("Unauthorized");
    expect(selectedSpaceId()).toBeNull();
    expect(storage.has("rakazo.space_id")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/rpc/bots/create");
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-deleted");
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/rpc/spaces/list");
    expect(fetchMock.mock.calls[1]![1].headers["x-rakazo-space-id"]).toBeUndefined();
  });

  it("keeps the Space selection when a mutating RPC unauthorized is a session failure", async () => {
    const storage = new Map<string, string>([["rakazo.space_id", "space-support"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      if (key === "rakazo.session_token") return "expired-token";
      return storage.get(key) ?? null;
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    await loadApiBase();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"))
      .mockResolvedValueOnce(rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(rpc("bots/create", { name: "Should not land" })).rejects.toThrow("Unauthorized");
    expect(selectedSpaceId()).toBe("space-support");
    expect(storage.get("rakazo.space_id")).toBe("space-support");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/rpc/bots/create");
    expect(fetchMock.mock.calls[0]![1].headers["x-rakazo-space-id"]).toBe("space-support");
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/rpc/spaces/list");
    expect(fetchMock.mock.calls[1]![1].headers["x-rakazo-space-id"]).toBeUndefined();
  });

  it("recovers the active space after rollback persistence fails", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    await loadApiBase();
    await selectSpace("space-support");

    const storage = new Map<string, string>();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.api_base" || (key === "rakazo.space_id" && value === "space-support")) {
        throw new Error("device locked");
      }
      storage.set(key, value);
    });

    await expect(saveApiBase("https://second-server.example")).resolves.toEqual({
      ok: false,
      error: "Could not save the server URL",
    });
    await expect(authHeaders()).resolves.toEqual({
      "x-rakazo-space-id": "space-support",
    });
    expect(storage.get("rakazo.space_rollback")).toBe(
      JSON.stringify({ apiBase: "http://127.0.0.1:3100", spaceId: "space-support" }),
    );

    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");
    await restartedApi.loadApiBase();

    expect(restartedApi.selectedSpaceId()).toBe("space-support");
    expect(storage.get("rakazo.space_id")).toBe("space-support");
    expect(storage.has("rakazo.space_rollback")).toBe(false);
  });

  it("does not recover a space on a different endpoint", async () => {
    const storage = new Map([
      ["rakazo.api_base", "https://second-server.example"],
      [
        "rakazo.space_rollback",
        JSON.stringify({ apiBase: "http://127.0.0.1:3100", spaceId: "space-support" }),
      ],
    ]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");

    await expect(restartedApi.loadApiBase()).resolves.toBe("https://second-server.example");
    expect(restartedApi.selectedSpaceId()).toBeNull();
    expect(storage.has("rakazo.space_rollback")).toBe(false);
  });

  it("removes a malformed space rollback record", async () => {
    const storage = new Map([["rakazo.space_rollback", "null"]]);
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      storage.delete(key);
    });
    vi.resetModules();
    const restartedApi = await import("./api.js");

    await restartedApi.loadApiBase();
    expect(restartedApi.selectedSpaceId()).toBeNull();
    expect(storage.has("rakazo.space_rollback")).toBe(false);
  });
});

describe("mobile thread subscription", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("");
  });

  it("does not deliver a late release chunk after its reader was aborted", async () => {
    let resolveRead!: (value: ReadableStreamReadResult<Uint8Array>) => void;
    let markRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markRead = resolve;
    });
    const reader = {
      read: vi.fn(
        () =>
          new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
            resolveRead = resolve;
            markRead();
          }),
      ),
      cancel: vi.fn(async () => undefined),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, body: { getReader: () => reader } })),
    );
    const abort = new AbortController();
    const onEvent = vi.fn();
    const subscription = subscribeThread({ botId: "bot-1" }, 3, onEvent, abort.signal);
    await readStarted;
    abort.abort();
    resolveRead({
      done: false,
      value: new TextEncoder().encode(
        'data: {"json":{"type":"computer.takeover.released","threadId":"thread-1","runId":"run-1","seq":4}}\n\n',
      ),
    });
    await subscription;
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("decodes only workbench invalidations in the Space that opened the screen", async () => {
    const context = await captureApiRequestContext("work");
    const invalidate = vi.fn();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"json":"ref'));
        controller.enqueue(encoder.encode('resh"}\r\n\r\ndata: {"json":{"type":"refresh"}}\n\n'));
        controller.enqueue(
          encoder.encode('data: {"json":"other"}\n\ndata: {"json":"refresh"}\n\n'),
        );
        controller.close();
      },
    });
    const fetch = vi.fn(async () => new Response(stream));
    vi.stubGlobal("fetch", fetch);
    await subscribeWorkbench(context, invalidate, new AbortController().signal);
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/rpc/holdings/watchWorkbench",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-rakazo-space-id": "work",
          accept: "text/event-stream",
        }),
      }),
    );
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("stops a revoked workbench and drops frames buffered during a Space change", async () => {
    const context = await captureApiRequestContext("work");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('data: {"json":{"code":"FORBIDDEN"}}\n\n'))
      .mockResolvedValueOnce(
        new Response('data: {"json":"refresh"}\n\ndata: {"json":"refresh"}\n\n'),
      );
    vi.stubGlobal("fetch", fetch);
    let current = true;
    const invalidate = vi.fn(() => {
      current = false;
    });
    const watch = () =>
      subscribeWorkbench(
        { ...context, isCurrent: () => current },
        invalidate,
        new AbortController().signal,
      );
    await expect(watch()).resolves.toBe("denied");
    await watch();
    await watch();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("parses fragmented SSE frames and ignores malformed data and completion markers", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"json":{"type":"thread.pro'));
        controller.enqueue(
          encoder.encode(
            'gress","seq":4,"payload":{"delta":"Hi"}}}\n\ndata: not-json\n\ndata: [DONE]\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"json":{"type":"thread.message.created",\n' +
              'data: "seq":5,"payload":{"messageId":"m1"}}}\n\n',
          ),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const onEvent = vi.fn();

    await subscribeThread({ botId: "bot-1" }, 3, onEvent, new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3100/rpc/threads/subscribe",
      expect.objectContaining({
        headers: expect.objectContaining({ accept: "text/event-stream" }),
        body: JSON.stringify({ json: { botId: "bot-1", cursor: 3 } }),
      }),
    );
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: "thread.progress", seq: 4 }),
    );
    expect(onEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "thread.message.created", seq: 5 }),
    );
  });

  it("rejects responses that are unsuccessful or have no stream body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(
      subscribeThread({ botId: "bot-1" }, -1, vi.fn(), new AbortController().signal),
    ).rejects.toThrow("rpc threads/subscribe failed (503)");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 200 })),
    );
    await expect(
      subscribeThread({ botId: "bot-1" }, -1, vi.fn(), new AbortController().signal),
    ).rejects.toThrow("rpc threads/subscribe failed (200)");
  });

  it("ignores heartbeat frames so the caller's cursor never skips an event", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"json":{"type":"heartbeat","seq":0,"payload":{}}}\n\n' +
              ": keepalive\n\n" +
              'data: {"json":{"type":"thread.progress","seq":1,"payload":{}}}\n\n',
          ),
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200 })),
    );
    const onEvent = vi.fn();

    await subscribeThread({ botId: "bot-1" }, -1, onEvent, new AbortController().signal);

    expect(onEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "thread.progress", seq: 1 }),
    );
  });

  it("distinguishes a rejected private subscription from an interrupted transport", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response('event: error\ndata: {"json":{"code":"FORBIDDEN","status":403}}\n\n'),
      )
      .mockResolvedValueOnce(new Response(": disconnected\n\n"));
    vi.stubGlobal("fetch", fetch);
    const subscribe = () =>
      subscribeThread(
        { botId: "bot-1", memberGrant: "original" },
        3,
        vi.fn(),
        new AbortController().signal,
      );
    await expect(subscribe()).resolves.toBe("denied");
    await expect(subscribe()).resolves.toBe("denied");
    await expect(subscribe()).resolves.toBeUndefined();
  });

  it("gives up on a silent stream after the idle timeout so the caller reconnects", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200 })),
    );
    const onEvent = vi.fn();
    const abort = new AbortController();

    const running = subscribeThread({ botId: "bot-1" }, -1, onEvent, abort.signal);
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await running;

    expect(settled).toBe(true);
    expect(cancelled).toBe(true);
    expect(abort.signal.aborted).toBe(false);
    vi.useRealTimers();
  });
});

describe("mobile thread refresh targeting", () => {
  it("drops a deferred group A refresh after navigation to group B", async () => {
    let activeGroupId: string | undefined = "group-a";
    let currentEpoch = 1;
    let resolveRequest!: (snapshot: MobileSnapshot) => void;
    const request = new Promise<MobileSnapshot>((resolve) => {
      resolveRequest = resolve;
    });
    let applied: MobileSnapshot | null = null;
    const refresh = request.then((snapshot) => {
      if (
        shouldApplyMobileThreadRefresh({
          requestEpoch: 1,
          currentEpoch,
          targetBotId: undefined,
          targetGroupId: "group-a",
          activeBotId: undefined,
          activeGroupId,
        })
      ) {
        applied = snapshot;
      }
    });

    activeGroupId = "group-b";
    currentEpoch += 1;
    resolveRequest({
      groupId: "group-a",
      threadId: "thread-a",
      messages: [],
      olderCursor: null,
      run: null,
    });
    await refresh;

    expect(applied).toBeNull();
  });
});

describe("discarded mobile thread refresh cursor", () => {
  const onScreen = {
    ...snapshot([mobileMessage("shown", [{ kind: "text", text: "shown" }], 2)]),
    cursor: 2,
  };
  const fetched = {
    ...snapshot([
      mobileMessage("shown", [{ kind: "text", text: "shown" }], 2),
      mobileMessage("missed", [{ kind: "text", text: "from the discarded snapshot" }], 4),
      mobileMessage("also-missed", [{ kind: "text", text: "also only in that snapshot" }], 5),
    ]),
    cursor: 5,
  };
  const gate = {
    fetched,
    onScreen,
    requestEpoch: 1,
    currentEpoch: 1,
    requestGeneration: 1,
    currentGeneration: 1,
    targetBotId: "bot-1",
    targetGroupId: undefined,
    activeBotId: "bot-1",
    activeGroupId: undefined,
  };

  // The server replays events with seq greater than the subscription cursor.
  function shownAfter(cursor: number) {
    const events = [
      {
        type: "thread.message.created",
        seq: 4,
        payload: {
          messageId: "missed",
          role: "bot",
          blocks: [{ kind: "text", text: "from the discarded snapshot" }],
        },
      },
      {
        type: "thread.message.created",
        seq: 5,
        payload: {
          messageId: "also-missed",
          role: "bot",
          blocks: [{ kind: "text", text: "also only in that snapshot" }],
        },
      },
    ];
    return events.reduce<MobileSnapshot>(
      (view, event) => (event.seq > cursor ? (applyMobileThreadEvent(view, event) ?? view) : view),
      onScreen,
    );
  }

  it("shows events only a discarded refresh had seen when a newer refresh fails", () => {
    for (const discard of [{ currentGeneration: 2 }, { currentEpoch: 2 }]) {
      const result = mobileThreadRefreshResult({ ...gate, ...discard });
      const shown = shownAfter(result.snapshot?.cursor ?? -1);
      expect(result.commit).toBe(false);
      expect(shown.messages.map((message) => message.id)).toEqual([
        "shown",
        "missed",
        "also-missed",
      ]);
    }
  });

  it("starts the subscription at a snapshot the refresh committed", () => {
    const result = mobileThreadRefreshResult(gate);
    expect(result.commit).toBe(true);
    expect(result.snapshot?.cursor).toBe(fetched.cursor);
  });
});

describe("mobile thread event reduction", () => {
  it("keeps sender narration and tool steps across an in-group handoff until its Run ends", () => {
    const sender = {
      ...mobileMessage("progress:run-1", [
        { kind: "text", text: "Before handoff." },
        { kind: "steps", steps: [{ label: "Read file", count: 1 }] },
        { kind: "progress", text: "Preparing " },
      ]),
      runId: "run-1",
    };
    const other = { ...mobileMessage("progress:other", []), runId: "other" };
    const handoff = {
      type: "group.handoff",
      runId: "run-1",
      threadId: "thread-1",
      seq: 4,
      payload: {
        messageId: "handoff-file",
        messageSeq: 1,
        role: "bot",
        blocks: [
          { kind: "handoff", fromBotId: "bot-1", toBotId: "bot-2", text: "Review" },
          {
            kind: "file",
            artifactId: "material",
            name: "report.txt",
            mimeType: "text/plain",
            size: 32,
          },
        ],
      },
    };
    const shown = applyMobileThreadEvent(snapshot([sender, other]), handoff)!;
    expect(shown.messages.find((item) => item.id === sender.id)).toMatchObject(sender);
    expect(shown.messages.find((item) => item.id === other.id)).toMatchObject(other);
    expect(shown.messages.filter((item) => item.id === "handoff-file")).toHaveLength(1);
    expect(applyMobileThreadEvent(shown, handoff)).toBe(shown);
    const continued = applyMobileThreadEvent(shown, {
      type: "thread.progress",
      runId: "run-1",
      seq: 5,
      payload: { delta: "files." },
    })!;
    expect(continued.messages.find((item) => item.id === sender.id)?.blocks).toEqual([
      ...sender.blocks.slice(0, -1),
      { kind: "progress", text: "Preparing files." },
    ]);
    const called = applyMobileThreadEvent(continued, {
      type: "agent.tool.called",
      runId: "run-1",
      seq: 6,
      payload: { name: "write_file" },
    })!;
    expect(called.messages.find((item) => item.id === sender.id)?.blocks).toEqual([
      ...sender.blocks.slice(0, -1),
      { kind: "text", text: "Preparing files." },
      { kind: "steps", steps: [{ label: "Write file", count: 1 }] },
    ]);
    const completed = applyMobileThreadEvent(called, {
      type: "run.completed",
      runId: "run-1",
      seq: 7,
      payload: {},
    })!;
    expect(completed.messages.some((item) => item.id === sender.id)).toBe(false);
    expect(completed.messages.find((item) => item.id === other.id)).toMatchObject(other);
    expect(completed.messages.filter((item) => item.id === "handoff-file")).toHaveLength(1);
  });

  it("shows a group handoff file immediately and preserves duplicate and clear barriers", () => {
    const handoff = {
      type: "group.handoff",
      threadId: "thread-1",
      seq: 4,
      payload: {
        messageId: "handoff-file",
        messageSeq: 1,
        role: "bot",
        blocks: [
          { kind: "handoff", fromBotId: "bot-1", toBotId: "bot-2", text: "Review" },
          {
            kind: "file",
            artifactId: "material",
            name: "report.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 32,
          },
        ],
      },
    };
    const shown = applyMobileThreadEvent(
      snapshot([
        mobileMessage("progress:legacy", []),
        { ...mobileMessage("progress:other", []), runId: "other" },
      ]),
      handoff,
    )!;
    expect(shown.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "handoff-file", seq: 1, blocks: handoff.payload.blocks }),
        expect.objectContaining({ id: "progress:other", runId: "other" }),
      ]),
    );
    expect(shown.messages).toHaveLength(2);
    expect(applyMobileThreadEvent(shown, handoff)).toBe(shown);
    const cleared = applyMobileThreadEvent(shown, { type: "thread.cleared", seq: 5 });
    expect(applyMobileThreadEvent(cleared, handoff)?.messages).toEqual([]);
  });

  it.each(["thread-1", undefined])(
    "keeps an expanded live helper selected when its result replaces it (thread %s)",
    (threadId) => {
      const task = { agentId: "east", name: "East", task: "Check orders" };
      const live = applyMobileThreadEvent(snapshot(), {
        type: "thread.subagent",
        seq: 4,
        threadId,
        runId: "report",
        payload: { ...task, status: "running" },
      })!;
      const message = live.messages[0]!;
      const block = message.blocks[0]!;
      if (block.kind !== "subagent") throw new Error("Expected a live helper");
      const selected = selectSubagent(message, block);
      const result = { ...task, kind: "subagent", status: "completed", result: "142 orders" };
      const saved = applyMobileThreadEvent(live, {
        type: "thread.message.created",
        seq: 5,
        runId: "report",
        threadId: "thread-1",
        payload: { messageId: "east-result", role: "bot", blocks: [result] },
      })!;
      expect(findSubagent(saved.messages, selected)).toEqual(result);
    },
  );

  it("appends an emoji reply with its exact target", () => {
    const initial = snapshot([mobileMessage("message-1", [{ kind: "text", text: "Done" }])]);

    const next = applyMobileThreadEvent(initial, {
      type: "thread.message.created",
      seq: 4,
      payload: {
        messageId: "reaction-1",
        role: "user",
        blocks: [{ kind: "text", text: "❤️" }],
        replyToMessageId: "message-1",
      },
    });

    expect(next?.messages.find((message) => message.id === "reaction-1")).toMatchObject({
      role: "user",
      blocks: [{ kind: "text", text: "❤️" }],
      replyToMessageId: "message-1",
    });
    expect(next?.cursor).toBe(4);
  });

  it("appends a quoted reply carrying its excerpt", () => {
    const initial = snapshot([mobileMessage("message-1", [{ kind: "text", text: "Done" }])]);

    const next = applyMobileThreadEvent(initial, {
      type: "thread.message.created",
      seq: 4,
      createdAt: "2026-10-08T12:00:00.000Z",
      payload: {
        messageId: "reply-1",
        role: "user",
        blocks: [{ kind: "text", text: "why this?" }],
        replyToMessageId: "message-1",
        replyQuote: "Done",
        replyPreview: { role: "user", text: "Done" },
      },
    });

    expect(next?.messages.find((message) => message.id === "reply-1")).toMatchObject({
      role: "user",
      replyToMessageId: "message-1",
      replyQuote: "Done",
      replyPreview: { role: "user", text: "Done" },
      createdAt: "2026-10-08T12:00:00.000Z",
    });

    const updated = applyMobileThreadEvent(next, {
      type: "thread.message.updated",
      seq: 5,
      payload: { messageId: "reply-1", role: "user", blocks: [{ kind: "text", text: "Updated" }] },
    });
    expect(updated?.messages.find((message) => message.id === "reply-1")).toMatchObject({
      replyToMessageId: "message-1",
      replyQuote: "Done",
      replyPreview: { role: "user", text: "Done" },
      createdAt: "2026-10-08T12:00:00.000Z",
    });
  });

  it("keeps a message in its call when an update leaves the call id out", () => {
    const spoken: MobileMessage = {
      ...mobileMessage("message-1", [{ kind: "text", text: "Hi" }]),
      callId: "call-1",
    };
    const initial = snapshot([spoken]);

    const next = applyMobileThreadEvent(initial, {
      type: "thread.message.updated",
      seq: 5,
      payload: {
        messageId: "message-1",
        role: "bot",
        blocks: [{ kind: "text", text: "Hi. Talk soon." }],
      },
    });

    expect(next?.messages.find((message) => message.id === "message-1")).toMatchObject({
      callId: "call-1",
    });
  });

  it("prepends ordered history pages without duplicating the boundary message", () => {
    const initial = snapshot([mobileMessage("m-2", [], 2), mobileMessage("m-3", [], 3)], 2);

    const next = prependMobileMessagePage(initial, {
      threadId: "thread-1",
      messages: [
        mobileMessage("m-0", [], 0),
        mobileMessage("m-1", [], 1),
        mobileMessage("m-2", [], 2),
      ],
      olderCursor: null,
    });

    expect(next?.messages.map((item) => item.id)).toEqual(["m-0", "m-1", "m-2", "m-3"]);
    expect(next?.olderCursor).toBeNull();
  });

  it("retains loaded history across refresh while dropping stale progress", () => {
    const initial = snapshot(
      [
        mobileMessage("m-0", [], 0),
        mobileMessage("m-1", [], 1),
        mobileMessage("progress:run-1", [{ kind: "progress", text: "draft" }], 8),
      ],
      null,
    );
    const refreshed = snapshot([mobileMessage("m-1", [], 1), mobileMessage("m-2", [], 2)], 1);

    const next = mergeMobileSnapshot(initial, refreshed, true);

    expect(next.messages.map((item) => item.id)).toEqual(["m-0", "m-1", "m-2"]);
    expect(next.olderCursor).toBeNull();
  });

  it("accumulates progress deltas for the same run", () => {
    const first = applyMobileThreadEvent(snapshot(), {
      type: "thread.progress",
      runId: "run-1",
      payload: { delta: "Hel" },
    });
    const second = applyMobileThreadEvent(first, {
      type: "thread.progress",
      runId: "run-1",
      payload: { delta: "lo" },
    });

    expect(second?.messages).toEqual([
      {
        id: "progress:run-1",
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "progress", text: "Hello" }],
      },
    ]);
  });

  it("clears the previous phase on a new start and leaves live activity intact on history replay", () => {
    const run = { id: "run-1", status: "running" };
    const initial: MobileSnapshot = {
      ...snapshot([], 1),
      run,
      cursor: 8,
      runActivities: [{ runId: run.id, attempt: 1, steps: [], lastReplySeq: 8 }],
    };
    const replayed = applyMobileThreadEvent(initial, {
      type: "thread.message.created",
      seq: 7,
      runId: run.id,
      payload: { messageId: "older", role: "bot", blocks: [{ kind: "text", text: "Older" }] },
    });
    expect(replayed?.messages.map((message) => message.id)).toContain("older");
    expect(replayed?.runActivities).toBe(initial.runActivities);
    const restarted = applyMobileThreadEvent(replayed, {
      type: "run.started",
      seq: 9,
      runId: run.id,
    });
    expect(restarted?.runActivities).toEqual([]);
  });

  it("shows the live phase for a run absent from the original snapshot", () => {
    const started = applyMobileThreadEvent(snapshot(), {
      type: "run.started",
      seq: 4,
      runId: "new-run",
      botId: "bot-1",
    });
    const working = applyMobileThreadEvent(started, {
      type: "run.activity",
      seq: 5,
      runId: "new-run",
      payload: { attempt: 1, phase: "start", stepId: 1, kind: "shell" },
    });
    expect(selectRunStatus(working, working?.activeRuns ?? [], false)?.kind).toBe("shell");
  });

  it("keeps overlapping work pool runs and prioritizes the one waiting for input", () => {
    const first = { id: "pool-a", trigger: "work_pool", status: "running" };
    const initial = { ...snapshot(), run: first };
    const second = { runId: "pool-b", payload: { trigger: "work_pool" } };
    const queued = applyMobileThreadEvent(initial, { ...second, seq: 4, type: "run.queued" });
    expect(queued?.activeRuns).toMatchObject([{ id: "pool-b", status: "queued" }, first]);
    expect(selectRunStatus(queued, queued?.activeRuns ?? [], false)?.run.id).toBe(first.id);
    const waiting = applyMobileThreadEvent(queued, {
      runId: first.id,
      seq: 5,
      type: "run.waiting_input",
    });
    const running = applyMobileThreadEvent(waiting, { ...second, seq: 6, type: "run.started" });
    expect(running?.run).toMatchObject({ id: first.id, status: "waiting_input" });
    expect(running?.activeRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "waiting_input" }),
        expect.objectContaining({ id: "pool-b", status: "running" }),
      ]),
    );
    const resumed = applyMobileThreadEvent(running, {
      runId: first.id,
      seq: 7,
      type: "run.queued",
      payload: { trigger: "work_pool" },
    });
    expect(resumed?.run).toMatchObject({ id: first.id, status: "queued" });
    expect(resumed?.activeRuns).toHaveLength(2);
  });

  it("tracks mobile run activity and stops showing it when the run completes", () => {
    const run = { id: "run-1", botId: "bot-1", status: "running" };
    const initial = { ...snapshot(), run };
    const waiting = applyMobileThreadEvent(initial, {
      type: "run.activity",
      seq: 4,
      runId: run.id,
      payload: { phase: "start", kind: "model", attempt: 1, stepId: 1 },
    });
    expect(selectRunStatus(waiting, [run], false)?.kind).toBe("model");
    const drafting = applyMobileThreadEvent(waiting, {
      type: "run.activity",
      seq: 5,
      runId: run.id,
      payload: { phase: "start", kind: "file", object: "draft-18", attempt: 1, stepId: 2 },
    });
    expect(selectRunStatus(drafting, [run], false)).toMatchObject({
      kind: "file",
      generatedKiB: 18,
    });
    const finished = applyMobileThreadEvent(drafting, {
      type: "run.completed",
      seq: 6,
      runId: run.id,
    });
    expect(finished?.runActivities).toEqual([]);
    expect(selectRunStatus(finished, finished?.run ? [finished.run] : [], false)).toBeUndefined();
  });

  it("keeps one inspectable chart when a streamed answer commits and replays after refresh", () => {
    const chart = {
      kind: "chart",
      name: "Orders",
      spec: { marks: [{ type: "barX", options: { x: "count", y: "city" } }] },
      data: ["city,count", "East,42"],
    } satisfies MobileMessage["blocks"][number];
    const blocks = [{ kind: "text", text: "Sales" }, chart] satisfies MobileMessage["blocks"];
    const partial = applyMobileThreadEvent(snapshot(), {
      type: "thread.progress",
      seq: 4,
      runId: "run-1",
      payload: { text: "Sal", streaming: true },
    });
    const event = {
      type: "thread.message.created",
      seq: 5,
      runId: "run-1",
      payload: { messageId: "orders", messageSeq: 1, role: "bot", blocks },
    };
    const committed = applyMobileThreadEvent(partial, event)!;
    const refreshed = { ...snapshot([mobileMessage("orders", blocks, 1)]), cursor: 5 };
    for (const view of [committed, refreshed]) {
      const replay = applyMobileThreadEvent(view, event)!;
      expect(replay.messages.map((m) => m.id)).toEqual(["orders"]);
      expect(messageCardSegments(replay.messages[0]!.blocks)).toEqual([
        { kind: "content", blocks: [blocks[0]] },
        { kind: "chart", block: chart },
      ]);
    }
  });

  it("keeps hidden token progress so re-enabling streaming stays continuous", () => {
    const afterTokens = applyMobileThreadEvent(snapshot(), {
      type: "thread.progress",
      seq: 4,
      runId: "run-1",
      payload: { text: "Lis", streaming: true },
    });
    const afterDelta = applyMobileThreadEvent(afterTokens, {
      type: "thread.progress",
      seq: 5,
      runId: "run-1",
      payload: { delta: "bon", streaming: true },
    });

    expect(afterDelta?.cursor).toBe(5);
    expect(afterDelta?.messages).toEqual([
      {
        id: "progress:run-1",
        seq: 5,
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "progress", text: "Lisbon" }],
      },
    ]);
    expect(withLiveStreamingProgress(afterDelta, false)?.messages).toEqual([]);

    const afterComplete = applyMobileThreadEvent(afterDelta, {
      type: "thread.message.created",
      seq: 6,
      runId: "run-1",
      payload: {
        messageId: "m-final",
        role: "bot",
        blocks: [{ kind: "text", text: "Lisbon" }],
      },
    });
    expect(afterComplete?.messages).toEqual([
      expect.objectContaining({
        id: "m-final",
        blocks: [{ kind: "text", text: "Lisbon" }],
      }),
    ]);
  });

  it("resumes from retained tokens after streaming is turned back on mid-reply", () => {
    const afterPrefix = applyMobileThreadEvent(snapshot(), {
      type: "thread.progress",
      seq: 4,
      runId: "run-1",
      payload: { text: "Lis", streaming: true },
    });
    expect(withLiveStreamingProgress(afterPrefix, false)?.messages).toEqual([]);

    const afterResume = applyMobileThreadEvent(afterPrefix, {
      type: "thread.progress",
      seq: 5,
      runId: "run-1",
      payload: { delta: "bon", streaming: true },
    });
    expect(withLiveStreamingProgress(afterResume, true)?.messages).toEqual([
      {
        id: "progress:run-1",
        seq: 5,
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "progress", text: "Lisbon" }],
      },
    ]);
  });

  it("preserves progress from a legacy run-only snapshot", () => {
    const initial: MobileSnapshot = {
      ...snapshot([
        {
          ...mobileMessage("progress:run-legacy", [{ kind: "progress", text: "Still working" }]),
          runId: "run-legacy",
        },
      ]),
      run: { id: "run-legacy", status: "running" },
      activeRuns: undefined,
    };

    const next = applyMobileThreadEvent(initial, {
      type: "thread.progress",
      runId: "run-new",
      payload: { text: "New work" },
    });

    expect(next?.messages.map((item) => item.id)).toEqual([
      "progress:run-legacy",
      "progress:run-new",
    ]);
  });

  it("preserves concurrent progress when active-run metadata lags", () => {
    const initial: MobileSnapshot = {
      ...snapshot([
        {
          ...mobileMessage("progress:run-concurrent", [
            { kind: "progress", text: "Concurrent work" },
          ]),
          runId: "run-concurrent",
        },
      ]),
      run: { id: "run-current", status: "running" },
      activeRuns: [{ id: "run-current", status: "running" }],
    };

    const next = applyMobileThreadEvent(initial, {
      type: "thread.progress",
      runId: "run-current",
      payload: { text: "Current work" },
    });

    expect(next?.messages.map((item) => item.id)).toEqual([
      "progress:run-concurrent",
      "progress:run-current",
    ]);
  });

  it("holds live tool steps until mobile narration reaches a sentence boundary", () => {
    const narration = applyMobileThreadEvent(snapshot(), {
      type: "thread.progress",
      runId: "run-1",
      payload: { text: "Let me check " },
    });
    const pending = applyMobileThreadEvent(narration, {
      type: "agent.tool.called",
      runId: "run-1",
      payload: { name: "SLACK_FIND_CHANNELS" },
    });
    const completed = applyMobileThreadEvent(pending, {
      type: "thread.progress",
      runId: "run-1",
      payload: { delta: "now." },
    });

    expect(pending?.messages[0]?.blocks).toEqual([
      {
        kind: "progress",
        text: "Let me check ",
        pendingToolNames: ["SLACK_FIND_CHANNELS"],
      },
    ]);
    expect(completed?.messages[0]?.blocks).toEqual([
      { kind: "text", text: "Let me check now." },
      { kind: "steps", steps: [{ label: "Slack find channels", count: 1 }] },
    ]);
    expect(blockText(completed?.messages[0] as MobileMessage)).toBe(
      "Let me check now.\nSlack find channels",
    );
  });

  it("formats stored work steps without altering ordinary labels or counts", () => {
    const message = mobileMessage("work-steps", [
      {
        kind: "steps",
        steps: [
          { label: "Mcp  t3  t3 thread read", count: 2 },
          { label: "mcp__t3__future_operation", count: 1 },
          { label: "Open calendar", count: 1 },
        ],
      },
    ]);
    expect(blockText(message)).toBe("Read work session ×2 · Use a work tool · Open calendar");
  });

  it("formats channel messages with their platform attribution", () => {
    expect(
      blockText(
        mobileMessage("channel-1", [
          {
            kind: "channel_message",
            provider: "sendblue",
            transport: "SMS",
            channelId: "ch-1",
            fromAddress: "+15551234567",
            fromLabel: "Alex",
            text: "Hello from the group",
          },
        ]),
      ),
    ).toBe("SMS · Alex: Hello from the group");
    expect(
      blockText(
        mobileMessage("channel-2", [
          {
            kind: "channel_message",
            provider: "slack",
            channelId: "ch-2",
            fromAddress: "U123456",
            fromLabel: "Alex",
            text: "Hello from the group",
          },
        ]),
      ),
    ).toBe("Slack · Alex: Hello from the group");
  });

  it("deduplicates durable messages and replaces matching transient subagent state", () => {
    const initial = snapshot([
      mobileMessage("message-1", [{ kind: "text", text: "old" }]),
      mobileMessage("subagent:research", [
        {
          kind: "subagent",
          agentId: "research",
          name: "Research",
          task: "Search",
          status: "running",
        },
      ]),
      mobileMessage("subagent:other", [
        { kind: "subagent", agentId: "other", name: "Other", task: "Wait", status: "running" },
      ]),
      {
        ...mobileMessage("progress:run-1", [{ kind: "progress", text: "draft" }]),
        runId: "run-1",
      },
    ]);
    const completed = {
      kind: "subagent" as const,
      agentId: "research",
      name: "Research",
      task: "Search",
      status: "completed" as const,
      result: "Done",
    };

    const next = applyMobileThreadEvent(initial, {
      id: "event-1",
      type: "thread.message.created",
      seq: 9,
      runId: "run-1",
      payload: { messageId: "message-1", role: "bot", blocks: [completed] },
    });

    expect(next?.messages.map((item) => item.id)).toEqual(["message-1", "subagent:other"]);
    expect(next?.messages[0]?.blocks).toEqual([completed]);
  });

  it("keeps a replayed bot-to-bot marker in its durable transcript position", () => {
    const peerBlock = {
      kind: "bot_message_received" as const,
      fromBotId: "bot-peer",
      fromBotName: "Peer",
      text: "Please check this.",
    };
    const initial = snapshot([
      mobileMessage("peer-message", [peerBlock], 1),
      mobileMessage("newer-message", [{ kind: "text", text: "Working on it." }], 2),
    ]);

    const next = applyMobileThreadEvent(initial, {
      type: "thread.message.created",
      seq: 9,
      payload: { messageId: "peer-message", role: "user", blocks: [peerBlock] },
    });

    expect(next?.messages.map((message) => message.id)).toEqual(["peer-message", "newer-message"]);
  });

  it("clears loaded history and active state when another client clears the thread", () => {
    const initial = snapshot([mobileMessage("message-1", [{ kind: "text", text: "old" }])], 1);
    initial.run = { id: "run-1", status: "running" };

    const next = applyMobileThreadEvent(initial, { type: "thread.cleared", seq: 12 });

    expect(next).toMatchObject({ cursor: 12, messages: [], olderCursor: null, run: null });
  });

  it("applies the durable waiting-input run transition", () => {
    const initial: MobileSnapshot = { ...snapshot(), run: { id: "run-1", status: "running" } };
    const waiting = applyMobileThreadEvent(initial, {
      type: "run.waiting_input",
      runId: "run-1",
      seq: 8,
    });

    expect(waiting?.run?.status).toBe("waiting_input");
    expect(waiting?.cursor).toBe(8);
    const repeated = applyMobileThreadEvent(waiting, {
      type: "run.waiting_input",
      runId: "run-1",
      seq: 9,
    });
    expect(repeated?.cursor).toBe(9);
    expect(repeated?.run).toBe(waiting?.run);
  });

  it("applies computer takeover requests as waiting_takeover", () => {
    const progress = mobileMessage("progress:run-1", [{ kind: "progress", text: "working…" }], 1);
    const initial: MobileSnapshot = {
      ...snapshot([progress]),
      run: { id: "run-1", status: "running" },
      activeRuns: [{ id: "run-1", status: "running" }],
    };
    const waiting = applyMobileThreadEvent(initial, {
      type: "computer.takeover.requested",
      runId: "run-1",
      seq: 10,
    });

    expect(waiting?.run?.status).toBe("waiting_takeover");
    expect(waiting?.activeRuns?.[0]?.status).toBe("waiting_takeover");
    expect(waiting?.messages.some((message) => message.id.startsWith("progress:"))).toBe(false);
    expect(waiting?.cursor).toBe(10);
  });

  it("inserts a peer takeover run that was absent from the open snapshot", () => {
    const progress = mobileMessage(
      "progress:run-peer",
      [{ kind: "progress", text: "working…" }],
      1,
    );
    const initial: MobileSnapshot = {
      ...snapshot([progress]),
      run: { id: "run-user", status: "running", observedEventSeq: 3 },
      activeRuns: [{ id: "run-user", status: "running", observedEventSeq: 3 }],
      computer: {
        state: "running",
        controlHolder: "bot",
        screenAvailable: true,
        mode: "team",
        busyBotName: "Peer",
      },
    };

    const waiting = applyMobileThreadEvent(initial, {
      type: "computer.takeover.requested",
      runId: "run-peer",
      botId: "bot-peer",
      seq: 12,
    });

    expect(waiting?.run).toEqual({ id: "run-peer", botId: "bot-peer", status: "waiting_takeover" });
    expect(waiting?.activeRuns).toEqual([
      { id: "run-user", status: "running", observedEventSeq: 3 },
      { id: "run-peer", botId: "bot-peer", status: "waiting_takeover" },
    ]);
    expect(waiting?.messages.some((message) => message.id.startsWith("progress:"))).toBe(false);
    expect(waiting?.computer?.busyBotName).toBeNull();
  });

  it("advances the cursor for durable message events", () => {
    const next = applyMobileThreadEvent(snapshot(), {
      type: "thread.message.created",
      seq: 11,
      payload: { messageId: "message-1", role: "bot", blocks: [{ kind: "text", text: "Done" }] },
    });

    expect(next?.cursor).toBe(11);
  });

  it("preserves ask actions and runId on created messages", () => {
    const initial = snapshot();
    const askBlock = {
      kind: "ask",
      text: "Review before writing",
      detail: "title: Result",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow" },
        { id: "deny", label: "Deny" },
      ],
    };

    const next = applyMobileThreadEvent(initial, {
      type: "thread.message.created",
      runId: "run-1",
      payload: { messageId: "message-ask", role: "bot", blocks: [askBlock] },
    });

    expect(next?.messages.at(-1)).toMatchObject({
      id: "message-ask",
      runId: "run-1",
      blocks: [askBlock],
    });
  });

  it("updates a waiting group run without replacing the newer active run", () => {
    const initial: MobileSnapshot = {
      ...snapshot(),
      run: { id: "run-newer", status: "running", observedEventSeq: 3 },
      activeRuns: [
        { id: "run-newer", status: "running", observedEventSeq: 3 },
        { id: "run-waiting", status: "running" },
      ],
    };

    const waiting = applyMobileThreadEvent(initial, {
      type: "run.waiting_input",
      runId: "run-waiting",
    });

    expect(waiting?.run).toEqual({ id: "run-newer", status: "running", observedEventSeq: 3 });
    expect(waiting?.activeRuns).toEqual([
      { id: "run-newer", status: "running", observedEventSeq: 3 },
      { id: "run-waiting", status: "waiting_input", observedEventSeq: 3 },
    ]);
  });

  it("updates and clears a quota wait without interrupting another group run", () => {
    const other = { id: "run-a", botId: "bot-a", status: "running", observedEventSeq: 3 };
    const run = { id: "run-b", botId: "bot-b", status: "running" };
    const initial: MobileSnapshot = {
      ...snapshot([
        { ...mobileMessage("progress:run-a", [{ kind: "progress", text: "A" }]), runId: other.id },
        { ...mobileMessage("progress:run-b", [{ kind: "progress", text: "B" }]), runId: run.id },
      ]),
      groupId: "group-1",
      run: other,
      activeRuns: [other, run],
    };
    const event = {
      type: "run.waiting_limit",
      seq: 4,
      runId: run.id,
      botId: run.botId,
      payload: { until: "2026-11-09T09:00:00.000Z" },
    };
    const waiting = applyMobileThreadEvent(initial, event);
    expect(waiting?.run).toEqual(other);
    expect(waiting?.messages.map((message) => message.id)).toEqual(["progress:run-a"]);
    expect(waiting?.activeRuns).toMatchObject([
      other,
      { ...run, status: "waiting_limit", quotaWaitUntil: event.payload.until },
    ]);

    const until = "2026-11-09T10:00:00.000Z";
    const updated = applyMobileThreadEvent(waiting, { ...event, seq: 5, payload: { until } });
    expect(updated?.activeRuns?.[1]?.quotaWaitUntil).toBe(until);
    const deferred = applyMobileThreadEvent(updated, {
      ...event,
      seq: 6,
      payload: { until, waitingForComputer: true },
    });
    expect(deferred?.run).toEqual(other);
    expect(deferred?.activeRuns?.[1]).toMatchObject({
      id: run.id,
      status: "waiting_limit",
      quotaWaitUntil: until,
      quotaWaitForComputer: true,
    });
    const newProviderWait = applyMobileThreadEvent(deferred, { ...event, seq: 7 });
    expect(newProviderWait?.activeRuns?.[1]?.quotaWaitForComputer).toBeUndefined();

    const resumed = applyMobileThreadEvent(deferred, {
      type: "run.started",
      seq: 7,
      runId: run.id,
      botId: run.botId,
    });
    expect(resumed?.activeRuns).toMatchObject([other, run]);
    expect(resumed?.activeRuns?.[1]?.quotaWaitUntil).toBeUndefined();
    expect(resumed?.activeRuns?.[1]?.quotaWaitForComputer).toBeUndefined();
    expect(applyMobileThreadEvent(resumed, event)).toBe(resumed);

    const failed = applyMobileThreadEvent(deferred, {
      type: "run.failed",
      seq: 7,
      runId: run.id,
      botId: run.botId,
      payload: { error: "Model unavailable" },
    });
    expect(failed?.run).toMatchObject({ id: run.id, status: "failed", error: "Model unavailable" });
    expect(failed?.run?.quotaWaitForComputer).toBeUndefined();
    expect(failed?.activeRuns).toEqual([other]);
  });

  it("keeps an actionable direct run and its supplemental quota wait", () => {
    const ask = { id: "ask", botId: "bot-a", status: "waiting_input", observedEventSeq: 3 };
    const initial: MobileSnapshot = { ...snapshot([]), run: ask, activeRuns: [ask] };
    const waiting = applyMobileThreadEvent(initial, {
      type: "run.waiting_limit",
      seq: 4,
      runId: "quota",
      botId: ask.botId,
      payload: { until: "2026-11-09T09:00:00.000Z" },
    });
    expect(waiting?.run).toEqual(ask);
    expect(waiting?.activeRuns).toMatchObject([
      ask,
      { id: "quota", status: "waiting_limit", quotaWaitUntil: "2026-11-09T09:00:00.000Z" },
    ]);
  });

  it("clears only the terminal run's live progress", () => {
    const runA = { id: "run-a", status: "running", observedEventSeq: 3 };
    const runB = { id: "run-b", status: "running", observedEventSeq: 3 };
    const initial: MobileSnapshot = {
      ...snapshot([
        {
          ...mobileMessage("progress:run-a", [{ kind: "progress", text: "A" }]),
          runId: runA.id,
        },
        {
          ...mobileMessage("progress:run-b", [{ kind: "progress", text: "B" }]),
          runId: runB.id,
        },
      ]),
      run: runA,
      activeRuns: [runA, runB],
    };

    const next = applyMobileThreadEvent(initial, {
      type: "run.cancelled",
      seq: 10,
      runId: runA.id,
    });

    expect(next?.messages.map((item) => item.id)).toEqual(["progress:run-b"]);
    expect(next?.run).toEqual(runB);
    expect(next?.activeRuns).toEqual([runB]);
    expect(next?.cursor).toBe(10);
  });

  it("keeps full cleaned failure details within the byte budget", () => {
    const initial: MobileSnapshot = { ...snapshot(), run: { id: "run-a", status: "running" } };
    const diagnostic = `${"x".repeat(8155)} sk-synthetic-only-credential-value-0123456789 ${"more diagnostics ".repeat(30)}`;
    const next = applyMobileThreadEvent(initial, {
      type: "run.failed",
      seq: 11,
      runId: "run-a",
      payload: { error: diagnostic },
    });
    expect(next?.run?.status).toBe("failed");
    const details = next?.run?.error ?? "";
    expect(details.length).toBeGreaterThan(300);
    expect(details).not.toContain("sk-synthetic");
    expect(new TextEncoder().encode(details).length).toBeLessThanOrEqual(8192);
    expect(details.endsWith("\n[Diagnostics truncated at 8 KiB]")).toBe(true);
  });

  it("keeps a failed member run's error while another member run is still active", () => {
    const runA = { id: "run-a", status: "running", observedEventSeq: 3 };
    const runB = { id: "run-b", status: "running", observedEventSeq: 3 };
    const initial: MobileSnapshot = {
      ...snapshot([
        {
          ...mobileMessage("progress:run-b", [{ kind: "progress", text: "B" }]),
          runId: runB.id,
        },
      ]),
      run: runA,
      activeRuns: [runA, runB],
    };

    const next = applyMobileThreadEvent(initial, {
      type: "run.failed",
      seq: 11,
      runId: runB.id,
      payload: { error: "member exploded" },
    });

    expect(next?.activeRuns).toEqual([runA]);
    expect(next?.run).toEqual({ ...runB, status: "failed", error: "member exploded" });
    expect(next?.messages).toEqual([]);
  });

  it("updates a cloud agent card from thread.cloud_agent", () => {
    const initial = snapshot([
      mobileMessage("msg-ca", [
        {
          kind: "cloud_agent",
          agentId: "ca-1",
          title: "Add README",
          status: "running",
          url: "https://example.test/agents/ca-1",
        },
      ]),
    ]);

    const next = applyMobileThreadEvent(initial, {
      type: "thread.cloud_agent",
      seq: 9,
      payload: {
        messageId: "msg-ca",
        agentId: "ca-1",
        title: "Add README",
        status: "finished",
        url: "https://example.test/agents/ca-1",
        branch: "cursor/add-readme",
        prUrl: "https://github.com/example/repo/pull/1",
      },
    });

    expect(next?.cursor).toBe(9);
    expect(next?.messages[0]?.blocks[0]).toEqual({
      kind: "cloud_agent",
      agentId: "ca-1",
      title: "Add README",
      status: "finished",
      url: "https://example.test/agents/ca-1",
      branch: "cursor/add-readme",
      prUrl: "https://github.com/example/repo/pull/1",
    });
  });

  it("leaves the snapshot unchanged for unrelated events", () => {
    const initial = snapshot();
    expect(applyMobileThreadEvent(initial, { type: "run.started" })).toBe(initial);
    expect(applyMobileThreadEvent(null, { type: "thread.progress" })).toBeNull();
  });
});

function signedInSpaceStore(spaceId: string) {
  return new Map<string, string>([
    ["rakazo.session_token", "synthetic-session"],
    ["rakazo.space_id", spaceId],
  ]);
}

function mockSecureStore(store: Map<string, string>) {
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => store.get(key) ?? null);
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    store.delete(key);
  });
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    store.set(key, value);
  });
}

function deferredFetch() {
  let resolveFetch: (response: Response) => void = () => undefined;
  let markStarted: () => void = () => undefined;
  const fetchStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolveResponse) => {
        resolveFetch = resolveResponse;
        markStarted();
      }),
  );
  return {
    fetchMock,
    fetchStarted,
    resolveFetch: (response: Response) => resolveFetch(response),
  };
}

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

/** A failed procedure as the oRPC server sends it. */
function rpcErrorResponse(status: number, code: string, message: string) {
  return jsonResponse({ json: { defined: false, code, status, message } }, { status });
}

function snapshot(
  messages: MobileMessage[] = [],
  olderCursor: number | null = null,
): MobileSnapshot {
  return {
    botId: "bot-1",
    threadId: "thread-1",
    cursor: 3,
    messages,
    olderCursor,
    run: null,
    computer: {
      state: "running",
      controlHolder: "bot",
      screenAvailable: true,
      mode: "team",
      busyBotName: null,
    },
  };
}

function mobileMessage(id: string, blocks: MobileMessage["blocks"], seq?: number): MobileMessage {
  return { id, threadId: "thread-1", seq, role: "bot", blocks };
}

describe("mobile clipboard text", () => {
  it("copies message content with transport labels and omits card chrome", async () => {
    const { copyableMobileMessageText } = await import("./api");
    expect(
      copyableMobileMessageText({
        id: "message",
        role: "bot",
        blocks: [
          { kind: "text", text: "Hello" },
          {
            kind: "channel_message",
            provider: "sendblue",
            transport: "SMS",
            channelId: "ch-1",
            fromAddress: "+15551234567",
            fromLabel: "Sender",
            text: "Reply",
          },
          { kind: "card", lines: [] },
        ],
      }),
    ).toBe("Hello\nSMS · Sender: Reply");
  });

  it("keeps original boundary whitespace in both selection and copy", async () => {
    const { copyableMobileMessageText, selectableMobileMessageText } = await import("./api");
    const message: MobileMessage = {
      id: "message",
      role: "user",
      blocks: [{ kind: "text", text: "    indented\nnext  " }],
    };
    expect(selectableMobileMessageText(message)).toBe("    indented\nnext  ");
    expect(copyableMobileMessageText(message)).toBe("    indented\nnext  ");
  });
});

it.each([502, 429])("localizes non-JSON deletion-code HTTP %s", async (status) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<html>Gateway error</html>", { status })),
  );
  await expect(requestAccountDeletionCode()).rejects.toThrow("Could not continue");
});

it("sends the deletion-code request with a JSON body", async () => {
  const fetchMock = vi.fn(async () => jsonResponse({ status: true }));
  vi.stubGlobal("fetch", fetchMock);

  await requestAccountDeletionCode();

  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("http://127.0.0.1:3100/api/auth/request-account-deletion");
  expect(init.headers).toMatchObject({ "content-type": "application/json" });
  expect(init.body).toBe("{}");
});

it("localizes non-JSON successful account-security responses", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<html>Gateway error</html>")),
  );
  await expect(fetchAccountSecurity()).rejects.toThrow("Could not load sign-in options");
});

/** Real session/selection code; only the native persistence boundary is held in memory. */
async function verifiedScopeStorage() {
  const storage = new Map<string, string>();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => storage.get(key) ?? null);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    storage.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    storage.delete(key);
  });
  await saveSessionToken("fake-verified-owner");
  await selectSpace("space-b");
  return storage;
}

describe("mobile released takeover observation", () => {
  function waiting(): MobileSnapshot {
    return mergeMobileSnapshot(null, {
      ...snapshot(
        [
          {
            ...mobileMessage(
              "takeover",
              [{ kind: "computer", state: "Needs you", text: "Continue" }],
              1,
            ),
            runId: "run-1",
          },
          {
            ...mobileMessage("other", [{ kind: "computer", state: "Needs you", text: "Other" }], 2),
            runId: "run-2",
          },
        ],
        1,
      ),
      cursor: 10,
      groupId: "group-1",
      run: { id: "run-1", botId: "bot-1", status: "waiting_takeover" },
      activeRuns: [
        { id: "run-1", botId: "bot-1", status: "waiting_takeover" },
        { id: "run-2", botId: "bot-2", status: "running" },
      ],
      members: [
        { botId: "bot-1", name: "One", color: "slate", status: "waiting_takeover" },
        { botId: "bot-2", name: "Two", color: "slate", status: "running" },
      ],
    });
  }

  it.each(["Done", "Skipped"])("keeps the committed %s card and releases only its Run", (state) => {
    const initial = waiting();
    const updated = applyMobileThreadEvent(initial, {
      type: "thread.message.updated",
      seq: 11,
      threadId: "thread-1",
      runId: "run-1",
      botId: "bot-1",
      payload: {
        messageId: "takeover",
        messageSeq: 1,
        role: "bot",
        blocks: [{ kind: "computer", state, text: "Continue" }],
      },
    })!;
    const released = applyMobileThreadEvent(updated, {
      type: "computer.takeover.released",
      seq: 12,
      threadId: "thread-1",
      runId: "run-1",
      botId: "bot-1",
      payload: { reason: "done", holder: "none" },
    })!;
    expect(released.run?.status).toBe("queued");
    expect(released.activeRuns?.map((run) => run.status)).toEqual(["queued", "running"]);
    expect(released.activeRuns?.[1]).toBe(initial.activeRuns?.[1]);
    expect(released.members?.[0]?.status).toBe("queued");
    expect(released.members?.[1]).toBe(initial.members?.[1]);
    expect(released.messages[0]).toMatchObject({
      threadId: "thread-1",
      seq: 1,
      runId: "run-1",
      blocks: [{ kind: "computer", state }],
    });
    expect(released.messages[1]?.blocks).toBe(initial.messages[1]?.blocks);
    expect(released.cursor).toBe(12);
    expect(released.olderCursor).toBe(1);
  });

  it.each(["queued", "leased", "running", "cancelled", "failed", "completed"])(
    "does not revive a %s Run",
    (status) => {
      const initial = waiting();
      const run = { ...initial.run!, status };
      const next = applyMobileThreadEvent(
        { ...initial, run, activeRuns: [run] },
        { type: "computer.takeover.released", seq: 12, runId: "run-1", botId: "bot-1" },
      )!;
      expect(next.run).toBe(run);
      expect(next.activeRuns?.[0]).toBe(run);
      expect(next.members).toBe(initial.members);
      expect(next.cursor).toBe(12);
    },
  );

  it("preserves the displayed failure and sibling active Runs when another Run resumes", () => {
    const initial = waiting();
    const failed = {
      id: "failed",
      status: "failed",
      error: "Retained failure",
      observedEventSeq: 10,
    };
    const next = applyMobileThreadEvent(
      { ...initial, run: failed },
      { type: "computer.takeover.released", seq: 12, runId: "run-1", botId: "bot-1" },
    )!;
    expect(next.run).toBe(failed);
    expect(next.activeRuns?.map((run) => run.status)).toEqual(["queued", "running"]);
  });

  it.each([undefined, "unknown"])("does not insert a released Run for %s", (runId) => {
    const initial = waiting();
    const next = applyMobileThreadEvent(initial, {
      type: "computer.takeover.released",
      seq: 12,
      runId,
      botId: "bot-1",
    })!;
    expect(next.run).toBe(initial.run);
    expect(next.activeRuns).toBe(initial.activeRuns);
    expect(next.members).toBe(initial.members);
    expect(next.cursor).toBe(12);
  });

  it("rejects older same-thread snapshots while accepting a lower cursor in another thread", () => {
    const initial = waiting();
    const old = { ...initial, cursor: 8, run: { ...initial.run!, status: "running" } };
    expect(mergeMobileSnapshot(initial, old, true)).toBe(initial);
    const other = { ...old, threadId: "thread-other", cursor: 0 };
    expect(mergeMobileSnapshot(initial, other, true)).toMatchObject({
      ...other,
      messages: other.messages.map((message) => ({ ...message, observedEventSeq: 0 })),
    });
    const gate = {
      fetched: old,
      onScreen: initial,
      requestGeneration: 1,
      currentGeneration: 1,
      requestEpoch: 1,
      currentEpoch: 1,
      targetBotId: "bot-1",
      activeBotId: "bot-1",
      targetGroupId: undefined,
      activeGroupId: undefined,
    };
    expect(mobileThreadRefreshResult(gate)).toEqual({ commit: false, snapshot: initial });
  });

  it("keeps waiting only at the same cursor and accepts a newer release snapshot", () => {
    const initial = waiting();
    const incoming = {
      ...initial,
      run: { ...initial.run!, status: "queued" },
      activeRuns: [{ ...initial.activeRuns![0]!, status: "queued" }, initial.activeRuns![1]!],
    };
    expect(mergeMobileSnapshot(initial, incoming).run?.status).toBe("waiting_takeover");
    expect(mergeMobileSnapshot(initial, { ...incoming, cursor: 11 }).run?.status).toBe("queued");
  });

  it("does not roll back known card or lifecycle payloads while hydrating missing durable history", () => {
    const initial = waiting();
    const queued = { ...initial.run!, status: "queued" };
    const settled: MobileSnapshot = {
      ...initial,
      cursor: 12,
      run: queued,
      activeRuns: [queued],
      messages: [
        {
          ...initial.messages[0]!,
          blocks: [{ kind: "computer", state: "Done", text: "Continue" }],
        },
      ],
    };
    for (const stale of [
      { type: "computer.takeover.requested", seq: 10, runId: "run-1" },
      { type: "computer.takeover.released", seq: 11, runId: "run-1" },
      {
        type: "thread.message.updated",
        seq: 10,
        runId: "run-1",
        payload: {
          messageId: "takeover",
          messageSeq: 1,
          role: "bot",
          blocks: [{ kind: "computer", state: "Needs you", text: "Continue" }],
        },
      },
    ])
      expect(applyMobileThreadEvent(settled, stale)).toBe(settled);
    const history = applyMobileThreadEvent(settled, {
      type: "thread.message.created",
      seq: 7,
      threadId: "thread-1",
      payload: {
        messageId: "historical",
        messageSeq: 0,
        role: "bot",
        blocks: [{ kind: "text", text: "Earlier" }],
      },
    })!;
    expect(history.cursor).toBe(12);
    expect(history.run).toBe(queued);
    expect(history.messages.map((item) => item.id)).toEqual(["historical", "takeover"]);
  });

  it("ignores a release from another thread", () => {
    const initial = waiting();
    expect(
      applyMobileThreadEvent(initial, {
        type: "computer.takeover.released",
        seq: 15,
        threadId: "other-thread",
        runId: "run-1",
      }),
    ).toBe(initial);
  });
});

describe("mobile durable card replay version", () => {
  it("applies a newer historical card payload without moving the thread cursor backwards", () => {
    const initial = {
      ...snapshot([mobileMessage("recent", [{ kind: "text", text: "Later" }], 9)], 9),
      cursor: 20,
    };
    const created = {
      type: "thread.message.created",
      seq: 7,
      threadId: "thread-1",
      runId: "run-1",
      payload: {
        messageId: "historical-card",
        messageSeq: 0,
        role: "bot",
        blocks: [{ kind: "computer", state: "Needs you", text: "Continue" }],
      },
    };
    const hydrated = applyMobileThreadEvent(initial, created)!;
    const updated = applyMobileThreadEvent(hydrated, {
      ...created,
      type: "thread.message.updated",
      seq: 11,
      payload: {
        ...created.payload,
        blocks: [{ kind: "computer", state: "Done", text: "Continue" }],
      },
    })!;
    expect(updated.cursor).toBe(20);
    expect(updated.messages[0]).toMatchObject({
      seq: 0,
      blocks: [{ kind: "computer", state: "Done" }],
    });
    expect(applyMobileThreadEvent(updated, created)).toBe(updated);
  });
});

describe("mobile screen released-event callback", () => {
  function screenCallback() {
    const source = readFileSync(new URL("../app/thread.tsx", import.meta.url), "utf8");
    const start = source.indexOf(
      "            (event) => {",
      source.indexOf("const subscriptionGeneration = ++liveSubscriptionGeneration.current"),
    );
    const end = source.indexOf("            abort.signal,", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const callback = source.slice(start, end).trim().replace(/,$/, "");
    const state = { session: 1, selection: 1 };
    const abort = new AbortController();
    const snapRef = {
      current: {
        ...snapshot(),
        cursor: 10,
        run: { id: "run-1", botId: "bot-1", status: "waiting_takeover", observedEventSeq: 10 },
        activeRuns: [
          { id: "run-1", botId: "bot-1", status: "waiting_takeover", observedEventSeq: 10 },
        ],
      } as MobileSnapshot | null,
    };
    const activeBotId = { current: "bot-1" as string | undefined };
    const liveSubscriptionGeneration = { current: 1 };
    const pendingMemoryCleanupEvents = { current: new Map() };
    const memoryCleanupOwnerRef = { current: "owner-one" };
    const commitSnap = vi.fn((next: MobileSnapshot | null) => {
      snapRef.current = next;
    });
    const scope = {
      abort,
      sessionGeneration: 1,
      selectionGeneration: 1,
      subscriptionGeneration: 1,
      currentSessionGeneration: () => state.session,
      currentSpaceSelectionGeneration: () => state.selection,
      botId: "bot-1",
      groupId: undefined,
      activeBotId,
      activeGroupId: { current: undefined },
      liveSubscriptionGeneration,
      pendingMemoryCleanupEvents,
      memoryCleanupOwnerRef,
      snapRef,
      replyEventObserver: { current: vi.fn() },
      notifyPageSave: vi.fn(),
      commitSnap,
      applyMobileThreadEvent,
      observeMemoryCleanup,
      threadClearCancelledRunIds,
      isRunTerminalEvent: (event: { type: string }) =>
        event.type.startsWith("run.") && event.type !== "run.waiting_input",
      expandedHistoryThread: { current: null },
      pinnedAroundRef: { current: null },
      jumpScrollTarget: { current: null },
      jumpAnchor: { current: { release: vi.fn() } },
      historyEpoch: { current: 1 },
      readVisibleTarget: { current: null },
      refreshMentionBots: vi.fn(),
      markReadIfVisible: vi.fn(),
      refresh: vi.fn(async () => {}),
    };
    const handler = new Function(
      ...Object.keys(scope),
      ts.transpileModule(
        `let cursor = 10; let retryMs = 250; const callback = ${callback}; return callback;`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
      ).outputText,
    )(...Object.values(scope)) as (event: Parameters<typeof applyMobileThreadEvent>[1]) => void;
    return {
      handler,
      notifyPageSave: scope.notifyPageSave,
      snapRef,
      commitSnap,
      state,
      abort,
      activeBotId,
      liveSubscriptionGeneration,
      pendingMemoryCleanupEvents,
    };
  }

  it("forwards Page saves only from the active thread subscription", () => {
    const h = screenCallback();
    const event = {
      type: "agent.tool.completed",
      seq: 11,
      botId: "bot-1",
      threadId: "thread-1",
      payload: { name: "save_page", outcome: "succeeded" },
    } as const;
    h.handler({ ...event, threadId: "other-thread" });
    expect(h.notifyPageSave).not.toHaveBeenCalled();
    h.handler(event);
    expect(h.notifyPageSave).toHaveBeenCalledExactlyOnceWith("bot-1", event);
    h.state.selection++;
    h.handler({ ...event, seq: 12 });
    expect(h.notifyPageSave).toHaveBeenCalledOnce();
  });

  it("routes the screen's real released callback into the thread reducer", () => {
    const h = screenCallback();
    h.handler({
      type: "computer.takeover.released",
      seq: 11,
      runId: "run-1",
      botId: "bot-1",
      threadId: "thread-1",
    });
    expect(h.snapRef.current?.run?.status).toBe("queued");
    expect(h.snapRef.current?.cursor).toBe(11);
  });

  it("routes late cleanup metadata through the real screen subscription without changing its Run", () => {
    const h = screenCallback();
    const currentRun = h.snapRef.current?.run;
    h.handler({
      type: "thread.meta",
      seq: 11,
      botId: "bot-1",
      threadId: "thread-1",
      payload: { memoryCleanupUnconfirmed: true },
    });
    expect(h.snapRef.current?.memoryCleanupUnconfirmed).toBe(true);
    expect(h.snapRef.current?.cursor).toBe(11);
    expect(h.snapRef.current?.run).toBe(currentRun);
    expect(h.commitSnap).toHaveBeenCalledOnce();
  });

  it("retains metadata before a cold jump commits its first snapshot", () => {
    const h = screenCallback();
    h.snapRef.current = null;
    h.handler({
      type: "thread.meta",
      threadId: "thread-1",
      botId: "bot-1",
      seq: 11,
      payload: { memoryCleanupUnconfirmed: true, memoryCleanupPending: true },
    });
    expect(h.commitSnap).not.toHaveBeenCalled();
    expect(h.pendingMemoryCleanupEvents.current.get("thread-1")).toEqual({
      seq: 11,
      owner: "owner-one",
      subscription: 1,
      unconfirmed: true,
      pending: true,
    });
  });

  it("routes pending-only cleanup settlement through the actual visible screen callback", () => {
    const h = screenCallback();
    const run = h.snapRef.current?.run;
    const event = {
      type: "thread.meta",
      threadId: "thread-1",
      botId: "bot-1",
      seq: 11,
      payload: { memoryCleanupPending: true },
    };
    h.handler(event);
    expect(h.snapRef.current?.memoryCleanupPending).toBe(true);
    h.handler({ ...event, seq: 12, payload: { memoryCleanupPending: false } });
    expect(h.snapRef.current?.memoryCleanupPending).toBe(false);
    expect(h.snapRef.current?.memoryCleanupUnconfirmed).toBeUndefined();
    expect(h.snapRef.current?.run).toBe(run);
    expect(h.commitSnap).toHaveBeenCalledTimes(2);
  });

  it.each(["abort", "reader", "target", "Space", "session"])(
    "does not apply an old screen callback after %s changes",
    (change) => {
      const h = screenCallback();
      if (change === "abort") h.abort.abort();
      else if (change === "reader") h.liveSubscriptionGeneration.current += 1;
      else if (change === "target") h.activeBotId.current = "bot-2";
      else if (change === "Space") h.state.selection += 1;
      else h.state.session += 1;
      h.handler({
        type: "thread.message.updated",
        seq: 11,
        runId: "run-1",
        botId: "bot-1",
        threadId: "thread-1",
        payload: {
          messageId: "old-card",
          messageSeq: 1,
          blocks: [{ kind: "computer", state: "Done", text: "Continue" }],
        },
      });
      expect(h.commitSnap).not.toHaveBeenCalled();
    },
  );
});

describe("mobile cleared takeover history barrier", () => {
  const oldCard = () => ({
    type: "thread.message.created",
    seq: 7,
    payload: {
      messageId: "old-card",
      messageSeq: 0,
      role: "bot",
      blocks: [{ kind: "computer", state: "Needs you", text: "Old" }],
    },
  });
  it("does not hydrate an old unknown card after clear or an authoritative empty snapshot", () => {
    const cleared = applyMobileThreadEvent(snapshot(), { type: "thread.cleared", seq: 20 })!;
    expect(applyMobileThreadEvent(cleared, oldCard())).toBe(cleared);
    const empty = { ...snapshot(), cursor: 30 };
    expect(applyMobileThreadEvent(empty, { ...oldCard(), seq: 24 })).toBe(empty);
  });
  it.each(["succeeded", "failed", "unsent"] as const)(
    "updates only the stopped source outside the latest 100 messages (%s)",
    (outcome) => {
      const source = {
        ...mobileMessage("source", [], 1),
        role: "user" as const,
        cancelledActions: [{ effectId: "order", state: "unknown" as const }],
      };
      const recent = Array.from({ length: 100 }, (_, index) =>
        mobileMessage(`later-${index}`, [], index + 2),
      );
      const previous = { ...snapshot([source, ...recent]), cursor: 110 };
      const head = { ...snapshot(recent, 2), cursor: 111 };
      const loaded = mergeMobileSnapshot(previous, head, true);
      expect(loaded.messages[0]?.id).toBe(source.id);
      const actions = outcome === "unsent" ? [] : [{ effectId: "order", state: outcome }];
      const update = {
        type: "thread.meta",
        threadId: "thread-1",
        seq: 112,
        payload: { messageId: source.id, cancelledActions: actions },
      };
      const next = applyMobileThreadEvent(loaded, update)!;
      expect(next.messages[0]?.cancelledActions).toEqual(actions.length ? actions : undefined);
      expect(next.messages.slice(1).some((message) => message.cancelledActions)).toBe(false);
      expect(next.messages).toHaveLength(101);
      expect(next.cursor).toBe(112);
      expect(
        applyMobileThreadEvent(next, {
          ...update,
          seq: 111,
          payload: { messageId: source.id, cancelledActions: source.cancelledActions },
        })?.messages[0]?.cancelledActions,
      ).toEqual(actions.length ? actions : undefined);
      expect(applyMobileThreadEvent(snapshot([]), update)?.messages).toEqual([]);

      // An older-page request saw "unknown" before the receipt arrived, but
      // the browser only receives its response after a new latest-page read.
      const unloaded = applyMobileThreadEvent(head, update)!;
      const refreshed = mergeMobileSnapshot(unloaded, { ...head, cursor: 113 }, true);
      const page = { threadId: head.threadId, messages: [source], olderCursor: null };
      const delayed = prependMobileMessagePage(refreshed, page, head.cursor)!;
      expect(delayed.messages[0]?.id).toBe(source.id);
      expect(delayed.messages[0]?.cancelledActions).toEqual(actions.length ? actions : undefined);
      expect(delayed.messages).toHaveLength(101);
      expect(delayed.cursor).toBe(113);
      if (outcome !== "unsent") {
        const olderRead = { ...head, cursor: update.seq, messages: [source] };
        const refresh = mergeMobileSnapshot(unloaded, olderRead);
        expect(refresh.messages[0]?.cancelledActions).toEqual(actions);
        expect(
          prependMobileMessagePage(unloaded, page, update.seq)?.messages[0]?.cancelledActions,
        ).toEqual(actions);
        const other = [{ effectId: "other", state: "unknown" as const }];
        const replaced = { ...olderRead, messages: [{ ...source, cancelledActions: other }] };
        expect(mergeMobileSnapshot(unloaded, replaced).messages[0]?.cancelledActions).toEqual(
          other,
        );
        const removed = { ...olderRead, messages: [{ ...source, cancelledActions: undefined }] };
        expect(
          mergeMobileSnapshot(unloaded, removed).messages[0]?.cancelledActions,
        ).toBeUndefined();
      }
    },
  );

  it("keeps terminal-only receipts across later activity and refuses a different thread", () => {
    const source = { ...mobileMessage("source", [], 1), role: "user" as const };
    const initial = snapshot([source]);
    const stopped = {
      type: "run.cancelled",
      seq: 4,
      threadId: "thread-1",
      runId: "old",
      payload: { messageId: "source", cancelledActions: [{ effectId: "one", state: "unknown" }] },
    };
    const next = applyMobileThreadEvent(initial, stopped)!;
    expect(next.messages[0]?.cancelledActions?.[0]?.state).toBe("unknown");
    const active = { ...next, cursor: 6 };
    const receipt = {
      type: "thread.meta",
      seq: 5,
      threadId: "thread-1",
      payload: { messageId: "source", cancelledActions: [{ effectId: "one", state: "succeeded" }] },
    };
    expect(applyMobileThreadEvent(active, { ...receipt, threadId: "other" })).toBe(active);
    const updated = applyMobileThreadEvent(active, receipt)!;
    expect(updated.cursor).toBe(6);
    expect(updated.messages[0]?.cancelledActions?.[0]?.state).toBe("succeeded");
    expect(
      applyMobileThreadEvent(updated, stopped)?.messages[0]?.cancelledActions?.[0]?.state,
    ).toBe("succeeded");
  });

  it("rejects in-flight receipts after a missed clear and a multi-page refresh", () => {
    const old = {
      ...snapshot([mobileMessage("before", [], 9)], 9),
      cursor: 15,
      clearGeneration: 1,
    };
    const fresh = {
      ...snapshot([mobileMessage("after", [], 29)], 29),
      cursor: 30,
      clearGeneration: 2,
    };
    const current = mergeMobileSnapshot(old, fresh, true);
    const page = {
      threadId: old.threadId,
      olderCursor: 5,
      messages: [
        {
          ...mobileMessage("old receipt", [], 5),
          cancelledActions: [{ effectId: "write", state: "succeeded" as const }],
        },
      ],
    };
    const late = prependMobileMessagePage(current, page, old.cursor);
    expect(late?.messages.map((m) => m.id)).toEqual(["after"]);
    expect(late?.olderCursor).toBe(29);
    const valid = { ...page, messages: [mobileMessage("earlier", [], 28)], olderCursor: 28 };
    expect(
      prependMobileMessagePage(current, valid, fresh.cursor)?.messages.map((m) => m.id),
    ).toEqual(["earlier", "after"]);
  });

  it("keeps its clear barrier across fresh pages without dropping post-clear history", () => {
    const cleared = applyMobileThreadEvent(snapshot(), { type: "thread.cleared", seq: 20 })!;
    const page = { ...snapshot([mobileMessage("recent", [], 9)], 9), cursor: 30 };
    const current = mergeMobileSnapshot(cleared, page);
    expect(applyMobileThreadEvent(current, oldCard())).toBe(current);
    const hydrated = applyMobileThreadEvent(current, {
      ...oldCard(),
      seq: 24,
      payload: { ...oldCard().payload, messageId: "new-card" },
    })!;
    expect(hydrated.cursor).toBe(30);
    expect(hydrated.messages.map((item) => item.id)).toEqual(["new-card", "recent"]);
  });
});

describe("mobile takeover message snapshot authority", () => {
  const card = (state: string) =>
    mobileMessage("card", [{ kind: "computer", state, text: "Continue" }], 1);
  const update = (seq: number, state: string) => ({
    type: "thread.message.updated",
    seq,
    payload: { messageId: "card", messageSeq: 1, role: "bot", blocks: card(state).blocks },
  });
  it("retains a message's original snapshot version across unrelated progress", () => {
    const base = { ...snapshot([card("Needs you")]), cursor: 10 };
    const progressed = applyMobileThreadEvent(base, {
      type: "thread.progress",
      seq: 20,
      runId: "run-1",
      payload: { text: "Working" },
    })!;
    const settled = applyMobileThreadEvent(progressed, update(11, "Done"))!;
    expect(settled.messages.find((item) => item.id === "card")?.blocks).toEqual(
      card("Done").blocks,
    );
    expect(settled.cursor).toBe(20);
  });
  it("distinguishes fresh snapshot messages from retained history", () => {
    const old = { ...snapshot([card("Needs you")], 1), cursor: 10 };
    const history = mergeMobileSnapshot(
      old,
      { ...snapshot([mobileMessage("recent", [], 9)], 9), cursor: 30 },
      true,
    );
    expect(
      applyMobileThreadEvent(history, update(11, "Done"))?.messages.find(
        (item) => item.id === "card",
      )?.blocks,
    ).toEqual(card("Done").blocks);
    const fresh = mergeMobileSnapshot(history, { ...snapshot([card("Done")]), cursor: 30 });
    expect(applyMobileThreadEvent(fresh, update(25, "Needs you"))).toBe(fresh);
  });
  it("rejects a late page payload without blocking a page requested after the observed update", () => {
    const base = { ...snapshot([card("Needs you")], 1), cursor: 10 };
    const current = applyMobileThreadEvent(base, update(11, "Done"))!;
    const page = {
      threadId: "thread-1",
      messages: [mobileMessage("older", [], 0), card("Skipped")],
      olderCursor: null,
    };
    const delayed = prependMobileMessagePage(current, page, 10)!;
    expect(delayed.messages.find((item) => item.id === "card")?.blocks).toEqual(
      card("Done").blocks,
    );
    expect(delayed.messages.map((item) => item.id)).toEqual(["older", "card"]);
    const newer = prependMobileMessagePage(current, page, 12)!;
    expect(newer.messages.find((item) => item.id === "card")?.blocks).toEqual(
      card("Skipped").blocks,
    );
  });
});

it("replays a covered mobile clear without replacing newer execution state", () => {
  const run = { id: "current-run", botId: "bot-2", status: "running", observedEventSeq: 30 };
  const base = {
    ...snapshot([mobileMessage("recent", [{ kind: "text", text: "After clear" }], 9)], 9),
    cursor: 30,
    run,
    activeRuns: [run],
  };
  const older = {
    type: "thread.message.created",
    seq: 7,
    payload: {
      messageId: "old-card",
      messageSeq: 0,
      role: "bot",
      blocks: [{ kind: "computer", state: "Needs you", text: "Before clear" }],
    },
  };
  const replayed = applyMobileThreadEvent(base, older)!;
  const cleared = applyMobileThreadEvent(replayed, { type: "thread.cleared", seq: 20 })!;
  expect(cleared.messages.map((item) => item.id)).toEqual(["recent"]);
  expect(cleared.run).toBe(run);
  expect(cleared.activeRuns).toBe(base.activeRuns);
  expect(cleared.cursor).toBe(30);
  expect(cleared.olderCursor).toBe(9);
  expect(applyMobileThreadEvent(cleared, older)).toBe(cleared);
});

it("keeps mobile card and clear observations when saving offline thread history", () => {
  const initial = { ...snapshot([mobileMessage("recent", [], 9)], 9), cursor: 20 };
  const created = {
    type: "thread.message.created",
    seq: 7,
    payload: {
      messageId: "old-card",
      messageSeq: 0,
      role: "bot",
      blocks: [{ kind: "computer", state: "Needs you", text: "Old" }],
    },
  };
  const pending = applyMobileThreadEvent(initial, created)!;
  const settled = applyMobileThreadEvent(pending, {
    ...created,
    type: "thread.message.updated",
    seq: 11,
    payload: { ...created.payload, blocks: [{ kind: "computer", state: "Done", text: "Old" }] },
  })!;
  const saved = JSON.parse(JSON.stringify(savedThreadSnapshot(settled))) as MobileSnapshot;
  expect(applyMobileThreadEvent(saved, created)).toBe(saved);
  const cleared = applyMobileThreadEvent(settled, { type: "thread.cleared", seq: 25 })!;
  const savedClear = JSON.parse(JSON.stringify(savedThreadSnapshot(cleared))) as MobileSnapshot;
  expect(applyMobileThreadEvent(savedClear, created)).toBe(savedClear);
});

it("accepts complete mobile history after clear without retaining an obsolete old card", () => {
  const previous = {
    ...snapshot(
      [
        mobileMessage(
          "old-card",
          [{ kind: "computer", state: "Needs you", text: "Before clear" }],
          0,
        ),
      ],
      1,
    ),
    cursor: 10,
  };
  const current = mergeMobileSnapshot(
    previous,
    { ...snapshot([mobileMessage("after-clear", [], 5)]), cursor: 30 },
    true,
  );
  expect(current.messages.map((item) => item.id)).toEqual(["after-clear"]);
  expect(
    applyMobileThreadEvent(current, {
      type: "thread.message.created",
      seq: 7,
      payload: {
        messageId: "old-card",
        messageSeq: 0,
        role: "bot",
        blocks: previous.messages[0]!.blocks,
      },
    }),
  ).toBe(current);
});

describe("access recovery ownership", () => {
  const store = new Map<string, string>();
  beforeEach(async () => {
    store.clear();
    store.set("rakazo.api_base", "https://access.example.test");
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => store.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      store.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      store.delete(key);
    });
    await loadApiBase();
    await saveSessionToken("synthetic-access-session");
    await selectSpace("space-a");
  });

  it("publishes HTTP denials only for the original current context", async () => {
    const denied = vi.fn();
    const stop = subscribeSubscriptionRequired(denied);
    try {
      const context = await captureApiRequestContext();
      const copied = { ...context, headers: { ...context.headers } };
      noteSubscriptionRequired(copied);
      expect(denied).toHaveBeenCalledOnce();
      await selectSpace("space-b");
      await selectSpace("space-a");
      noteSubscriptionRequired(context);
      expect(denied).toHaveBeenCalledOnce();
      const other = await captureApiRequestContext("space-b");
      noteSubscriptionRequired(other);
      expect(denied).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("revokes a captured billing action before its awaited dispatch", async () => {
    const requestContext = await captureApiRequestContext();
    let current = true;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const pending = rpc(
      "billing/checkout",
      {},
      { requestContext: { ...requestContext, isCurrent: () => current } },
    );
    current = false;
    await expect(pending).rejects.toThrow("Request canceled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a valid no-Space session on an authoritative403", async () => {
    const rejected = vi.fn();
    const stop = subscribeSessionRejected(rejected);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(403, "FORBIDDEN", "Space unavailable")),
    );
    try {
      await expect(rpc("me")).rejects.toMatchObject({ status: 403 });
      expect(rejected).not.toHaveBeenCalled();
      expect(store.get("rakazo.session_token")).toBe("synthetic-access-session");
    } finally {
      stop();
    }
  });

  it("publishes current subscription denial without masking the original error", async () => {
    const interrupted = subscribeSubscriptionRequired(() => {
      throw new Error("view failed");
    });
    const denied = vi.fn();
    const stop = subscribeSubscriptionRequired(denied);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(402, "PAYMENT_REQUIRED", "Subscription required")),
    );
    try {
      await expect(rpc("computer/boot", { botId: "synthetic" })).rejects.toMatchObject({
        status: 402,
      });
      expect(denied).toHaveBeenCalledOnce();
    } finally {
      interrupted();
      stop();
    }
  });

  it("does not publish another explicitly targeted Space's denial", async () => {
    const denied = vi.fn();
    const stop = subscribeSubscriptionRequired(denied);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => rpcErrorResponse(402, "PAYMENT_REQUIRED", "Subscription required")),
    );
    try {
      const requestContext = await captureApiRequestContext("space-b");
      await expect(rpc("computer/boot", {}, { requestContext })).rejects.toMatchObject({
        status: 402,
      });
      expect(denied).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("ignores a late denial after selecting A to B to A", async () => {
    let finish!: (value: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    const denied = vi.fn();
    const stop = subscribeSubscriptionRequired(denied);
    const pending = rpc("computer/boot", {}).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      await selectSpace("space-b");
      await selectSpace("space-a");
      finish(rpcErrorResponse(402, "PAYMENT_REQUIRED", "Subscription required"));
      await expect(pending).resolves.toMatchObject({ status: 402 });
      expect(denied).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(["new-session", "space-aba", "endpoint-aba"])(
    "does not clear replacement credentials after %s while logout waits",
    async (boundary) => {
      let finish!: (value: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url.endsWith("/rpc/notifications/unregisterPush")
            ? Promise.resolve(jsonResponse({ json: null }))
            : new Promise<Response>((resolve) => {
                finish = resolve;
              }),
        ),
      );
      const pending = signOut();
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      if (boundary === "new-session") await saveSessionToken("synthetic-replacement-session");
      else if (boundary === "space-aba") {
        await selectSpace("space-b");
        await selectSpace("space-a");
      } else {
        store.set("rakazo.api_base", "https://temporary.example.test");
        await loadApiBase();
        store.set("rakazo.api_base", "https://access.example.test");
        await loadApiBase();
      }
      finish(jsonResponse({ success: true }));
      await expect(pending).resolves.toBe(false);
      expect(store.get("rakazo.session_token")).toBe(
        boundary === "new-session" ? "synthetic-replacement-session" : "synthetic-access-session",
      );
    },
  );
});

it("announces the committed final message after the actual mobile reducer clears its Run", () => {
  const run = { id: "run-1", status: "running" };
  let current: MobileSnapshot | null = {
    threadId: "thread-1",
    cursor: 3,
    olderCursor: null,
    messages: [],
    run,
    activeRuns: [run],
  };
  const announcements = new ReplyAnnouncements();
  announcements.update("scope", true, current);
  for (const next of [
    {
      type: "thread.message.created",
      threadId: "thread-1",
      runId: "run-1",
      seq: 4,
      payload: {
        messageId: "final",
        messageSeq: 0,
        role: "bot",
        blocks: [{ kind: "text", text: "Committed native reply" }],
      },
    },
    {
      type: "run.completed",
      threadId: "thread-1",
      runId: "run-1",
      seq: 5,
      payload: { messageId: "final" },
    },
  ]) {
    announcements.observe("scope", true, next);
    current = applyMobileThreadEvent(current, next);
  }
  expect(current?.run).toBeNull();
  expect(current?.activeRuns).toEqual([]);
  expect(announcements.update("scope", true, current)).toEqual(["Committed native reply"]);
  expect(announcements.update("scope", true, current)).toEqual([]);
});

describe("mobile external memory cleanup uncertainty", () => {
  it("keeps current messages and work when late cleanup metadata arrives", () => {
    const initial = snapshot([
      mobileMessage("new-message", [{ kind: "text", text: "After clear" }], 3),
    ]);
    const event = {
      type: "thread.meta",
      threadId: initial.threadId,
      seq: 4,
      payload: { memoryCleanupUnconfirmed: true },
    };
    const next = applyMobileThreadEvent(initial, event)!;
    expect(next.memoryCleanupUnconfirmed).toBe(true);
    expect(next.observedClearSeq).toBe(initial.cursor);
    expect(next.messages).toMatchObject(initial.messages);
    expect(next.run).toEqual(initial.run);
    expect(applyMobileThreadEvent(next, event)).toBe(next);
    expect(applyMobileThreadEvent(next, { ...event, threadId: "another-thread", seq: 5 })).toBe(
      next,
    );
  });
  it("retains uncertainty on clear and refresh but isolates another thread", () => {
    const initial = { ...snapshot(), memoryCleanupUnconfirmed: true as const };
    const cleared = applyMobileThreadEvent(initial, {
      type: "thread.cleared",
      threadId: initial.threadId,
      seq: 4,
      payload: {},
    })!;
    expect(cleared.memoryCleanupUnconfirmed).toBe(true);
    expect(
      mergeMobileSnapshot(cleared, { ...snapshot(), cursor: 5 }).memoryCleanupUnconfirmed,
    ).toBe(true);
    expect(
      mergeMobileSnapshot(cleared, { ...snapshot(), threadId: "another-thread", cursor: 5 })
        .memoryCleanupUnconfirmed,
    ).toBeUndefined();
  });
});

it("orders native cleanup independently of transcript events and omitted clear flags", () => {
  const current = {
    ...snapshot(),
    cursor: 30,
    observedClearSeq: 1,
    memoryCleanupCursor: 5,
    memoryCleanupPending: true,
  };
  const cleared = applyMobileThreadEvent(current, {
    threadId: current.threadId,
    type: "thread.cleared",
    seq: 10,
    payload: { memoryCleanupUnconfirmed: true },
  })!;
  expect(cleared.cursor).toBe(30);
  expect(cleared.memoryCleanupPending).toBe(false);
  expect(cleared.memoryCleanupUnconfirmed).toBe(true);
  const settled = { ...current, memoryCleanupCursor: 20, memoryCleanupPending: false };
  expect(
    applyMobileThreadEvent(settled, {
      threadId: current.threadId,
      type: "thread.meta",
      seq: 15,
      payload: { memoryCleanupPending: true },
    })!.memoryCleanupPending,
  ).toBe(false);
});

it("settles pending cleanup without clearing a recorded failure or reapplying an older pending event", () => {
  const initial = { ...snapshot(), memoryCleanupUnconfirmed: true as const };
  const pendingEvent = {
    type: "thread.meta",
    threadId: initial.threadId,
    seq: 4,
    payload: { memoryCleanupPending: true },
  };
  const pending = applyMobileThreadEvent(initial, pendingEvent)!;
  const settled = applyMobileThreadEvent(pending, {
    ...pendingEvent,
    seq: 5,
    payload: { memoryCleanupPending: false },
  })!;
  expect(settled.memoryCleanupPending).toBe(false);
  expect(settled.memoryCleanupUnconfirmed).toBe(true);
  expect(settled.run).toBe(initial.run);
  expect(applyMobileThreadEvent(settled, pendingEvent)).toBe(settled);
});

it("retains pending cleanup when a same-thread refresh omits the metadata", () => {
  const previous = {
    botId: "bot",
    threadId: "thread",
    cursor: 10,
    messages: [],
    olderCursor: null,
    run: null,
    memoryCleanupPending: true,
    memoryCleanupCursor: 10,
  };
  const refreshed = mergeMobileSnapshot(previous, {
    ...previous,
    cursor: 25,
    memoryCleanupPending: undefined,
    memoryCleanupCursor: undefined,
  });
  expect(refreshed).toMatchObject({ memoryCleanupPending: true, memoryCleanupCursor: 10 });
  expect(
    mergeMobileSnapshot(refreshed, {
      ...previous,
      cursor: 25,
      memoryCleanupPending: false,
      memoryCleanupCursor: 12,
    }),
  ).toMatchObject({ memoryCleanupPending: false, memoryCleanupCursor: 12 });
});

describe("canonical clear cancellation metadata", () => {
  it.each(["queued", "running"])("removes cached %s state absent from a later clear", (status) => {
    const run = { id: "stale-run", botId: "bot-1", status };
    const next = applyMobileThreadEvent(
      { ...snapshot([], 1), cursor: 15, run, activeRuns: [run] },
      { type: "thread.cleared", seq: 22, payload: { cancelledRunIds: [] } },
    );
    expect(next?.run).toBeNull();
    expect(next?.activeRuns).toEqual([]);
  });
  it("preserves an uncancelled queued Run at the preceding event cursor", () => {
    const run = { id: "post-clear-run", botId: "bot-1", status: "queued", observedEventSeq: 21 };
    const before = {
      ...snapshot([mobileMessage("old", [])], 1),
      cursor: 15,
      run,
      activeRuns: [run],
      runActivities: [
        { runId: run.id, attempt: 1, steps: [{ stepId: 1, kind: "shell" as const, seq: 29 }] },
        { runId: "old-run", attempt: 1, steps: [] },
      ],
    };
    const next = applyMobileThreadEvent(before, {
      type: "thread.cleared",
      threadId: "thread-1",
      seq: 20,
      payload: { cancelledRunIds: ["old-run"] },
    });
    expect(next?.messages).toEqual([]);
    expect(next?.run).toBe(run);
    expect(next?.activeRuns).toEqual([run]);
    expect(next?.runActivities).toEqual([before.runActivities[0]]);
  });
  it("applies IDs at an already observed boundary without dropping its admitted page", () => {
    const cancelled = { id: "cancelled", botId: "bot-1", status: "queued" };
    const fresh = { id: "fresh", botId: "bot-1", status: "queued", observedEventSeq: 20 };
    const before = {
      ...snapshot([{ ...mobileMessage("anchor", []), observedEventSeq: 20 }], 1),
      cursor: 20,
      observedClearSeq: 20,
      run: cancelled,
      activeRuns: [cancelled, fresh],
    };
    const next = applyMobileThreadEvent(before, {
      type: "thread.cleared",
      threadId: "thread-1",
      seq: 20,
      payload: { cancelledRunIds: [cancelled.id] },
    });
    expect(next?.run).toBeNull();
    expect(next?.activeRuns).toEqual([fresh]);
    expect(next?.messages).toBe(before.messages);
    expect(next?.olderCursor).toBe(1);
  });
  it("clears an old completed Run even when the canonical list is empty", () => {
    const run = { id: "completed", botId: "bot-1", status: "completed" };
    const next = applyMobileThreadEvent(
      { ...snapshot([], 1), cursor: 15, run, activeRuns: [] },
      { type: "thread.cleared", seq: 20, payload: { cancelledRunIds: [] } },
    );
    expect(next?.run).toBeNull();
  });
  it("retains the prior clearing behavior when a legacy frame has no run evidence", () => {
    const run = { id: "unknown", botId: "bot-1", status: "queued" };
    const next = applyMobileThreadEvent(
      { ...snapshot([], 1), cursor: 15, run, activeRuns: [run] },
      { type: "thread.cleared", seq: 20, payload: {} },
    );
    expect(next?.run).toBeNull();
    expect(next?.activeRuns).toEqual([]);
  });
});
