import { CloudAgentRequestRejected } from "@rakazo/adapter-kit";
import { z } from "zod";
import type {
  CodingExecutionHandle,
  CodingExecutionProvider,
  CodingExecutionSelection,
} from "./coding-execution-provider.js";
import { codingExecutionOutputSchema } from "./coding-execution-result.js";

type T3Call = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

const modelOption = z.object({
  id: z.string(),
  values: z.array(z.unknown()),
  default: z.unknown().optional(),
});
const modelSelection = z.object({
  instanceId: z.string(),
  model: z.string(),
  options: z.array(z.object({ id: z.string(), value: z.unknown() })).optional(),
});
const launchReceipt = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  link: z.string().optional(),
  modelSelection,
});
const waitReceipt = z.object({
  threadId: z.string(),
  runId: z.string().nullable(),
  status: z.enum([
    "idle",
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ]),
  output: z.unknown().optional(),
});
const machineStatus = z.strictObject({
  diskFreeMiB: z.number().int().nonnegative(),
  oneMinuteLoad: z.number().nonnegative(),
  memoryFreeMiB: z.number().int().nonnegative(),
});
const capabilities = z.object({
  providers: z.array(
    z.object({
      driverKind: z.string(),
      providerInstanceId: z.string(),
      models: z.array(
        z.object({
          id: z.string(),
          label: z.string().optional(),
          options: z.array(modelOption).optional(),
        }),
      ),
    }),
  ),
});

function safeDetailUrl(link: string | undefined): string | undefined {
  if (!link) return undefined;
  const url = URL.parse(link);
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
    return url.href;
  }
  return undefined;
}

export class T3ExecutionSelectionMismatch extends Error {
  constructor(readonly handle: CodingExecutionHandle) {
    super("The execution provider reported a different model or reasoning effort.");
    this.name = "T3ExecutionSelectionMismatch";
  }
}

export function createT3CodingExecution({
  call,
  observeTerminalRun,
}: {
  call: T3Call;
  /** A native push subscription waits for this exact run before collecting its result. */
  observeTerminalRun?: (handle: CodingExecutionHandle, signal: AbortSignal) => Promise<boolean>;
}): CodingExecutionProvider {
  async function capabilitiesFor(
    machineId: string,
    search: string | undefined,
    signal: AbortSignal,
  ) {
    return capabilities.parse(
      await call("orchestrator_capabilities", { environmentId: machineId, search }, signal),
    );
  }
  async function submit(
    machineId: string,
    selected: CodingExecutionSelection,
    args: Record<string, unknown>,
    signal: AbortSignal,
    replay = false,
  ): Promise<CodingExecutionHandle> {
    if (!replay) {
      const { providers } = await capabilitiesFor(machineId, selected.modelId, signal);
      const provider = providers.find((entry) => entry.providerInstanceId === selected.providerId);
      const model = provider?.models.find((entry) => entry.id === selected.modelId);
      const effort = model?.options?.find((option) => option.id === "reasoningEffort");
      if (!model || (selected.effort && !effort?.values.includes(selected.effort))) {
        throw new CloudAgentRequestRejected();
      }
    }
    const receipt = launchReceipt.parse(
      await call(
        "t3_thread_launch",
        {
          ...args,
          environmentId: machineId,
          modelSelection: {
            instanceId: selected.providerId,
            model: selected.modelId,
            ...(selected.effort
              ? { options: [{ id: "reasoningEffort", value: selected.effort }] }
              : {}),
          },
        },
        signal,
      ),
    );
    const handle = {
      machineId,
      sessionId: receipt.threadId,
      runId: receipt.runId,
      detailUrl: safeDetailUrl(receipt.link),
    };
    if (
      receipt.modelSelection.instanceId !== selected.providerId ||
      receipt.modelSelection.model !== selected.modelId ||
      (selected.effort &&
        receipt.modelSelection.options?.find((option) => option.id === "reasoningEffort")?.value !==
          selected.effort)
    )
      throw new T3ExecutionSelectionMismatch(handle);
    return handle;
  }

  const execution: CodingExecutionProvider = {
    async models(machineId, search, signal) {
      const { providers } = await capabilitiesFor(machineId, search, signal);
      return providers.flatMap((provider) =>
        provider.models.map((model) => {
          const effort = model.options?.find((option) => option.id === "reasoningEffort");
          return {
            providerId: provider.providerInstanceId,
            modelId: model.id,
            label: model.label ?? model.id,
            effortLevels: effort?.values.filter((value) => typeof value === "string") ?? [],
            defaultEffort: typeof effort?.default === "string" ? effort.default : undefined,
          };
        }),
      );
    },
    async launch(input, signal) {
      const criteria = input.criteria.map((criterion, index) => `${index + 1}. ${criterion}`);
      return submit(
        input.machineId,
        input.selection,
        {
          projectId: input.projectId,
          title: input.title,
          clientRequestId: input.requestId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: input.baseRef,
            startFromOrigin: true,
          },
          message: [
            input.task,
            "Acceptance criteria:",
            ...criteria,
            ...(input.openPr
              ? [
                  `After committing and checking the change, use this session's pull_request_create tool to open the pull request against ${input.baseRef}. Use pull_request_read to read the head and its CI. Record the observed PR and CI in the structured result. Report missing, skipped or pending checks accurately; do not merge.`,
                ]
              : []),
            "Submit the requested structured result. Record one verdict for each numbered criterion, list unresolved issues in short sentences, and put commands, logs and other detailed evidence in the evidence field.",
          ].join("\n"),
          outputSchema: codingExecutionOutputSchema(),
        },
        signal,
        input.replay,
      );
    },
    async wait(handle, signal) {
      if (observeTerminalRun && !(await observeTerminalRun(handle, signal))) {
        return { state: "pending" };
      }
      const receipt = waitReceipt.parse(
        await call(
          "t3_thread_wait",
          {
            environmentId: handle.machineId,
            threadId: handle.sessionId,
            runId: handle.runId,
            timeoutMs: 20_000,
            untilOutput: true,
          },
          signal,
        ),
      );
      if (receipt.threadId !== handle.sessionId || receipt.runId !== handle.runId) {
        throw new Error("The execution provider returned an unrelated run.");
      }
      switch (receipt.status) {
        case "completed":
          return { state: "completed", output: receipt.output };
        case "interrupted":
        case "cancelled":
          return { state: "cancelled", output: undefined };
        case "failed":
        case "rolled_back":
          return { state: "failed", output: undefined };
        default:
          return { state: "pending" };
      }
    },
    async probeMachine(machineId, selection, requestId, signal) {
      const { $schema: _dialect, ...outputSchema } = z.toJSONSchema(machineStatus, {
        target: "draft-07",
      });
      const handle = await submit(
        machineId,
        selection,
        {
          scratch: true,
          title: "Read machine status",
          clientRequestId: requestId,
          runtimeMode: "approval-required",
          outputSchema,
          message: [
            "Read local machine status using only local, read-only commands. Do not edit files or use the network.",
            "Run df -Pk . for free disk space on this volume, sysctl -n vm.loadavg for one-minute load, and vm_stat for free pages and the page size.",
            "Return disk and free memory in MiB rounded down and the one-minute load as a number. Submit the structured result. If a required metric is unavailable, do not estimate it.",
          ].join("\n"),
        },
        signal,
      );
      const result = await execution.wait(handle, signal);
      return result.state === "completed" ? machineStatus.safeParse(result.output).data : undefined;
    },
  };
  return execution;
}
