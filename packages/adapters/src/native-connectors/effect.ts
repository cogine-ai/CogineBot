import type { AdapterContext, ConnectorCall } from "@rakazo/adapter-kit";
import { sanitizeJsonValue } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import {
  approvalRoutesMatch,
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  catalogApprovalInnerArgs,
  connectorApprovalFromEffect,
} from "../approval-effect.js";
import { asRecord } from "../connector-http.js";
import { NativeActionError } from "./action.js";

/** Only the same wake's confirmed branch creation authorizes a draft. */
export async function requireWakeBranch(
  prisma: PrismaClient,
  context: AdapterContext,
  call: ConnectorCall,
) {
  if (!context.runId || !context.botId || !call.route?.connectionId)
    throw new NativeActionError("invalid_input", "Missing delivery run.");
  const effects = await prisma.externalEffect.findMany({
    where: {
      spaceId: context.spaceId,
      runId: context.runId,
      status: "completed",
      run: { botId: context.botId, userId: context.userId, status: "running" },
      result: { path: ["sha"], equals: call.args.head_sha as string },
    },
    select: { request: true, result: true },
  });
  for (const effect of effects) {
    const prior = connectorApprovalFromEffect(effect.request);
    const result = asRecord(effect.result);
    if (
      prior?.route?.connectorId === "native" &&
      prior.route.toolName === "github.branches.create" &&
      prior.route.connectionId === call.route.connectionId &&
      prior.route.resourceRevision === call.route.resourceRevision &&
      prior.route.resourceId === call.route.resourceId &&
      result?.write_outcome === "confirmed" &&
      result.sha === call.args.head_sha &&
      result.branch === call.args.branch &&
      ["owner", "repo", "base", "branch"].every((key) => prior.args?.[key] === call.args[key])
    )
      return;
  }
  throw new NativeActionError("invalid_input", "Use a branch published by this task.");
}

const MARKER = "__rakazoCatalogTool";
/** New native receipts are redacted before persistence, including interrupted runs. */
export function nativeCheckpointRecovery(result: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(result)?.nativeRecovery);
}
/** Same existing effect, exact original route/args, still-executing run only. */
export async function nativeEffectCheckpoint(
  prisma: PrismaClient,
  call: ConnectorCall,
  context: AdapterContext,
  revalidate: () => Promise<void>,
  protect: (value: Record<string, unknown>) => Record<string, unknown>,
): Promise<{
  recovery?: Record<string, unknown>;
  checkpoint(value: Record<string, unknown>): Promise<void>;
}> {
  if (!context.runId)
    throw new NativeActionError(
      "invalid_input",
      "Native actions require the existing run execution context.",
    );
  const effect = await prisma.externalEffect.findFirst({
    where: {
      idempotencyKey: call.executionId,
      spaceId: context.spaceId,
      runId: context.runId,
      run: { userId: context.userId, botId: context.botId, status: "running" },
    },
  });
  const direct = effect && boundDirectApprovalDetails(effect.request, MARKER);
  const catalog = effect && catalogApprovalDetails(effect.request, MARKER);
  const bound =
    direct ?? (catalog ? { ...catalog, args: catalogApprovalInnerArgs(catalog) } : undefined);
  if (
    effect?.status !== "executing" ||
    !bound?.route ||
    !approvalRoutesMatch(bound.route, call.route as Parameters<typeof approvalRoutesMatch>[1]) ||
    stableJsonValue(bound.args) !== stableJsonValue(call.args)
  )
    throw new NativeActionError(
      "invalid_input",
      "The original approved action binding is unavailable.",
    );
  const stored = nativeCheckpointRecovery(effect.result);
  const recovery = stored ? protect(stored) : undefined;
  return {
    recovery,
    checkpoint: async (value) => {
      context.signal.throwIfAborted();
      const safe = protect(value);
      const bytes = Buffer.byteLength(JSON.stringify(safe));
      if (bytes > 64_000)
        throw new NativeActionError("invalid_input", "The action recovery receipt is too large.");
      await revalidate();
      const changed = await prisma.externalEffect.updateMany({
        where: {
          id: effect.id,
          idempotencyKey: call.executionId,
          spaceId: context.spaceId,
          runId: context.runId,
          status: "executing",
          request: { equals: effect.request as never },
          run: { userId: context.userId, botId: context.botId, status: "running" },
        },
        data: { result: { nativeRecovery: sanitizeJsonValue(safe) } as never },
      });
      if (changed.count !== 1)
        throw new NativeActionError(
          "result_unknown",
          "The original execution stopped. Verify its recorded remote IDs before another action.",
          { uncertain: true, recovery: safe },
        );
    },
  };
}
