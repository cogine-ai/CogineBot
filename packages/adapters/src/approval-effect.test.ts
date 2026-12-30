import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { describe, expect, it, vi } from "vitest";
import {
  approvalPausedToolResult,
  approvalReplayPathError,
  approvalReplayResourceError,
  approvedActionReceipt,
  approvedCatalogReplay,
  approvedReplayArgs,
  boundDirectApprovalRequest,
  CATALOG_APPROVAL_TOOL,
  catalogApprovalConnectorId,
  catalogApprovalDetails,
  catalogApprovalMatchesLiveRoute,
  catalogApprovalRequest,
  catalogExecuteToolName,
  catalogToolPrefix,
  claimApprovedEffect,
  claimIntendedEffect,
  completeExternalEffect,
  connectorBatchApprovalFromEffect,
  createApprovedEffectReplayQueue,
  isApprovalPausedResult,
  isToolPauseResult,
  replaceCompletedExternalEffectResult,
  resolveDuplicateEffectGate,
  settleUncertainEffect,
} from "./approval-effect.js";

describe("approval execution receipts", () => {
  const url = "https://example.com/posts/123";

  it("keeps the permalink from an actual connector result and omits internal content", () => {
    expect(
      approvedActionReceipt({ data: { data: { id: "123", url } }, logId: "fixture" }, "result"),
    ).toEqual({ state: "succeeded", url });
    expect(
      approvedActionReceipt({ structuredContent: { permalink: url }, isError: false }, "result"),
    ).toEqual({ state: "succeeded", url });
  });

  it("separates failure, uncertainty and signed URLs from a usable success receipt", () => {
    expect(
      approvedActionReceipt({ data: { errors: [{ message: "rejected" }], url } }, "result"),
    ).toEqual({ state: "failed" });
    expect(approvedActionReceipt({ error: "timed out", uncertain: true }, "error")).toEqual({
      state: "unknown",
    });
    expect(approvedActionReceipt({ data: { url: `${url}?token=fixture` } }, "result")).toEqual({
      state: "succeeded",
    });
    expect(approvedActionReceipt({ url })).toEqual({ state: "unknown" });
  });

  it("keeps asynchronous acknowledgments unconfirmed and detects a failed inner action", () => {
    expect(approvedActionReceipt({ outcome: "partial", complete: false, url }, "result")).toEqual({
      state: "unknown",
    });
    expect(approvedActionReceipt({ file: { permalink: url } }, "result")).toEqual({
      state: "succeeded",
      url,
    });
    expect(
      approvedActionReceipt(
        {
          write_outcome: "partial",
          all_edits_applied: false,
          url,
        },
        "result",
      ),
    ).toEqual({ state: "unknown" });
    expect(
      approvedActionReceipt(
        {
          status: 202,
          data: { url },
          deliveryVerified: false,
          terminalStateVerified: false,
        },
        "result",
      ),
    ).toEqual({ state: "unknown" });
    expect(
      approvedActionReceipt(
        {
          data: {
            results: [{ response: { successful: true } }, { response: { successful: false } }],
          },
          logId: "fixture",
        },
        "result",
      ),
    ).toEqual({ state: "failed" });
    expect(
      approvedActionReceipt(
        {
          data: [{ written: true }, { successful: false }],
        },
        "result",
      ),
    ).toEqual({ state: "failed" });
    expect(approvedActionReceipt({ issue: { html_url: url } }, "result")).toEqual({
      state: "succeeded",
      url,
    });
    expect(approvedActionReceipt({ link: { webUrl: url } }, "result")).toEqual({
      state: "succeeded",
      url,
    });
  });

  it("keeps a truncated successful response unconfirmed and preserves a known failure", () => {
    expect(
      approvedActionReceipt({ status: 200, data: { url }, truncated: true }, "result"),
    ).toEqual({ state: "unknown" });
    expect(
      approvedActionReceipt(
        { status: 429, error: true, data: "partial", truncated: true },
        "result",
      ),
    ).toEqual({ state: "failed" });
    expect(approvedActionReceipt({ truncated: true }, "error")).toEqual({ state: "failed" });
  });
});

describe("connectorBatchApprovalFromEffect", () => {
  const wrapper = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const args = {
    tools: [{ tool_slug: "GMAIL_ARCHIVE_THREAD" }, { tool_slug: "gmail_send_email" }],
  };
  const route = { connectorId: "installed", resourceId: "fixture", toolName: wrapper };
  const context = (batchCard: boolean, kind?: string) => ({
    batchCard,
    loadInstalledKind: vi.fn(async () => kind),
  });

  it("distinguishes a declared batch card from a same-named installed operation", async () => {
    const effect = {
      kind: wrapper,
      request: boundDirectApprovalRequest(route, args, CATALOG_APPROVAL_TOOL),
    };
    const installedHttp = context(false, "api");
    await expect(connectorBatchApprovalFromEffect(effect, installedHttp)).resolves.toBeUndefined();
    expect(installedHttp.loadInstalledKind).toHaveBeenCalledExactlyOnceWith(route.resourceId);
    const installedMcp = context(false, "mcp");
    await expect(connectorBatchApprovalFromEffect(effect, installedMcp)).resolves.toMatchObject({
      complete: true,
    });
    await expect(connectorBatchApprovalFromEffect(effect, context(true))).resolves.toEqual({
      actions: ["GMAIL_ARCHIVE_THREAD", "gmail_send_email"],
      complete: true,
    });
  });

  it("keeps legacy MCP aliases from saving a wrapper-level allow", async () => {
    await expect(
      connectorBatchApprovalFromEffect(
        { kind: `mcp__fixture__${wrapper}`, request: args },
        context(false),
      ),
    ).resolves.toEqual({ actions: [], complete: false });
  });

  it("uses the canonical route and persisted inner catalog arguments", async () => {
    const effect = {
      kind: "mail__batch",
      request: catalogApprovalRequest(
        "connectors_execute_tool",
        { id: "different:ordinary", arguments: args },
        CATALOG_APPROVAL_TOOL,
        { ...route, connectorId: "mcp" },
      ),
    };
    await expect(connectorBatchApprovalFromEffect(effect, context(true))).resolves.toEqual({
      actions: ["GMAIL_ARCHIVE_THREAD", "gmail_send_email"],
      complete: true,
    });
  });
});

describe("approved effect replay", () => {
  it("rebuilds an old bound native wrapper ID without mutating approved arguments", () => {
    const marker = "__rakazoCatalogTool";
    const route = {
      connectorId: "native",
      resourceId: "google-calendar",
      connectionId: "account:a",
      resourceRevision: "auth-1",
      toolName: "calendar.events.create",
    };
    const request = catalogApprovalRequest(
      "native_execute_tool",
      { id: "google-calendar:calendar.events.create", arguments: { title: "approved" } },
      marker,
      route,
    );
    const original = JSON.stringify(request);
    const queue = createApprovedEffectReplayQueue([{ kind: "native_account_a_write", request }]);
    const replay = approvedCatalogReplay(queue, "native_execute_tool", marker, true);
    expect(replay.args).toEqual({
      id: "google-calendar:account%3Aa:calendar.events.create",
      arguments: { title: "approved" },
    });
    expect(JSON.stringify(request)).toBe(original);
    const catalog = catalogApprovalDetails(request, marker)!;
    expect(catalogApprovalMatchesLiveRoute(catalog, route)).toBe(true);
    expect(catalogApprovalMatchesLiveRoute(catalog, { ...route, connectionId: "account:b" })).toBe(
      false,
    );
    expect(catalogApprovalMatchesLiveRoute(catalog, { ...route, resourceRevision: "auth-2" })).toBe(
      false,
    );
    const unbound = catalogApprovalRequest(
      "native_execute_tool",
      { id: "google-calendar:calendar.events.create", arguments: { title: "approved" } },
      marker,
    );
    const legacy = catalogApprovalDetails(unbound, marker)!;
    expect(catalogApprovalMatchesLiveRoute(legacy, route)).toBe(false);
    const legacyQueue = createApprovedEffectReplayQueue([{ kind: "native_old", request: unbound }]);
    expect(approvedCatalogReplay(legacyQueue, "native_execute_tool", marker, true).args).toBe(
      legacy.args,
    );
  });
  it("replays persisted arguments instead of a changed model reconstruction", () => {
    const approved = { title: "Approved title", body: "Approved body" };
    const queue = createApprovedEffectReplayQueue([
      { kind: "destination.write", request: approved },
    ]);

    expect(queue.take("destination.write")).toEqual(approved);
    expect(queue.take("destination.write")).toBeUndefined();
  });

  it("keeps independently approved calls in creation order", () => {
    const queue = createApprovedEffectReplayQueue([
      { kind: "destination.write", request: { sequence: 1 } },
      { kind: "destination.write", request: { sequence: 2 } },
    ]);

    expect(queue.assertDrained).toThrow();
    expect(queue.take("destination.write")).toEqual({ sequence: 1 });
    expect(queue.assertDrained).toThrow();
    expect(queue.take("destination.write")).toEqual({ sequence: 2 });
    expect(queue.assertDrained).not.toThrow();
  });

  it("does not consume a later tool before the next approved request", () => {
    const queue = createApprovedEffectReplayQueue([
      { kind: "first.write", request: { sequence: 1 } },
      { kind: "second.write", request: { sequence: 2 } },
    ]);

    expect(queue.nextToolName()).toBe("first.write");
    expect(queue.take("second.write")).toBeUndefined();
    expect(queue.nextToolName()).toBe("first.write");
    expect(queue.take("first.write")).toEqual({ sequence: 1 });
    expect(queue.nextToolName()).toBe("second.write");
  });

  it("does not treat a direct-tool arg named like the catalog marker as a catalog replay", () => {
    const marker = "__rakazoCatalogTool";
    const approved = {
      id: "row-1",
      arguments: { mode: "strict" },
      text: "approved exactly",
      [marker]: "looks-like-a-wrapper-but-is-an-arg",
    };
    const reconstructed = {
      id: "row-1",
      arguments: { mode: "model-changed" },
      text: "model reconstructed",
      [marker]: "looks-like-a-wrapper-but-is-an-arg",
    };
    expect(catalogApprovalDetails(approved, marker)).toBeUndefined();

    const queue = createApprovedEffectReplayQueue([{ kind: "notes.write", request: approved }]);
    expect(approvedCatalogReplay(queue, "notes.write", marker)).toEqual({});
    expect(approvedReplayArgs(queue.take("notes.write")!, reconstructed, marker)).toEqual(approved);
    expect(queue.assertDrained).not.toThrow();
  });

  it("still recognizes the full catalog envelope as a catalog replay", () => {
    const marker = "__rakazoCatalogTool";
    const approved = catalogApprovalRequest(
      "installed_execute_tool",
      { id: "install-A:notes.write", arguments: { text: "approved" } },
      marker,
    );
    expect(catalogApprovalDetails(approved, marker)).toEqual({
      toolName: "installed_execute_tool",
      args: { id: "install-A:notes.write", arguments: { text: "approved" } },
    });
    expect(approvedReplayArgs(approved, { text: "approved", mode: "fast" }, marker)).toEqual({
      text: "approved",
      mode: "fast",
    });
  });

  it("does not inject catalog envelope args onto a non-wrapper tool call", () => {
    const marker = "__rakazoCatalogTool";
    const catalog = catalogApprovalRequest(
      "installed_execute_tool",
      { id: "install-A:installed_execute_tool", arguments: { text: "approved" } },
      marker,
    );
    const queue = createApprovedEffectReplayQueue([
      { kind: "installed_execute_tool", request: catalog },
    ]);

    // Direct invocation must not receive the wrapper {id,arguments} envelope.
    expect(approvedCatalogReplay(queue, "installed_execute_tool", marker, false)).toEqual({});
    expect(approvedCatalogReplay(queue, "installed_execute_tool", marker, true)).toEqual({
      args: { id: "install-A:installed_execute_tool", arguments: { text: "approved" } },
    });
  });

  it("rejects cross-path replay when a catalog approval is invoked as a direct tool", () => {
    const marker = "__rakazoCatalogTool";
    const direct = boundDirectApprovalRequest(
      { connectorId: "installed", resourceId: "install-A", toolName: "notes.write" },
      { text: "approved exactly" },
      marker,
    );
    const catalog = catalogApprovalRequest(
      "installed_execute_tool",
      { id: "install-A:notes.write", arguments: { text: "catalog" } },
      marker,
    );
    const matching = {
      connectorId: "installed",
      resourceId: "install-A",
      toolName: "notes.write",
    };
    const other = {
      connectorId: "installed",
      resourceId: "install-B",
      toolName: "notes.write",
    };

    expect(approvalReplayPathError("notes.write", false, catalog, marker)).toMatch(
      /must be replayed via its catalog execute tool/,
    );
    expect(approvalReplayPathError("notes.write", false, catalog, marker, other)).toMatch(
      /must be replayed via its catalog execute tool/,
    );
    expect(
      approvalReplayPathError("notes.write", false, catalog, marker, matching),
    ).toBeUndefined();
    expect(
      approvalReplayPathError("notes.write", false, catalog, marker, {
        ...matching,
        resourceRevision: 2,
      }),
    ).toMatch(/must be replayed via its catalog execute tool/);
    const boundCatalog = catalogApprovalRequest(
      "installed_execute_tool",
      { id: "install-A:notes.write", arguments: { text: "catalog" } },
      marker,
      {
        connectorId: "installed",
        resourceId: "install-A",
        resourceRevision: 1,
        toolName: "notes.write",
      },
    );
    expect(
      approvalReplayPathError("notes.write", false, boundCatalog, marker, {
        ...matching,
        resourceRevision: 1,
      }),
    ).toBeUndefined();
    expect(
      approvalReplayPathError("notes.write", false, boundCatalog, marker, {
        ...matching,
        resourceRevision: 2,
      }),
    ).toMatch(/must be replayed via its catalog execute tool/);
    expect(approvalReplayPathError("notes.write", true, direct, marker)).toBeUndefined();
    expect(approvalReplayPathError("notes.write", false, direct, marker)).toBeUndefined();
    expect(approvalReplayPathError("notes.write", true, catalog, marker)).toBeUndefined();
  });

  it("replays a bound direct approval through catalog only on the same resource", () => {
    const marker = "__rakazoCatalogTool";
    const approved = boundDirectApprovalRequest(
      {
        connectorId: "installed",
        resourceId: "install-A",
        resourceRevision: 1,
        toolName: "notes.write",
      },
      { text: "approved exactly", mode: "fast" },
      marker,
    );
    const same = {
      connectorId: "installed",
      resourceId: "install-A",
      resourceRevision: 1,
      toolName: "notes.write",
    };
    const other = {
      connectorId: "installed",
      resourceId: "install-B",
      resourceRevision: 1,
      toolName: "notes.write",
    };
    // Quiet token refresh keeps revision; OAuth reauth increments it.
    const quietRefresh = {
      connectorId: "installed",
      resourceId: "install-A",
      resourceRevision: 1,
      toolName: "notes.write",
    };
    const reauthorized = {
      connectorId: "installed",
      resourceId: "install-A",
      resourceRevision: 2,
      toolName: "notes.write",
    };

    expect(
      approvalReplayResourceError("notes.write", true, approved, same, marker),
    ).toBeUndefined();
    expect(
      approvalReplayResourceError("notes.write", false, approved, same, marker),
    ).toBeUndefined();
    expect(approvalReplayResourceError("notes.write", true, approved, other, marker)).toMatch(
      /different connector resource/,
    );
    expect(approvalReplayResourceError("notes.write", false, approved, other, marker)).toMatch(
      /different connector resource/,
    );
    expect(
      approvalReplayResourceError("notes.write", false, approved, quietRefresh, marker),
    ).toBeUndefined();
    expect(
      approvalReplayResourceError("notes.write", false, approved, reauthorized, marker),
    ).toMatch(/different connector resource/);
    expect(
      approvalReplayResourceError("notes.write", true, { text: "legacy" }, same, marker),
    ).toMatch(/must be replayed as a direct tool call/);
    expect(
      approvalReplayResourceError("notes.write", false, { text: "legacy" }, same, marker),
    ).toBeUndefined();
    expect(approvedReplayArgs(approved, { text: "model" }, marker)).toEqual({
      text: "approved exactly",
      mode: "fast",
    });
  });
});

describe("approvalEffectKey", () => {
  it("is stable across arg key order", () => {
    const left = approvalEffectKey("run-1", "destination.write", {
      collection: "notes",
      title: "Result",
      body: "hello",
    });
    const right = approvalEffectKey("run-1", "destination.write", {
      body: "hello",
      collection: "notes",
      title: "Result",
    });
    expect(left).toBe(right);
  });

  it("differs when args change", () => {
    const first = approvalEffectKey("run-1", "destination.write", { body: "one" });
    const second = approvalEffectKey("run-1", "destination.write", { body: "two" });
    expect(first).not.toBe(second);
  });
});

describe("resolveDuplicateEffectGate", () => {
  it("executes only after approval", () => {
    expect(resolveDuplicateEffectGate({ status: "approved" }, "archive_bot")).toEqual({
      action: "execute",
    });
  });

  it("returns denial without executing", () => {
    expect(resolveDuplicateEffectGate({ status: "denied" }, "destination.write")).toEqual({
      action: "return",
      result: {
        error:
          "The user denied this action. Do not retry or rephrase it; tell the user and ask what they want instead.",
      },
    });
  });

  it("returns paused for intended effects instead of executing", () => {
    expect(resolveDuplicateEffectGate({ status: "intended" }, "archive_bot")).toEqual({
      action: "paused",
    });
    expect(resolveDuplicateEffectGate({ status: "intended" }, "delete_bot")).toEqual({
      action: "paused",
    });
  });

  it("fails closed for executing effects", () => {
    expect(resolveDuplicateEffectGate({ status: "executing" }, "destination.write")).toEqual({
      action: "uncertain",
      toolName: "destination.write",
    });
  });

  it("returns a previously reconciled uncertain result", () => {
    const result = { error: "outcome unknown", uncertain: true };
    expect(
      resolveDuplicateEffectGate({ status: "uncertain", result }, "destination.write"),
    ).toEqual({ action: "return", result });
  });
});

describe("claimApprovedEffect", () => {
  it("claims approved effects exactly once", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
      },
    };

    await expect(claimApprovedEffect(store, "effect-1")).resolves.toBe(true);
    await expect(claimApprovedEffect(store, "effect-1")).resolves.toBe(false);
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "approved" },
      data: { status: "executing" },
    });
  });
});

describe("claimIntendedEffect", () => {
  it("claims intended effects exactly once", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
      },
    };

    await expect(claimIntendedEffect(store, "effect-1")).resolves.toBe(true);
    await expect(claimIntendedEffect(store, "effect-1")).resolves.toBe(false);
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "intended" },
      data: { status: "executing" },
    });
  });
});

describe("replaceCompletedExternalEffectResult", () => {
  it("updates the stored result for a completed effect", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const result = { ok: true, submitted: true, connected: true };

    await expect(replaceCompletedExternalEffectResult(store, "effect-1", result)).resolves.toBe(
      true,
    );
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "completed" },
      data: { result },
    });
  });
});

describe("completeExternalEffect", () => {
  it("does not let a stale worker overwrite a reconciled effect", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const result = { written: true };

    await expect(completeExternalEffect(store, "effect-1", "executing", result)).resolves.toBe(
      false,
    );
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "executing" },
      data: { status: "completed", result },
    });
  });

  it("sanitizes NUL bytes and unpaired surrogates before persisting JSONB tool results", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const binaryShellResult = {
      exitCode: 0,
      stdout: "\x7fELF\0\uD83Dbinary",
      stderr: "warn\0end",
    };

    await expect(
      completeExternalEffect(store, "effect-bin", "intended", binaryShellResult),
    ).resolves.toBe(true);
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-bin", status: "intended" },
      data: {
        status: "completed",
        result: {
          exitCode: 0,
          stdout: "\x7fELF\uFFFD\uFFFDbinary",
          stderr: "warn\uFFFDend",
        },
      },
    });
  });

  it("sanitizes NUL bytes when replacing a completed effect result or settling an uncertain effect", async () => {
    const store = {
      externalEffect: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn(),
      },
    };

    await expect(
      replaceCompletedExternalEffectResult(store, "effect-2", { output: "a\0b" }),
    ).resolves.toBe(true);
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-2", status: "completed" },
      data: { result: { output: "a\uFFFDb" } },
    });

    await settleUncertainEffect(store, "effect-3", "shell", { note: "bad\0chunk" });
    expect(store.externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-3", status: "executing" },
      data: {
        status: "uncertain",
        result: expect.objectContaining({
          uncertain: true,
          recovery: { note: "bad\uFFFDchunk" },
        }),
      },
    });
  });
});

describe("approved effect resume", () => {
  function createApprovedEffectStore(
    initialStatus: "approved" | "executing" | "completed" = "approved",
  ) {
    const effectId = "effect-1";
    let status: "approved" | "executing" | "completed" | "uncertain" = initialStatus;
    let destinationWrites = 0;
    const storedResult = { ok: true, written: true };
    let effectResult: unknown;
    const store = {
      externalEffect: {
        updateMany: vi.fn(async ({ where, data }) => {
          if (where.id === effectId && where.status === "approved" && status === "approved") {
            status = data.status as typeof status;
            return { count: 1 };
          }
          if (where.id === effectId && where.status === "executing" && status === "executing") {
            status = data.status as typeof status;
            effectResult = data.result;
            return { count: 1 };
          }
          return { count: 0 };
        }),
        findUnique: vi.fn(async (_args: { where: { id: string } }) => ({
          id: effectId,
          status,
          result: status === "completed" ? storedResult : effectResult,
        })),
      },
    };

    const resumeApprovedTool = async (toolName: string, options?: { complete?: boolean }) => {
      const current = await store.externalEffect.findUnique({ where: { id: effectId } });
      const effect = current ?? { id: effectId, status, result: undefined as unknown };
      const gate = resolveDuplicateEffectGate(effect, toolName);
      if (gate.action === "return") return { executed: false, result: gate.result };
      if (gate.action === "uncertain") {
        return {
          executed: false,
          result: await settleUncertainEffect(store, effectId, toolName),
        };
      }
      if (!(await claimApprovedEffect(store, effectId))) {
        const current = await store.externalEffect.findUnique({ where: { id: effectId } });
        if (!current) {
          throw new Error(`tool ${toolName} has an earlier execution with an uncertain outcome`);
        }
        const retryGate = resolveDuplicateEffectGate(current, toolName);
        if (retryGate.action === "return") return { executed: false, result: retryGate.result };
        if (retryGate.action === "uncertain") {
          return {
            executed: false,
            result: await settleUncertainEffect(store, effectId, toolName),
          };
        }
        throw new Error(`tool ${toolName} has an earlier execution with an uncertain outcome`);
      }
      destinationWrites += 1;
      if (options?.complete !== false) {
        status = "completed";
      }
      return { executed: true, result: storedResult };
    };

    return {
      store,
      resumeApprovedTool,
      getDestinationWrites: () => destinationWrites,
      getStatus: () => status,
    };
  }

  it("records an unknown outcome without replaying after interruption", async () => {
    const harness = createApprovedEffectStore();

    const first = await harness.resumeApprovedTool("destination.write", { complete: false });
    const second = await harness.resumeApprovedTool("destination.write");

    expect(first).toEqual({ executed: true, result: { ok: true, written: true } });
    expect(second).toEqual({
      executed: false,
      result: expect.objectContaining({ uncertain: true }),
    });
    expect(harness.getStatus()).toBe("uncertain");
    expect(harness.getDestinationWrites()).toBe(1);
  });

  it("returns the stored result after the approved effect completed", async () => {
    const harness = createApprovedEffectStore();

    await harness.resumeApprovedTool("destination.write");
    const second = await harness.resumeApprovedTool("destination.write");

    expect(second).toEqual({ executed: false, result: { ok: true, written: true } });
    expect(harness.getDestinationWrites()).toBe(1);
  });
});

describe("isToolPauseResult", () => {
  it("detects approval and secret pauses", () => {
    expect(isToolPauseResult(approvalPausedToolResult())).toBe(true);
    expect(
      isToolPauseResult({
        kind: "agent_tool_result",
        terminate: true,
        details: { secret: "paused" },
      }),
    ).toBe(true);
    expect(isToolPauseResult({ ok: true })).toBe(false);
  });
});

describe("approvalPausedToolResult", () => {
  it("returns a terminating agent tool result", () => {
    const paused = approvalPausedToolResult();
    expect(isApprovalPausedResult(paused)).toBe(true);
    expect(paused).toMatchObject({
      kind: "agent_tool_result",
      terminate: true,
      details: { approval: "paused" },
    });
    expect(isApprovalPausedResult({ ok: true })).toBe(false);
  });
});

describe("catalog wrapper names", () => {
  it("maps MCP to connectors and leaves other connector ids unchanged", () => {
    expect(catalogToolPrefix("mcp")).toBe("connectors");
    expect(catalogToolPrefix("installed")).toBe("installed");
    expect(catalogExecuteToolName("mcp")).toBe("connectors_execute_tool");
    expect(catalogExecuteToolName("installed")).toBe("installed_execute_tool");
    expect(catalogApprovalConnectorId("connectors_execute_tool")).toBe("mcp");
    expect(catalogApprovalConnectorId("mcp_execute_tool")).toBe("mcp");
    expect(catalogApprovalConnectorId("installed_execute_tool")).toBe("installed");
  });

  it("matches a connectors_execute_tool approval to a live MCP route", () => {
    expect(
      catalogApprovalMatchesLiveRoute(
        {
          toolName: "connectors_execute_tool",
          args: { id: "server-1:send_message", arguments: { text: "approved" } },
        },
        { connectorId: "mcp", resourceId: "server-1", toolName: "send_message" },
      ),
    ).toBe(true);
  });
});
