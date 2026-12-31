import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApproval } from "@rakazo/core";
import type { RunLease } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { scheduleComputerSleep } from "../computer-idle.js";
import {
  acquireDedicatedScreenLeaseFence,
  type ComputerExecutionLease,
  provisionComputer,
  screenLeaseIdForRun,
} from "../computer-lifecycle.js";
import { requireComputerProvider } from "../computer-power.js";
import { normalizeWorkspacePath } from "../computer-support.js";
import { observationToolResult, parseComputerActions } from "../computer-tools.js";
import type { ExecutorDeps } from "../executor.js";
import { privateComputer } from "../member-computers.js";
import { attachWorkspaceFileToThread, readWorkspaceFile } from "../thread-artifacts.js";

export const memberWorkspaceTools = new Set([
  "list_files",
  "read_file",
  "write_file",
  "attach_file",
  "computer_observe",
  "computer_act",
]);

export type RegisterMemberScreen = (
  lease: ComputerExecutionLease,
  screen?: {
    computer: ComputerRef;
    context: AdapterContext;
    retained: { computerId: string; screenGeneration: number };
  },
) => void;

export function memberWorkspace(
  deps: ExecutorDeps,
  baseContext: AdapterContext & { botId: string; runId: string },
  member: { threadId: string; grant: string; lease: RunLease },
  authorize: () => Promise<void>,
  attachments: MessageBlock[],
  registerScreen: RegisterMemberScreen,
) {
  const { spaceId, userId, botId, runId } = baseContext;
  const context = {
    ...baseContext,
    screenLeaseId: screenLeaseIdForRun(null, runId, member.lease.fence),
  };
  let provisioned: Promise<ComputerRef> | undefined;
  let screenLease: Promise<ComputerExecutionLease> | undefined;
  let generation: number | undefined;
  async function prepareComputer(use: "files" | "screen") {
    context.signal.throwIfAborted();
    const machine = await privateComputer(deps, context, botId, member.grant);
    if (!machine) throw new Error("Private computer unavailable.");
    const computerId = machine.id;
    // Parallel tools share one boot. Reconnecting mid-turn invalidates the screen
    // this run must release. Every tool still verifies its grant and leases below.
    provisioned ??= provisionComputer(
      deps,
      computerId,
      { ...context, memberGrant: member.grant },
      "bot",
    ).catch((error: unknown) => {
      provisioned = undefined;
      throw error;
    });
    const ref = await provisioned;
    scheduleComputerSleep(deps.jobs, computerId);
    if (use === "screen") {
      screenLease ??= acquireDedicatedScreenLeaseFence(deps.prisma, {
        computerId,
        botId,
        runId,
        workerId: member.lease.owner,
        runFence: member.lease.fence,
        member: { grant: member.grant, screenGeneration: generation },
      }).catch((error: unknown) => {
        screenLease = undefined;
        throw error;
      });
    }
    const lease = await screenLease;
    if (lease) {
      if (lease.computerId !== computerId) throw new IsolationError();
      context.screenLeaseId = screenLeaseIdForRun(lease, runId);
      // Release the lease even if the final authorization check fails.
      registerScreen(lease);
    }
    // The grant may have changed while the provider started the computer.
    await authorize();
    const readCurrent = () =>
      deps.prisma.computer.findFirst({
        where: {
          id: computerId,
          userId,
          spaceId,
          scope: "member",
          memberThreadId: member.threadId,
          memberCleanup: null,
          ...(lease && {
            executionLeases: {
              some: { botId, runId, fence: lease.fence, expiresAt: { gt: new Date() } },
            },
          }),
          memberThread: {
            memberGrant: member.grant,
            memberBotId: botId,
            privateSkills: { none: { status: "recording" } },
            runs: {
              some: {
                id: runId,
                status: "running",
                memberGrant: member.grant,
                leaseOwner: member.lease.owner,
                leaseFence: member.lease.fence,
                leaseExpiresAt: { gt: new Date() },
              },
            },
          },
          providerRef: ref.providerRef,
          providerAuthority: ref.providerAuthority ?? null,
          kind: ref.kind,
          maintenanceId: null,
          restorePending: false,
          state: "running",
          controlHolder: { not: "user" },
          controlLeaseId: null,
          stopRequestedAt: null,
        },
        select: { screenGeneration: true },
      });
    const current = await readCurrent();
    if (!current || (generation !== undefined && generation !== current.screenGeneration))
      throw new IsolationError();
    generation = current.screenGeneration;
    if (lease) {
      registerScreen(lease, {
        computer: ref,
        context,
        retained: { computerId, screenGeneration: current.screenGeneration },
      });
    }
    return {
      ref,
      sandbox: requireComputerProvider(deps.sandbox, ref),
      screenContext: {
        ...context,
        releasedControlGeneration: current.screenGeneration,
        assertScreenInput: async () => {
          if ((await readCurrent())?.screenGeneration !== current.screenGeneration)
            throw new IsolationError();
        },
      },
    };
  }
  let pendingAttachments = 0;
  return async (name: string, args: Record<string, unknown>, executionId: string) => {
    const rules = (await deps.prisma.actionApprovalRule.findMany({
      where: { spaceId, createdByUserId: userId },
      select: { effect: true, matchKind: true, matchValue: true },
    })) as ActionApprovalRule[];
    const policy = resolveActionApproval({ toolName: name, rules });
    if (policy !== "allow") return { error: "This action is not allowed in this private chat." };
    if (name === "computer_observe") {
      const { ref, sandbox, screenContext } = await prepareComputer("screen");
      return observationToolResult(await sandbox.observe(ref, screenContext));
    }
    if (name === "computer_act") {
      const actions = parseComputerActions(args.actions);
      const { ref, sandbox, screenContext } = await prepareComputer("screen");
      const result = await sandbox.act(
        ref,
        { actions, observe: true, settleMs: 350 },
        screenContext,
      );
      return result.observation
        ? observationToolResult(result.observation)
        : { completed: result.completed };
    }
    const path = normalizeWorkspacePath(String(args.path ?? ""));
    if (name === "list_files") {
      const { ref, sandbox } = await prepareComputer("files");
      return sandbox.listFiles(ref, path, context);
    }
    if (!path) return { error: "Specify a file path." };
    if (name === "write_file") {
      if (typeof args.content !== "string") return { error: "File content must be a string." };
      const { ref, sandbox } = await prepareComputer("files");
      await sandbox.writeFile(ref, { path, content: Buffer.from(args.content) }, context);
      return { ok: true, path };
    }
    if (name === "read_file") {
      const { ref, sandbox } = await prepareComputer("files");
      return new TextDecoder("utf-8", { fatal: true }).decode(
        await sandbox.readFile(ref, path, context, { maxBytes: 128 * 1024 }),
      );
    }
    if (name !== "attach_file") throw new IsolationError();
    if (attachments.length + pendingAttachments >= ATTACHMENT_MAX_COUNT)
      return { error: `Attach at most ${ATTACHMENT_MAX_COUNT} files per reply.` };
    pendingAttachments++;
    try {
      const read = await readWorkspaceFile(deps, {
        context,
        computer: async () => (await prepareComputer("files")).ref,
        computerMode: "dedicated",
        botId,
        filePath: path,
      });
      if ("error" in read) return read;
      const result = await attachWorkspaceFileToThread(
        { prisma: deps.prisma, artifacts: read.artifacts },
        {
          spaceId,
          userId,
          botId,
          runId,
          member: { ...member, authorize },
          filePath: path,
          bytes: read.bytes,
          operationId: executionId,
          name: typeof args.name === "string" ? args.name : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
        },
      );
      attachments.push(result.block);
      return { ok: true, artifactId: result.artifactId };
    } finally {
      pendingAttachments--;
    }
  };
}
