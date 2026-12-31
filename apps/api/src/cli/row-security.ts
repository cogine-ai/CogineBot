import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import type { RowSecurityPolicyStatus } from "@rakazo/db";
import {
  applyRowSecurityPolicies,
  createDb,
  databaseUrls,
  describeRowSecurityPolicies,
  hasUnconfirmedComputerStops,
  Prisma,
  requiresT3ControlRecovery,
  requiresTeamAccess,
  runAsSystem,
  verifyRealtimeDatabase,
  verifyRuntimeDatabase,
} from "@rakazo/db";
import { formatDatabasePreparationFailure } from "./migrate-database-error.js";

function print(status: RowSecurityPolicyStatus): void {
  const enabled = status.tables.filter((table) => table.enabled).length;
  process.stdout.write(
    `Row-level isolation: ${status.connectionEnforced ? "verified for this connection" : "not verified"} (${enabled}/${status.expectedTables} tables enabled).\n` +
      `Member chat policies: ${status.memberChatPolicies}.\n` +
      "Deployment isolation: not verified.\n",
  );
  const problems = [
    ...status.problems,
    ...status.tables.flatMap((table) =>
      table.problems.map((problem) => `${table.table}:${problem}`),
    ),
  ];
  if (problems.length > 0) process.stdout.write(`Policy problems: ${problems.join(", ")}.\n`);
}

async function main(): Promise<void> {
  loadRootEnv();
  const [command = "status", ...extra] = process.argv.slice(2);
  const plan = extra[0] === "--plan-rollback";
  const toolsTarget = extra[0] === "--member-tools-rollback";
  const t3Target = toolsTarget || extra[0] === "--t3-control-rollback";
  const sharedTarget = t3Target || extra[0] === "--shared-chat-rollback";
  const teamTarget = sharedTarget || extra[0] === "--team-access-rollback";
  const memberChatTarget = teamTarget || extra[0] === "--member-chat-rollback";
  const rollback =
    command === "verify" &&
    extra.length === 1 &&
    (plan || extra[0] === "--computer-rollback" || memberChatTarget);
  if (
    (command !== "status" && command !== "verify" && command !== "apply") ||
    (extra.length > 0 && !rollback)
  )
    throw new Error("Use db:row-security status, db:row-security verify or db:row-security apply");
  const urls = databaseUrls(process.env);
  if (command === "apply") {
    print(await applyRowSecurityPolicies(urls.migrationUrl, urls.url));
    return;
  }
  const { prisma, pool } = createDb(urls.url, { poolMax: 1, rowSecurity: true });
  try {
    if (command === "verify") {
      // Recovery uses the candidate image to check the database before it
      // restarts the prior image. The Pages migration may have rolled back.
      // Cached shared-chat writers must pass their normal startup policy checks.
      const allowEarlier = rollback && !sharedTarget;
      const options = {
        allowPrePages: true,
        allowPreModelAuth: allowEarlier,
        allowPreAudit: allowEarlier,
        allowPreComputerCleanup: allowEarlier,
        allowPreMemberChats: allowEarlier && !memberChatTarget,
        allowPreTeamConversations: allowEarlier,
      };
      const status = await verifyRuntimeDatabase(prisma, options);
      if (status.problems.includes("runtime-not-prepared"))
        throw new Error("Runtime role preparation failed");
      let writers = "standard";
      let requireT3Writer = false;
      if (rollback) {
        const [schema] = await prisma.$queryRaw<
          Array<{
            present: boolean;
            teams: boolean;
            tools: boolean;
            controls: boolean;
            policy: boolean;
            wakeRevision: boolean;
          }>
        >`
          SELECT EXISTS (
            SELECT FROM pg_catalog.pg_attribute WHERE attrelid = 'public.computers'::pg_catalog.regclass
              AND attname = 'stopRequestedAt' AND NOT attisdropped
          ) AS present, EXISTS (
            SELECT FROM pg_catalog.pg_attribute WHERE attrelid = 'public.bots'::pg_catalog.regclass
              AND attname = 'teamRestricted' AND NOT attisdropped
          ) AS teams, EXISTS (
            SELECT FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.routines')
              AND attname = 'memberThreadId' AND NOT attisdropped
          ) AS tools, (
            SELECT count(*) = 5 FROM pg_catalog.pg_attribute
            WHERE attrelid = pg_catalog.to_regclass('public.t3_thread_bindings')
              AND attname IN ('controlSequence', 'appliedControlSequence', 'controlLeaseUntil',
                              'pendingSend', 'interruptedRunId')
              AND NOT attisdropped
          ) AS controls, (
            SELECT count(*) = 2 FROM pg_catalog.pg_attribute
            WHERE attrelid = pg_catalog.to_regclass('public.mcp_servers')
              AND attname IN ('t3PolicyFrom', 't3PolicyThrough') AND NOT attisdropped
          ) AS policy, EXISTS (
            SELECT FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.runs')
              AND attname = 't3WakeServerRevision' AND NOT attisdropped
          ) AS "wakeRevision"`;
        // Planning can detect pending work before the final recovery migration commits.
        // Only admit a target once all columns used by this writer are present.
        if (t3Target && (!schema?.controls || !schema.policy || !schema.wakeRevision))
          throw new Error("T3 control migrations are missing");
        if (schema?.controls && !t3Target && (await requiresT3ControlRecovery(prisma))) {
          if (!plan) throw new Error("T3 controls require a compatible rollback target");
          requireT3Writer = true;
        }
        // Earlier readers expose all shared bots to the whole Space and use the
        // original creator's live instructions, even when row policies are active.
        if (schema?.teams && !teamTarget && (await requiresTeamAccess(prisma))) {
          if (!plan) throw new Error("Team access requires a compatible rollback target");
          writers = "shared-chat";
        }
        if (schema?.present && (await hasUnconfirmedComputerStops(prisma, schema.tools))) {
          throw new Error("Resolve unconfirmed computer stops before starting an older runtime");
        }
        // With no tenant policies, an old release can pass startup verification
        // while ignoring withdrawn member grants. The cached target is unknown.
        if (
          !memberChatTarget &&
          !status.connectionEnforced &&
          status.memberChatPolicies !== "not installed"
        ) {
          const [chats] = await runAsSystem(
            "check retained private chats before rollback",
            () =>
              prisma.$queryRaw<Array<{ present: boolean }>>`
              SELECT EXISTS (SELECT FROM public.threads
                WHERE "memberBotId" IS NOT NULL OR "retiredMemberBotId" IS NOT NULL) AS present`,
          );
          if (chats?.present) {
            if (!plan) throw new Error("Private chats require a compatible rollback target");
            writers = "shared-chat";
          }
        }
        if (requireT3Writer) writers = "t3-control";
        // A previous scheduler interprets a private routine as an ordinary bot routine.
        // Even without row policies, both returning writers must understand these rows.
        if (schema?.tools && !toolsTarget) {
          // PostgreSQL resolves every referenced table before evaluating the OR branches.
          const cleanup = status.tables.some(
            (table) => table.model === "ComputerAllocationCleanup",
          );
          const [tools] = await runAsSystem(
            "check for private tools before rollback",
            () => prisma.$queryRaw<Array<{ present: boolean }>>`
              SELECT EXISTS (SELECT FROM public.routines WHERE "memberThreadId" IS NOT NULL)
                OR EXISTS (SELECT FROM public.taught_skills WHERE "memberThreadId" IS NOT NULL)
                OR ${cleanup ? Prisma.sql`EXISTS (SELECT FROM public.computer_allocation_cleanups)` : false}
                OR EXISTS (SELECT FROM public.computers WHERE scope = 'member') AS present`,
          );
          if (tools?.present) {
            if (!plan) throw new Error("Private tools require a compatible rollback target");
            writers = "member-tools";
          }
        }
      }
      const realtimeUrl = process.env.REALTIME_DATABASE_URL?.trim();
      if (realtimeUrl && realtimeUrl !== urls.url)
        await verifyRealtimeDatabase(realtimeUrl, status.connectionEnforced, true, options);
      if (plan) {
        process.stdout.write(`rollback-writers=${writers}\n`);
        return;
      }
      process.stdout.write(
        status.connectionEnforced
          ? "Runtime database validation: row-level isolation verified.\n"
          : "Runtime database validation: role and system key ready; row-level isolation is not enabled.\n",
      );
      return;
    }
    print(await describeRowSecurityPolicies(prisma));
  } finally {
    try {
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  }
}

const commandHints = new Map([
  ["T3 control migrations are missing", "T3 control migrations are missing."],
  [
    "T3 controls require a compatible rollback target",
    "T3 controls require a compatible rollback target. Run db:row-security verify --t3-control-rollback with both target writers.",
  ],
  [
    "Private tools require a compatible rollback target",
    "Run db:row-security verify --member-tools-rollback on both target writers before manual recovery.",
  ],
  [
    "Team access requires a compatible rollback target",
    "Team access requires a compatible rollback target. Run db:row-security verify --shared-chat-rollback with the target release before manual recovery.",
  ],
  [
    "Private chats require a compatible rollback target",
    "Private chats require a compatible rollback target. Run db:row-security verify --member-chat-rollback with the target release before manual recovery.",
  ],
  [
    "Resolve unconfirmed computer stops before starting an older runtime",
    "Resolve unconfirmed computer stops before starting an older runtime.",
  ],
  [
    "Database policy commit outcome is uncertain; policies may have committed",
    "Database policy commit outcome is uncertain; policies may have committed. Run db:row-security status before retrying.",
  ],
  [
    "Database policies were committed, but runtime verification failed",
    "Database policies were committed, but runtime verification failed. The policy installation was not rolled back.",
  ],
  [
    "Database policies were committed, but the administrator connection did not close cleanly",
    "Database policies were committed, but the administrator connection did not close cleanly. The policy installation was not rolled back.",
  ],
  [
    "Use db:row-security status, db:row-security verify or db:row-security apply",
    "Use db:row-security status, db:row-security verify or db:row-security apply.",
  ],
]);

main().catch((error: unknown) => {
  let hint: string | undefined;
  try {
    if (error instanceof Error && !("code" in error)) hint = commandHints.get(error.message);
  } catch {
    // Unknown errors retain the same redaction as other administration commands.
  }
  process.stderr.write(hint ? `${hint}\n` : formatDatabasePreparationFailure(error));
  process.exitCode = 1;
});
