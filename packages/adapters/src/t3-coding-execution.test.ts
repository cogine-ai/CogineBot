import { CloudAgentRequestRejected } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { createT3CodingExecution, T3ExecutionSelectionMismatch } from "./t3-coding-execution.js";

const signal = new AbortController().signal;
const request = {
  requestId: "request",
  machineId: "machine",
  projectId: "project",
  selection: { providerId: "instance", modelId: "model", effort: "medium" },
  title: "Fix the guide",
  task: "Rename an outdated option.",
  criteria: ["The docs check passes"],
  baseRef: "main",
  openPr: true,
};
const handle = {
  machineId: request.machineId,
  sessionId: "thread",
  runId: "run",
  detailUrl: "https://execution.example.test/threads/thread",
};
const capabilities = {
  providers: [
    {
      driverKind: "codex",
      providerInstanceId: "instance",
      models: [{ id: "model", options: [{ id: "reasoningEffort", values: ["medium", "high"] }] }],
    },
  ],
};
const receipt = {
  threadId: "thread",
  runId: "run",
  link: handle.detailUrl,
  modelSelection: {
    model: "model",
    instanceId: "instance",
    options: [{ id: "reasoningEffort", value: "medium" }],
  },
};

describe("T3 coding execution", () => {
  it("launches the exact selection in a separate worktree and requests structured evidence", async () => {
    const call = vi.fn(async (name: string) =>
      name === "orchestrator_capabilities" ? capabilities : receipt,
    );
    const provider = createT3CodingExecution({ call });
    expect(await provider.launch(request, signal)).toEqual(handle);
    expect(call).toHaveBeenNthCalledWith(
      2,
      "t3_thread_launch",
      expect.objectContaining({
        projectId: "project",
        clientRequestId: "request",
        workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
        modelSelection: { provider: "codex", ...receipt.modelSelection },
        message: expect.stringContaining("pull_request_create"),
        outputSchema: expect.objectContaining({ properties: expect.any(Object) }),
      }),
      signal,
    );
  });

  it("rejects an unavailable selection and verifies the provider readback", async () => {
    const call = vi.fn(async (name: string) =>
      name === "orchestrator_capabilities"
        ? capabilities
        : { ...receipt, modelSelection: { ...receipt.modelSelection, model: "different" } },
    );
    const provider = createT3CodingExecution({ call });
    await expect(
      provider.launch(
        {
          ...request,
          selection: { ...request.selection, effort: "low" },
        },
        signal,
      ),
    ).rejects.toBeInstanceOf(CloudAgentRequestRejected);
    expect(call).toHaveBeenCalledOnce();
    await expect(provider.launch(request, signal)).rejects.toBeInstanceOf(
      T3ExecutionSelectionMismatch,
    );
  });

  it("collects the structured result after the provider pushes completion", async () => {
    const observeTerminalRun = vi
      .fn(async () => false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const output = { acceptance: [], unresolved: [], evidence: "build logs" };
    const call = vi.fn(async () => ({
      threadId: "thread",
      runId: "run",
      status: "completed",
      timedOut: false,
      output,
    }));
    const provider = createT3CodingExecution({ call, observeTerminalRun });
    expect(await provider.wait(handle, signal)).toEqual({ state: "pending" });
    expect(call).not.toHaveBeenCalled();
    expect(await provider.wait(handle, signal)).toEqual({ state: "completed", output });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "t3_thread_wait",
      {
        environmentId: "machine",
        threadId: "thread",
        runId: "run",
        timeoutMs: 1,
        untilOutput: false,
      },
      signal,
    );
  });

  it("does not accept a different run's output under the wait fallback", async () => {
    const call = vi.fn(async () => ({
      threadId: "thread",
      runId: "other",
      status: "completed",
      timedOut: false,
    }));
    const provider = createT3CodingExecution({ call });
    await expect(provider.wait(handle, signal)).rejects.toThrow("unrelated run");
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "t3_thread_wait",
      expect.objectContaining({ runId: "run", untilOutput: true }),
      signal,
    );
  });
});
