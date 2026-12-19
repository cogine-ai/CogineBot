import type { AdapterContext } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApproval, toolRequiresApproval } from "@rakazo/core";
import type { RunLease } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { scheduleComputerSleep } from "../computer-idle.js";
import { provisionComputer, screenLeaseIdForRun } from "../computer-lifecycle.js";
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

export function memberWorkspace(
  deps: ExecutorDeps,
  context: AdapterContext & { botId: string; runId: string },
  member: { threadId: string; grant: string; lease: RunLease },
  authorize: () => Promise<void>,
  attachments: MessageBlock[],
) {
  const { spaceId, userId, botId, runId } = context;
  async function computer() {
    await authorize();
    const machine = await privateComputer(deps, context, botId, member.grant);
    if (!machine) throw new Error("Private computer unavailable or at capacity.");
    const computerId = machine.id;
    const ref = await provisionComputer(
      deps,
      computerId,
      {
        ...context,
        memberGrant: member.grant,
        screenLeaseId: screenLeaseIdForRun(null, runId, member.lease.fence),
      },
      "bot",
    );
    scheduleComputerSleep(deps.jobs, computerId);
    await authorize();
    const current = await deps.prisma.computer.findFirst({
      where: {
        id: computerId,
        userId,
        spaceId,
        scope: "member",
        memberThreadId: member.threadId,
        memberCleanup: null,
        memberThread: { memberGrant: member.grant, memberBotId: botId },
        providerRef: ref.providerRef,
        state: "running",
        controlHolder: { not: "user" },
        controlLeaseId: null,
        stopRequestedAt: null,
      },
      select: { id: true },
    });
    if (!current) throw new IsolationError();
    return ref;
  }
  let pendingAttachments = 0;
  return async (name: string, args: Record<string, unknown>, executionId: string) => {
    const rules = (await deps.prisma.actionApprovalRule.findMany({
      where: { spaceId, createdByUserId: userId },
      select: { effect: true, matchKind: true, matchValue: true },
    })) as ActionApprovalRule[];
    const policy = resolveActionApproval({ toolName: name, rules });
    if (policy !== "allow" || toolRequiresApproval(name, false))
      return { error: "This action is not allowed in this private chat." };
    if (name === "computer_observe")
      return observationToolResult(await deps.sandbox.observe(await computer(), context));
    if (name === "computer_act") {
      const actions = parseComputerActions(args.actions);
      const result = await deps.sandbox.act(
        await computer(),
        { actions, observe: true, settleMs: 350 },
        context,
      );
      return result.observation
        ? observationToolResult(result.observation)
        : { completed: result.completed };
    }
    const path = normalizeWorkspacePath(String(args.path ?? ""));
    if (name === "list_files") return deps.sandbox.listFiles(await computer(), path, context);
    if (!path) return { error: "Specify a file path." };
    if (name === "write_file" && typeof args.content === "string") {
      await deps.sandbox.writeFile(
        await computer(),
        { path, content: Buffer.from(args.content) },
        context,
      );
      return { ok: true, path };
    }
    if (name === "read_file")
      return new TextDecoder("utf-8", { fatal: true }).decode(
        await deps.sandbox.readFile(await computer(), path, context, { maxBytes: 128 * 1024 }),
      );
    if (name !== "attach_file" || attachments.length + pendingAttachments >= ATTACHMENT_MAX_COUNT)
      throw new IsolationError();
    pendingAttachments++;
    try {
      const read = await readWorkspaceFile(deps, {
        context,
        computer,
        computerMode: "dedicated",
        botId,
        filePath: path,
      });
      if ("error" in read) return read;
      await authorize();
      const result = await attachWorkspaceFileToThread(
        { prisma: deps.prisma, artifacts: read.artifacts },
        {
          spaceId,
          userId,
          botId,
          runId,
          member,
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
