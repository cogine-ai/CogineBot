import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, IsoDate } from "./ids.js";

const scope = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("space"), spaceId: Id }),
  z.strictObject({ mode: z.literal("all") }),
]);
const windowMode = z.enum(["since_last_seen", "last_24h"]);
const query = z.strictObject({ scope, windowMode: windowMode.optional() });
const key = z.string().regex(/^[a-f0-9]{64}$/);
const acknowledgement = query.extend({ snapshotToken: key });

// References only. Opening the target goes through its normal authorization path.
const item = z.object({
  kind: z.enum([
    "waiting_input",
    "waiting_takeover",
    "failure_cluster",
    "uncertain_effect",
    "in_progress",
    "run_record",
    "delivered_message",
    "delivered_artifact",
    "delivered_page",
    "external_session",
    "delivered_external",
  ]),
  itemKey: key,
  spaceId: Id,
  occurredAt: IsoDate,
  botId: Id.optional(),
  threadId: Id.optional(),
  groupId: Id.optional(),
  runId: Id.optional(),
  title: z.string(),
  status: z.string().optional(),
  resourceId: Id.optional(),
  version: z.number().int().positive().optional(),
  pausedRoutineCount: z.number().int().nonnegative().optional(),
  affectedRunIds: z.array(Id).optional(),
  totalFailedRuns: z.number().int().positive().optional(),
});
export const CatchUpBriefSchema = z.object({
  scope,
  window: z.object({
    mode: windowMode,
    to: IsoDate,
    spaces: z.array(
      z.object({ spaceId: Id, name: z.string(), from: IsoDate, lastSeenAt: IsoDate.nullable() }),
    ),
  }),
  snapshotToken: key.nullable(),
  isSeen: z.boolean(),
  isQuiet: z.boolean(),
  needsYou: z.array(item),
  delivered: z.array(item),
  inProgress: z.array(item),
  records: z.array(item),
  handled: z.array(item),
  quietSummary: z.object({ count: z.number().int().nonnegative(), timestamps: z.array(IsoDate) }),
  partialErrors: z.array(
    z.object({
      spaceId: Id,
      source: z.enum(["runs", "messages", "files", "pages", "sessions", "limit"]),
    }),
  ),
});
export type CatchUpBrief = z.infer<typeof CatchUpBriefSchema>;
export type CatchUpItem = z.infer<typeof item>;
export type CatchUpQuery = z.infer<typeof query>;
export type CatchUpAcknowledgement = z.infer<typeof acknowledgement>;
const accepted = z.object({ acknowledged: z.literal(true) });
const prepareInput = acknowledgement.extend({ itemKeys: z.array(key).min(1).max(12) });
export const CatchUpDraftSchema = z.object({
  botId: Id,
  threadId: Id,
  name: z.string(),
  items: z.array(item),
});
export type CatchUpSelection = z.infer<typeof prepareInput>;
export type CatchUpDraft = z.infer<typeof CatchUpDraftSchema>;
export const catchUpContract = {
  prepare: oc.input(prepareInput).output(CatchUpDraftSchema),
  get: oc.input(query).output(CatchUpBriefSchema),
  markSeen: oc.input(acknowledgement).output(accepted),
  markItemReviewed: oc.input(acknowledgement.extend({ itemKey: key })).output(accepted),
};
