import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { WebhookFilterSchema } from "@rakazo/contracts";
import { hasValidBearerToken } from "@rakazo/core";
import { MessageRoutineSelectionChanged } from "@rakazo/db";
import type { Hono } from "hono";
import { mountGithubWebhookRoute } from "./github-webhook.js";
import { readBoundedBody } from "./http-body.js";
import {
  deliverWebhookEvent,
  formatWebhookPrompt,
  loadWebhookTarget,
  parseWebhookPayload,
  WEBHOOK_MAX_BODY_BYTES,
  type WebhookDeps,
  type WebhookSecretCache,
  type WebhookTarget,
} from "./webhook-inbound.js";

export {
  formatGithubEventPrompt,
  githubEventName,
  githubWebhookPath,
  hasValidGithubSignature,
} from "./github-webhook.js";
export {
  formatUntrustedDeliveryPayload,
  formatWebhookPrompt,
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_SECRET_KIND,
  type WebhookDeps,
  type WebhookEvents,
  type WebhookTarget,
} from "./webhook-inbound.js";

export function webhookPath(botId: string): string {
  return `/api/v1/bots/${botId}/webhook`;
}

// Match JSON string values, never keys or fragments spanning two fields.
function payloadStrings(payload: Record<string, unknown>) {
  const pending: unknown[] = [payload];
  const values: string[] = [];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") values.push(value.toLowerCase());
    else if (value && typeof value === "object") pending.push(...Object.values(value));
  }
  return values;
}

function matchesField(payload: Record<string, unknown>, path: string, expected: string) {
  let current: unknown = payload;
  for (const key of path.split(".")) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return false;
    if (Array.isArray(current) && key === "length") return false;
    current = (current as Record<string, unknown>)[key];
  }
  return (
    (typeof current === "string" || typeof current === "boolean" || typeof current === "number") &&
    String(current) === expected
  );
}

async function matchingRoutines(
  deps: WebhookDeps,
  bot: WebhookTarget["bot"],
  payload: Record<string, unknown>,
) {
  const matches = [];
  let cursor: { id: string } | undefined;
  let strings: string[] | undefined;
  const pageSize = 50;
  while (true) {
    const rows = await deps.prisma.routine.findMany({
      where: {
        botId: bot.id,
        spaceId: bot.spaceId,
        userId: bot.userId,
        active: true,
        groupScoped: false,
        webhookEnabled: true,
      },
      select: {
        id: true,
        name: true,
        prompt: true,
        modelProvider: true,
        modelId: true,
        modelCredentialId: true,
        thinkingLevel: true,
        webhookFilter: true,
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: pageSize,
      ...(cursor && { cursor, skip: 1 }),
    });
    // A bot with no active webhook routines still accepts direct deliveries.
    if (!cursor && rows.length === 0) return [];
    for (const row of rows) {
      if (row.webhookFilter != null) {
        const parsed = WebhookFilterSchema.safeParse(row.webhookFilter);
        if (!parsed.success) continue;
        const { keywords, fields } = parsed.data;
        if (!fields.every(({ path, value }) => matchesField(payload, path, value))) continue;
        if (keywords.length) {
          strings ??= payloadStrings(payload);
          const terms = keywords.map((word) => word.toLowerCase());
          if (!strings.some((value) => terms.some((term) => value.includes(term)))) continue;
        }
      }
      matches.push(row);
      if (matches.length === 5) return matches;
    }
    if (rows.length < pageSize) return matches.length ? matches : null;
    cursor = { id: rows[rows.length - 1]!.id };
  }
}

export function mountWebhookHttpRoutes(app: Hono, deps: WebhookDeps) {
  const secretCache: WebhookSecretCache = new Map();

  app.post("/api/v1/bots/:botId/webhook", async (c) => {
    const unauthorized = () => c.json({ error: "Unauthorized" }, 401);

    // Reject oversized bodies before target lookup so size limits do not reveal active bots.
    const raw = await readBoundedBody(c.req.raw, WEBHOOK_MAX_BODY_BYTES);
    if (raw === null) {
      return c.json({ error: "Payload too large" }, 413);
    }

    let target: Awaited<ReturnType<typeof loadWebhookTarget>>;
    try {
      target = await loadWebhookTarget(deps, secretCache, c.req.param("botId"));
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) {
        return c.json({ error: "Service unavailable" }, 503);
      }
      throw error;
    }

    // Same 401 for missing bot, missing secret, and bad bearer so bot ids are not enumerable.
    if (!target || !hasValidBearerToken(c.req.header("authorization"), target.expected)) {
      return unauthorized();
    }

    const payload = parseWebhookPayload(raw, c.req.header("content-type"));
    const webhookRoutines = await matchingRoutines(deps, target.bot, payload);
    if (!webhookRoutines) return c.json({ ok: true, ignored: true, runId: null });

    const idempotencyKey =
      c.req.header("idempotency-key")?.trim() ||
      c.req.header("x-idempotency-key")?.trim() ||
      (typeof payload.id === "string" ? payload.id.trim() : "") ||
      (typeof payload.event_id === "string" ? payload.event_id.trim() : "") ||
      undefined;

    try {
      return c.json(
        await deliverWebhookEvent(deps, target, {
          prompt: formatWebhookPrompt(payload),
          routines: webhookRoutines,
          source: "webhook",
          idempotencyKey,
        }),
      );
    } catch (error) {
      if (error instanceof MessageRoutineSelectionChanged) {
        return c.json({ error: "Webhook conditions changed. Retry the delivery." }, 409);
      }
      throw error;
    }
  });

  mountGithubWebhookRoute(app, deps, secretCache);
}
