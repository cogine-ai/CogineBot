import type { PgClient } from "./db.js";

type Row = Record<string, unknown>;
export type TableRows = Record<string, Row[]>;

/** Space-scoped tables that never influence a Bot's decision and can be large or private. */
const SKIPPED_SPACE_TABLES = new Set([
  "usage_records",
  "bot_deletions",
  "external_conversations",
  "external_messages",
  "integration_provider_configs",
  "deployment_transfer_items",
  "deployment_transfer_sessions",
]);
const SKIPPED_SPACE_PREFIXES = ["messaging_", "native_"];

export interface MomentRun {
  id: string;
  spaceId: string;
  organizationId: string;
  userId: string;
  botId: string;
  threadId: string;
  taskId: string;
  trigger: string;
  sourceMessageId: string | null;
  createdAt: Date;
  startedAt: Date | null;
}

/** One tool call the Bot made during the recorded run. */
export interface RecordedCall {
  /** Position in the run, starting at 0. */
  index: number;
  /** The model-facing call id the run recorded (`call_...|fc_...`). */
  rawCallId: string;
  /** The tool as the product names it. A call routed through use_tool keeps the inner name. */
  name: string;
  viaUseTool: boolean;
  calledAt: Date;
  completedAt: Date | null;
  outcome: string | null;
  error: string | null;
  /** The external effect row recorded for the call, if the product stored one. */
  effect: { request: unknown; result: unknown; status: string } | null;
  /** The stored model-facing result text, when the product kept one. */
  storedResultText: string | null;
}

export async function loadRun(src: PgClient, runId: string): Promise<MomentRun> {
  const { rows } = await src.query(
    `select r.id, r."spaceId", s."organizationId", r."userId", r."botId", r."threadId", r."taskId",
            r.trigger, r."sourceMessageId", r."createdAt", r."startedAt"
       from runs r join spaces s on s.id = r."spaceId" where r.id = $1`,
    [runId],
  );
  const row = rows[0];
  if (!row) throw new Error(`Run ${runId} was not found in the source database`);
  return row as unknown as MomentRun;
}

/** Wire a timestamp column back into an instant: `timestamp without time zone` is stored as UTC. */
function utc(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(`${String(value)}Z`);
}

/** The tool calls a run made, in order, joined to what the product recorded about them. */
export async function loadRecordedCalls(src: PgClient, runId: string): Promise<RecordedCall[]> {
  const events = (
    await src.query(
      `select seq, type, payload, "toolResult", "createdAt" from events
        where "runId" = $1 and type in ('agent.tool.called','agent.tool.completed','agent.tool.result.stored')
        order by seq`,
      [runId],
    )
  ).rows;
  const effects = (
    await src.query(
      `select kind, status, request, result, "createdAt" from external_effects
        where "runId" = $1 order by "createdAt", id`,
      [runId],
    )
  ).rows;
  const calls = new Map<string, RecordedCall>();
  for (const event of events) {
    const payload = event.payload as Row;
    const executionId = String(payload.executionId ?? "");
    let rawCallId = "";
    try {
      rawCallId = String((JSON.parse(executionId) as unknown[])[2] ?? "");
    } catch {
      continue;
    }
    if (!rawCallId) continue;
    if (event.type === "agent.tool.called") {
      calls.set(rawCallId, {
        index: calls.size,
        rawCallId,
        name: String(payload.name),
        viaUseTool: payload.viaUseTool === true,
        calledAt: utc(event.createdAt)!,
        completedAt: null,
        outcome: null,
        error: null,
        effect: null,
        storedResultText: null,
      });
      continue;
    }
    const call = calls.get(rawCallId);
    if (!call) continue;
    if (event.type === "agent.tool.completed") {
      call.completedAt = utc(event.createdAt);
      call.outcome = payload.outcome === undefined ? null : String(payload.outcome);
      call.error = payload.error === undefined ? null : String(payload.error);
    } else if (event.type === "agent.tool.result.stored") {
      const stored = event.toolResult as Row | null;
      call.storedResultText = typeof stored?.text === "string" ? stored.text : null;
    }
  }
  // Effects carry the arguments and the result of calls that touch the outside world. They are
  // matched to calls by tool name and order, the order the executor wrote them in.
  const used = new Map<string, number>();
  const ordered = [...calls.values()].sort((a, b) => a.index - b.index);
  for (const call of ordered) {
    const same = effects.filter((effect) => effect.kind === call.name);
    const seen = used.get(call.name) ?? 0;
    const effect = same[seen];
    if (effect) {
      call.effect = {
        request: effect.request,
        result: effect.result,
        status: String(effect.status ?? ""),
      };
      used.set(call.name, seen + 1);
    }
  }
  return ordered;
}

/** Calls that follow each other without a model pause belong to one model response. */
export function groupIntoTurns(calls: readonly RecordedCall[], gapMs = 1500): RecordedCall[][] {
  const turns: RecordedCall[][] = [];
  let latestEnd = 0;
  for (const call of calls) {
    const previous = turns.at(-1);
    if (!previous || call.calledAt.getTime() - latestEnd > gapMs) turns.push([call]);
    else previous.push(call);
    latestEnd = Math.max(latestEnd, (call.completedAt ?? call.calledAt).getTime());
  }
  return turns;
}

async function spaceTables(src: PgClient): Promise<{ name: string; hasCreatedAt: boolean }[]> {
  const { rows } = await src.query(
    `select c.table_name,
            bool_or(c.column_name = 'createdAt') as has_created_at
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = 'public'
        and c.table_name in (select table_name from information_schema.columns
                              where table_schema = 'public' and column_name = 'spaceId')
      group by c.table_name order by c.table_name`,
  );
  return rows
    .map((row) => ({ name: String(row.table_name), hasCreatedAt: Boolean(row.has_created_at) }))
    .filter(
      ({ name }) =>
        !SKIPPED_SPACE_TABLES.has(name) &&
        !SKIPPED_SPACE_PREFIXES.some((prefix) => name.startsWith(prefix)),
    );
}

const json = (alias = "t") => `row_to_json(${alias}) as row`;

/**
 * The rows the executor reads for one recorded run, as they stood just before it started.
 * Rows created later are left out; rows that change in place are put back where they were by
 * {@link rewindMoment}.
 */
export async function exportMoment(src: PgClient, run: MomentRun, until: Date): Promise<TableRows> {
  const tables: TableRows = {};
  const take = async (name: string, sql: string, values: unknown[]) => {
    tables[name] = (await src.query(sql, values)).rows.map((r) => r.row as Row);
  };
  await take("user", `select ${json()} from "user" t where id = $1`, [run.userId]);
  await take("organization", `select ${json()} from organization t where id = $1`, [
    run.organizationId,
  ]);
  await take("member", `select ${json()} from member t where "organizationId" = $1`, [
    run.organizationId,
  ]);
  await take("spaces", `select ${json()} from spaces t where id = $1`, [run.spaceId]);
  for (const { name, hasCreatedAt } of await spaceTables(src)) {
    if (name === "spaces") continue;
    await take(
      name,
      `select ${json()} from "${name}" t where "spaceId" = $1${
        hasCreatedAt ? ` and "createdAt" <= $2` : ""
      }`,
      hasCreatedAt ? [run.spaceId, until] : [run.spaceId],
    );
  }
  await take(
    "messages",
    `select ${json()} from messages t where "createdAt" <= $2
        and "threadId" in (select id from threads where "spaceId" = $1)`,
    [run.spaceId, until],
  );
  await take(
    "attempts",
    `select ${json()} from attempts t where "runId" in (select id from runs where "spaceId" = $1 and "createdAt" <= $2)`,
    [run.spaceId, until],
  );
  await take(
    "user_model_credentials",
    `select ${json()} from user_model_credentials t where "userId" = $1`,
    [run.userId],
  );
  // The sign-in a model credential points at is a user-level secret, outside the space.
  const known = new Set((tables.secrets ?? []).map((row) => row.id));
  const owned = (
    await src.query(
      `select row_to_json(t) as row from secrets t
        where t.id in (select "secretId" from user_model_credentials where "userId" = $1)`,
      [run.userId],
    )
  ).rows.map((r) => r.row as Row);
  tables.secrets = [...(tables.secrets ?? []), ...owned.filter((row) => !known.has(row.id))];
  return tables;
}

/**
 * Put in-place changes back to what they were at the start of the run, and turn the recorded run
 * into a queued one the executor can claim again. `roleOverrides` maps a bot id to the role the
 * replay should give it.
 */
export function rewindMoment(
  tables: TableRows,
  run: MomentRun,
  until: Date,
  roleOverrides: Readonly<Record<string, string>>,
): void {
  const started = (run.startedAt ?? run.createdAt).getTime();
  const later = (value: unknown) => {
    const at = utc(value);
    return at !== null && at.getTime() > until.getTime();
  };
  const sourceMessageId = run.sourceMessageId;
  tables.messages = (tables.messages ?? []).filter(
    (m) => m.runId !== run.id || m.id === sourceMessageId,
  );
  for (const name of ["events", "external_effects", "attempts"]) {
    tables[name] = (tables[name] ?? []).filter((row) => row.runId !== run.id);
  }
  for (const row of tables.runs ?? []) {
    if (row.id !== run.id) continue;
    Object.assign(row, {
      status: "queued",
      error: null,
      leaseOwner: null,
      leaseFence: 0,
      leaseExpiresAt: null,
      checkpoint: null,
      startedAt: null,
      completedAt: null,
      firstResponseAt: null,
      wakeAt: null,
      selfRecoveries: 0,
      attemptModel: null,
      quotaWait: null,
      contextUsage: null,
      botOutcomeReturnedAt: null,
      messagingMirroredAt: null,
      teamChatMirroredAt: null,
      scriptedState: null,
    });
  }
  // Work the Bot finished during or after the run was still open when it began.
  for (const item of tables.scratchpad_items ?? []) {
    if (later(item.updatedAt)) item.status = "open";
  }
  for (const routine of tables.routines ?? []) {
    if (later(routine.updatedAt)) {
      routine.active = true;
      routine.nextRunAt ??= new Date(started + 25 * 60_000).toISOString().slice(0, -1);
    }
  }
  for (const bot of tables.bots ?? []) {
    const role = roleOverrides[String(bot.id)];
    if (role) bot.role = role;
  }
}

const BATCH = 200;

async function deleteMoment(
  target: PgClient,
  run: MomentRun,
  tables: TableRows,
  present: Set<string>,
): Promise<void> {
  const spaceId = run.spaceId;
  await target.query(
    `delete from messages where "threadId" in (select id from threads where "spaceId" = $1)`,
    [spaceId],
  );
  await target.query(
    `delete from attempts where "runId" in (select id from runs where "spaceId" = $1)`,
    [spaceId],
  );
  const own = ["user", "organization", "member", "messages", "attempts", "user_model_credentials"];
  for (const name of Object.keys(tables)) {
    if (!present.has(name) || own.includes(name)) continue;
    await target.query(
      `delete from "${name}" where ${name === "spaces" ? "id" : `"spaceId"`} = $1`,
      [spaceId],
    );
  }
  await target.query(`delete from user_model_credentials where "userId" = $1`, [run.userId]);
  if (present.has("secrets")) {
    await target.query(`delete from secrets where id = any($1::text[])`, [
      (tables.secrets ?? []).map((row) => String(row.id)),
    ]);
  }
  await target.query(`delete from member where "organizationId" = $1`, [run.organizationId]);
  await target.query(`delete from organization where id = $1`, [run.organizationId]);
  await target.query(`delete from "user" where id = $1`, [run.userId]);
}

async function presentTables(target: PgClient): Promise<Set<string>> {
  const { rows } = await target.query(
    `select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  return new Set(rows.map((row) => String(row.table_name)));
}

/** Replace the replay space in the target database with these rows. */
export async function restoreMoment(
  target: PgClient,
  run: MomentRun,
  tables: TableRows,
): Promise<void> {
  const present = await presentTables(target);
  await target.query("begin");
  try {
    // Foreign keys are enforced by triggers; the rows are consistent as a whole, not one by one.
    await target.query("set local session_replication_role = replica");
    await deleteMoment(target, run, tables, present);
    const order = [
      "user",
      "organization",
      "member",
      "spaces",
      ...Object.keys(tables).filter(
        (name) => !["user", "organization", "member", "spaces"].includes(name),
      ),
    ];
    for (const name of order) {
      const rows = tables[name] ?? [];
      if (!present.has(name)) continue;
      for (let offset = 0; offset < rows.length; offset += BATCH) {
        await target.query(
          `insert into "${name}" select * from json_populate_recordset(null::"${name}", $1::json)`,
          [JSON.stringify(rows.slice(offset, offset + BATCH))],
        );
      }
    }
    await target.query("commit");
  } catch (error) {
    await target.query("rollback");
    throw error;
  }
}

/** Remove everything a replay put in the target database, so no copied ids stay behind. */
export async function purgeMoment(
  target: PgClient,
  run: MomentRun,
  tables: TableRows,
): Promise<void> {
  const present = await presentTables(target);
  await target.query("begin");
  try {
    await target.query("set local session_replication_role = replica");
    await deleteMoment(target, run, tables, present);
    await target.query("commit");
  } catch (error) {
    await target.query("rollback");
    throw error;
  }
}
