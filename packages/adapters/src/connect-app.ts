import type { AdapterContext, ManagedConnectorProvider } from "@rakazo/adapter-kit";
import { MessageBlock } from "@rakazo/contracts";
import {
  appConnectCard,
  canonicalConnectionAppId,
  groupConnectionCatalog,
  matchAppCatalog,
  matchesAppConnection,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { withTransactionRetry } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { completeExternalEffect } from "./approval-effect.js";
import type { ExecutorDeps } from "./executor.js";
import { renewRunLease } from "./run-lifecycle.js";
import { persistMessageInTransaction, runLeaseFor } from "./run-messages.js";
import { normalizeToken, queryTerms, REGISTRY_MAX_QUERY_LENGTH } from "./tool-registry.js";
import { withAbort } from "./web-ssrf.js";

export const ConnectAppInput = z.strictObject({
  app: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^:/\\]+$/)
    .refine((app) => !/\p{Cc}/u.test(app)),
});

const RECENT_MESSAGES = 50;
const INVALID_APP = { error: "Provide an application name or slug, up to 100 characters." };
const UNAVAILABLE_APP = { error: "This app is not available to connect here." };
const CATALOG_UNAVAILABLE = {
  error: "Could not finish checking the application catalog. Try again.",
  retryable: true,
};
const ALREADY_CONNECTED = { status: "connected", message: "This app is already connected." };
const CARD_SHOWN = {
  status: "pending",
  message: "Connection card shown. Wait for the user to authorize the app.",
};
const CARD_ALREADY_SHOWN = {
  ...CARD_SHOWN,
  message: "A connection card is already open for this app. Wait for the user to authorize it.",
};

type ConnectAppRun = {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
};
type CardEffect = { id: string; expectedStatus: "intended" | "approved" };

/** Catalog readers never receive model-supplied URLs or instructions. */
async function readAppCatalog(
  providers: readonly ManagedConnectorProvider[],
  context: AdapterContext,
) {
  const catalogs = await Promise.all(
    providers.map(async (provider) => {
      try {
        const connectorId = provider.describe().id;
        return (await provider.catalog(context)).filter(
          (entry) => entry.connectorId === connectorId,
        );
      } catch {
        context.signal.throwIfAborted();
        return undefined;
      }
    }),
  );
  return {
    catalog: catalogs.flatMap((items) => items ?? []),
    failed: catalogs.includes(undefined),
  };
}

// Only resource terms imply an application. Generic verbs like "search" or "send" do not.
const APP_CAPABILITIES = [
  [
    ["email", "mail", "inbox", "邮件", "邮箱", "收件"],
    ["gmail", "outlookmail"],
  ],
  [
    ["calendar", "meeting", "日历", "日程", "会议"],
    ["google-calendar", "outlookcalendar"],
  ],
  [
    ["drive", "网盘", "云盘"],
    ["google-drive", "onedrive", "dropbox"],
  ],
  [
    ["spreadsheet", "表格"],
    ["googlesheets", "excel"],
  ],
  [
    ["document", "文档"],
    ["googledocs", "notion"],
  ],
  [
    ["channel", "频道"],
    ["slack", "teams"],
  ],
  [
    ["repository", "repo", "仓库"],
    ["github", "gitlab"],
  ],
] as const;

function appMatches(query: string) {
  const text = query.trim().slice(0, REGISTRY_MAX_QUERY_LENGTH).toLowerCase();
  const terms = queryTerms(text);
  // Prefer a specific app (including two-word names) over competing products.
  const names = [text, ...terms, ...terms.slice(1).map((term, i) => `${terms[i]} ${term}`)];
  const ids = new Set(names.map(canonicalConnectionAppId).filter((id) => id !== null));
  if (ids.size) return [...ids].map((id) => [id]);
  const keywords = new Set(terms.map(normalizeToken));
  return APP_CAPABILITIES.filter(([words]) => words.some((word) => keywords.has(word))).map(
    ([, apps]) => apps,
  );
}

/** Look up suggestions once per attempt. Never forward the task text to a provider. */
export function createAppDiscovery(
  providers: () => readonly ManagedConnectorProvider[],
  context: AdapterContext,
  connections: readonly { provider: string; status: string }[],
) {
  const load = async () => {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(2_000)]);
    try {
      const { catalog } = await withAbort(
        readAppCatalog(providers(), { ...context, signal }),
        signal,
      );
      return new Map(groupConnectionCatalog(catalog).map((app) => [app.id, app]));
    } catch {
      context.signal.throwIfAborted();
      return undefined;
    }
  };
  let pending: ReturnType<typeof load> | undefined;
  return async (query: string) => {
    const matches = appMatches(query);
    if (!matches.length) return [];
    const connected = new Set(
      connections
        .filter((row) => row.status === "connected" || row.status === "pending")
        .map((row) => canonicalConnectionAppId(row.provider)),
    );
    const missing = matches.filter((apps) => !apps.some((id) => connected.has(id)));
    if (!missing.length) return [];
    context.signal.throwIfAborted();
    pending ??= load();
    const groups = await pending;
    context.signal.throwIfAborted();
    if (!groups) return [];
    const suggestions: { app: string; name: string }[] = [];
    for (const apps of missing) {
      if (apps.some((id) => groups.get(id)?.sources.some((source) => source.connected))) continue;
      for (const id of apps) {
        const group = groups.get(id);
        if (!group?.sources.some((item) => item.connectable !== false)) continue;
        // Use the curated identity understood by matchAppCatalog, never provider-supplied text.
        suggestions.push({ app: group.id, name: group.name });
        if (suggestions.length === 3) return suggestions;
      }
    }
    return suggestions;
  };
}

export async function connectApp(
  deps: ExecutorDeps,
  providers: readonly ManagedConnectorProvider[],
  context: AdapterContext,
  run: ConnectAppRun,
  input: Record<string, unknown>,
  effect: CardEffect,
  readPolicyBlock: (tx: Prisma.TransactionClient) => Promise<{ error: string } | undefined>,
) {
  // Approval replay can replace the arguments validated at the dispatcher entry.
  const parsed = ConnectAppInput.safeParse(input);
  const { catalog, failed } = parsed.success
    ? await readAppCatalog(providers, context)
    : { catalog: [], failed: false };
  const lease = runLeaseFor(deps, run.id);
  if (!lease) return undefined;
  context.signal.throwIfAborted();
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} AND "spaceId" = ${run.spaceId} FOR UPDATE`;
      if (!(await renewRunLease(deps, run.id, lease.owner, lease.fence, tx))) return undefined;
      context.signal.throwIfAborted();

      const liveEffect = await tx.externalEffect.findUnique({
        where: { id: effect.id, runId: run.id, spaceId: run.spaceId, kind: "connect_app" },
        select: { status: true, result: true },
      });
      if (liveEffect?.status === "completed")
        return { result: liveEffect.result, message: undefined };
      if (liveEffect?.status !== effect.expectedStatus) return undefined;
      const blocked = await readPolicyBlock(tx);
      if (blocked) {
        return (await completeExternalEffect(tx, effect.id, effect.expectedStatus, blocked))
          ? { result: blocked, message: undefined }
          : undefined;
      }
      let result: typeof UNAVAILABLE_APP | typeof CARD_SHOWN = parsed.success
        ? UNAVAILABLE_APP
        : INVALID_APP;
      let message: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
      const requested = parsed.success ? matchAppCatalog(catalog, parsed.data.app) : undefined;
      if (parsed.success && requested) {
        const rows = await tx.connection.findMany({
          where: { userId: run.userId, spaceId: run.spaceId, status: "connected" },
          select: { connectorId: true, provider: true },
        });
        const connected = matchAppCatalog(
          catalog.filter(
            (item) =>
              item.connected &&
              rows.some(
                (row) =>
                  row.connectorId === item.connectorId &&
                  row.provider.toLowerCase() === item.slug.toLowerCase(),
              ),
          ),
          parsed.data.app,
        );
        // Native cards open the application's source picker before authorization.
        const available = matchAppCatalog(
          catalog.filter((item) => item.connectable !== false),
          parsed.data.app,
        );
        if (connected) result = ALREADY_CONNECTED;
        else if (available) {
          const recent = await tx.message.findMany({
            where: { threadId: run.threadId },
            orderBy: { seq: "desc" },
            take: RECENT_MESSAGES,
            select: { blocks: true, role: true },
          });
          const pending = recent.some(
            ({ blocks, role }) =>
              role === "bot" &&
              Array.isArray(blocks) &&
              blocks.some((candidate) => {
                const block = MessageBlock.safeParse(candidate);
                return (
                  block.success &&
                  matchesAppConnection(block.data, available.connectorId, available.slug) &&
                  block.data.status === "pending"
                );
              }),
          );
          result = pending ? CARD_ALREADY_SHOWN : CARD_SHOWN;
          if (!pending) {
            message = await persistMessageInTransaction(
              tx,
              run,
              "bot",
              [appConnectCard({ ...available, connected: false })],
              undefined,
              `connect-app:${effect.id}`,
              false,
              lease,
            );
          }
        } else if (
          requested.connectorId === "native" &&
          requested.connectable === false &&
          !failed
        ) {
          result = {
            status: "setup_required",
            message:
              "Ask a workspace administrator to configure this application in Settings before connecting it. Do not request credentials in chat.",
          };
        }
      }
      if (failed && result === UNAVAILABLE_APP)
        return { result: CATALOG_UNAVAILABLE, message: undefined };
      // An effect superseded during approval can never leave a card behind.
      if (!(await completeExternalEffect(tx, effect.id, effect.expectedStatus, result))) {
        throw new Error("The connection request changed before it could be recorded.");
      }
      return { result, message };
    }),
  );
  if (committed?.message) {
    await deps.events
      .notify(run.threadId, committed.message.eventSeq, committed.message.firstResponseRunId)
      .catch((error) => getLogger().error("connection card realtime notification", error));
  }
  return committed?.result;
}
