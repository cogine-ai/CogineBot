import { createHash } from "node:crypto";
import type { AdapterContext, ConnectedConnector } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApprovalDetail } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { runAsSystemInTransaction, Prisma as Sql } from "@rakazo/db";
import { z } from "zod";
import { localPartsInTimeZone } from "../active-hours.js";
import {
  connectionAuthorizationRevision,
  connectorAccountRevision,
} from "../connector-account-binding.js";
import type { ReminderInputs } from "../private-reminders/state.js";
import { REMINDER_DAY } from "../private-reminders/state.js";
import { calendarActions } from "./calendar.js";
import { NativeRoutineEventError, nativeEventConnectionSnapshot } from "./events/store.js";
import { gmailActions } from "./gmail.js";
import type { NativeConnectorProvider } from "./provider.js";

const readers = [
  {
    kind: "mail",
    provider: "gmail",
    action: gmailActions.find((a) => a.id === "gmail.messages.search")!,
  },
  {
    kind: "calendar",
    provider: "google-calendar",
    action: calendarActions.find((a) => a.id === "calendar.events.search")!,
  },
] as const;

type Owner = { userId: string; spaceId: string };
type Store = Pick<Prisma.TransactionClient, "connection" | "actionApprovalRule" | "$queryRaw">;
export type ReminderProvider = Pick<NativeConnectorProvider, "discoverCatalogTools" | "execute">;
export interface ReminderSource {
  key: string;
  configId: string;
  kind: "mail" | "calendar";
  account: ConnectedConnector;
}
function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// List metadata only. Reconnecting an account or changing its grant requires a new selection.
// A connection already feeding a live event routine belongs to that routine.
export async function availableReminderSources(store: Store, owner: Owner, selectedIds?: string[]) {
  const { userId, spaceId } = owner;
  const rows = await store.connection.findMany({
    where: {
      spaceId,
      userId,
      ...(selectedIds ? { id: { in: selectedIds } } : {}),
      status: "connected",
      connectorId: "native",
      provider: { in: readers.map((r) => r.provider) },
      oauthGrant: { spaceId, userId, revokedAt: null, secretId: { not: null } },
      nativeEventTriggers: { none: { routine: { active: true } } },
    },
    select: {
      id: true,
      connectorId: true,
      displayName: true,
      provider: true,
      providerRef: true,
      metadata: true,
      oauthGrant: { select: { scopes: true } },
    },
    orderBy: { id: "asc" },
  });
  const sources: ReminderSource[] = [];
  for (const row of rows) {
    const reader = readers.find((r) => r.provider === row.provider);
    if (
      !reader?.action.readOnly ||
      !reader.action.scopesAnyOf?.some((scope) => row.oauthGrant?.scopes.includes(scope))
    )
      continue;
    try {
      const snapshot = await nativeEventConnectionSnapshot(store, owner, row.id);
      if (
        snapshot.authorizationRevision !== connectionAuthorizationRevision(row) ||
        snapshot.provider !== row.provider
      )
        continue;
      const account = {
        id: row.id,
        connectorId: row.connectorId,
        externalId: row.provider,
        displayName: row.displayName,
        providerRef: row.providerRef ?? undefined,
        revision: snapshot.authorizationRevision,
      };
      sources.push({
        kind: reader.kind,
        account,
        configId: snapshot.configId,
        key: digest(
          connectorAccountRevision(account),
          snapshot.grantId,
          snapshot.authGeneration,
          snapshot.configId,
          snapshot.configRevision,
        ),
      });
    } catch (error) {
      if (!(error instanceof NativeRoutineEventError && error.kind === "unavailable")) throw error;
    }
  }
  return sources;
}

// Follow the same config, member, connection ordering as native OAuth revocation.
export async function lockReminderSources(
  tx: Prisma.TransactionClient,
  memberId: string,
  sources: ReminderSource[],
) {
  if (sources.length) {
    const ids = sources.map((source) => source.configId);
    await runAsSystemInTransaction(tx, "pin selected reminder app revisions during delivery", () =>
      tx.$queryRaw(
        Sql.sql`SELECT id FROM native_app_configs WHERE id IN (${Sql.join(ids)}) ORDER BY id FOR SHARE`,
      ),
    );
  }
  await tx.$queryRaw`SELECT id FROM space_members WHERE id=${memberId} FOR UPDATE`;
  if (sources.length) {
    const ids = sources.map((source) => source.account.id);
    await tx.$queryRaw(
      Sql.sql`SELECT id FROM connections WHERE id IN (${Sql.join(ids)}) ORDER BY id FOR SHARE`,
    );
  }
}

const mailPage = z.object({ messages: z.array(z.object({ id: z.string().min(1) })).max(10) });
const calendarPage = z.object({
  timeZone: z.string().optional(),
  items: z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.string().optional(),
        start: z
          .object({ dateTime: z.string().optional(), date: z.iso.date().optional() })
          .optional(),
      }),
    )
    .max(30),
});

export async function reminderReadRules(store: Store, owner: Owner) {
  return (await store.actionApprovalRule.findMany({
    where: { spaceId: owner.spaceId, createdByUserId: owner.userId },
    select: { effect: true, matchKind: true, matchValue: true },
  })) as ActionApprovalRule[];
}

export function allowsReminderRead(
  rules: ActionApprovalRule[],
  source: ReminderSource,
  tool?: string,
) {
  const reader = readers.find((r) => r.kind === source.kind)!;
  const { account } = source;
  const names = tool ? [reader.action.id, tool] : [reader.action.id];
  return names.every((toolName) =>
    [account.connectorId, account.externalId].every(
      (connectorKind) =>
        resolveActionApprovalDetail({ toolName, connectorKind, rules, readOnly: true }).decision ===
        "allow",
    ),
  );
}

export async function readReminderSource(
  provider: ReminderProvider,
  store: Store,
  ctx: AdapterContext,
  source: ReminderSource,
  since: number,
  now: number,
  recheck: () => Promise<void>,
) {
  const { account, kind, key } = source;
  const reader = readers.find((r) => r.kind === kind)!;
  const context = { ...ctx, connectedConnections: [account] };
  const permitted = async (tool?: string) => {
    if (!allowsReminderRead(await reminderReadRules(store, ctx), source, tool))
      throw new Error("Reminder read requires approval");
    await recheck();
  };
  await permitted();
  const tool = (await provider.discoverCatalogTools(context)).find(
    (item) =>
      item.readOnly &&
      item.route?.connectorId === "native" &&
      item.route.resourceId === reader.provider &&
      item.route.toolName === reader.action.id &&
      item.route.connectionId === account.id &&
      item.route.resourceRevision === connectorAccountRevision(account),
  );
  if (!tool) throw new Error("Reminder source unavailable");
  // Query a bounded set of unread subjects at the provider. No message body is fetched.
  const args =
    kind === "mail"
      ? {
          labelIds: ["INBOX", "UNREAD"],
          maxResults: 10,
          q: `after:${Math.ceil(Math.max(since, now - REMINDER_DAY) / 1000)} {subject:urgent subject:紧急 subject:加急} -category:promotions`,
        }
      : {
          calendarId: "primary",
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 30,
          timeMin: new Date(now).toISOString(),
          timeMax: new Date(now + 2 * REMINDER_DAY).toISOString(),
        };
  for await (const event of provider.execute(
    {
      tool: tool.name,
      route: tool.route,
      connectionId: account.id,
      args,
      executionId: ctx.operationId,
      beforeDispatch: () => permitted(tool.name),
    },
    context,
  )) {
    if (event.type === "error") break;
    if (event.type !== "result") continue;
    if (kind === "mail")
      return {
        kind,
        tool: tool.name,
        items: mailPage.parse(event.data).messages.map((m) => digest(key, m.id)),
      } as const;
    const page = calendarPage.parse(event.data);
    // Date-only events are calendar days, not instants in the owner's time zone.
    const today = localPartsInTimeZone(new Date(now), page.timeZone).dateKey;
    const lastDay = localPartsInTimeZone(
      new Date(now + 2 * REMINDER_DAY - 1),
      page.timeZone,
    ).dateKey;
    const items: NonNullable<ReminderInputs["calendar"]> = [];
    for (const item of page.items) {
      if (item.status === "cancelled" || !item.start) continue;
      const start = item.start.date ?? Date.parse(item.start.dateTime ?? "");
      if (
        typeof start === "string"
          ? start > today && start <= lastDay
          : start > now && start < now + 2 * REMINDER_DAY
      )
        items.push({ key: digest(key, since, item.id), start });
    }
    return { kind, tool: tool.name, items } as const;
  }
  throw new Error("Reminder read failed");
}
