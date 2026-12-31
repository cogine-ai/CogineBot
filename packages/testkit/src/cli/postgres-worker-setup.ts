import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createPool } from "@rakazo/db";
import { afterAll, expect } from "vitest";

const env = process.env;
const adminUrl = env.HARNESS_PG_ADMIN_URL;
const baseUrl = env.HARNESS_PG_BASE_URL;
const reportDataDir = env.HARNESS_REPORT_DATA_DIR;

const REMAINING_LIFECYCLE_SUITE =
  "packages/adapters/src/native-connectors/remaining-lifecycle.postgres.test.ts";
const DATABASE_RESTORE_SUITE = "packages/testkit/src/database-restore.postgres.test.ts";
const DUAL_DEPLOYMENT_SUITE = "apps/api/src/deployment-transfer.postgres.test.ts";
const COMPLETE_ROW_POLICY_SUITES = new Set([
  "apps/api/src/row-security-policies.postgres.test.ts",
  "apps/api/src/control-plane-metadata.postgres.test.ts",
  DATABASE_RESTORE_SUITE,
  "packages/testkit/src/private-pages-migration.postgres.test.ts",
  "packages/testkit/src/pages.postgres.test.ts",
  "packages/testkit/src/page-transfer.postgres.test.ts",
  "apps/api/src/page-shares.postgres.test.ts",
  "packages/testkit/src/page-deletion.postgres.test.ts",
  "packages/adapters/src/service-startup.postgres.test.ts",
  "apps/api/src/health-app.postgres.test.ts",
]);

if (adminUrl && baseUrl && reportDataDir) {
  const workerState = (globalThis as { __vitest_worker__?: { filepath?: string } })
    .__vitest_worker__;
  const rawTestPath = workerState?.filepath ?? expect.getState().testPath ?? "";
  const relSuite = rawTestPath
    ? path.relative(process.cwd(), rawTestPath).split(path.sep).join("/")
    : "";
  const workerId = Number(env.VITEST_POOL_ID ?? "1");
  const templateCount = Number(env.HARNESS_PG_TEMPLATE_COUNT ?? "1");
  const templateSlot = ((Math.max(1, workerId) - 1) % Math.max(1, templateCount)) + 1;
  const templateDb = `template_w${templateSlot}`;
  // Preserve `integration_<digits>` naming expected by isolated RLS/restore/lifecycle safety guards.
  const uniqueNum = templateSlot * 1_000_000_000 + (randomBytes(4).readUInt32BE(0) % 1_000_000_000);
  const database = `integration_${uniqueNum}`;
  const peerDatabase = `${database}_transfer_peer`;
  const dualDeployment = relSuite === DUAL_DEPLOYMENT_SUITE;
  const completeRowPolicies = COMPLETE_ROW_POLICY_SUITES.has(relSuite);

  const suiteDataDir = path.join(reportDataDir, database);
  mkdirSync(suiteDataDir, { recursive: true });

  const pool = createPool(adminUrl, { poolMax: 1 });
  let createdDatabase = false;
  let createdPeer = false;
  try {
    await pool.query(`CREATE DATABASE "${database}" TEMPLATE "${templateDb}"`);
    createdDatabase = true;
    if (dualDeployment) {
      await pool.query(`CREATE DATABASE "${peerDatabase}" TEMPLATE "${templateDb}"`);
      createdPeer = true;
    }
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }

  const suiteUrl = new URL(baseUrl);
  suiteUrl.pathname = `/${database}`;
  const peerUrl = new URL(baseUrl);
  peerUrl.pathname = `/${peerDatabase}`;

  env.DATA_DIR = suiteDataDir;
  env.DATABASE_URL = suiteUrl.toString();
  env.DATABASE_MIGRATION_URL = suiteUrl.toString();
  env.REALTIME_DATABASE_URL = suiteUrl.toString();
  env.VERIFY_ISOLATED_DATABASE = database;
  env.VERIFY_POSTGRES_CONTAINER_ID =
    relSuite === DATABASE_RESTORE_SUITE ? (env.HARNESS_POSTGRES_CONTAINER_ID ?? "") : "";
  env.DEPLOYMENT_TRANSFER_PEER_DATABASE_URL = dualDeployment ? peerUrl.toString() : "";
  env.VERIFY_NATIVE_REMAINING_LIFECYCLE =
    relSuite === REMAINING_LIFECYCLE_SUITE ? "harness_isolated" : "";
  env.VERIFY_NATIVE_REMAINING_LIFECYCLE_DATABASE =
    relSuite === REMAINING_LIFECYCLE_SUITE ? database : "";
  env.VERIFY_ROW_SECURITY_POLICIES = completeRowPolicies ? "harness_isolated" : "";
  env.VERIFY_ROW_SECURITY_POLICIES_DATABASE = completeRowPolicies ? database : "";
  env.OPENROUTER_API_KEY = "";
  env.MODEL_API_KEY = "";

  afterAll(async () => {
    try {
      // Avoid WITH (FORCE): terminating idle pg.Pool sockets from test files triggers
      // unhandled 57P01 socket errors in Vitest. Non-forced DROP reclaims disk space
      // whenever pools closed cleanly, and the ephemeral tmpfs container reclaims any remainder.
      if (createdPeer) {
        await pool.query(`DROP DATABASE IF EXISTS "${peerDatabase}"`).catch(() => undefined);
      }
      if (createdDatabase) {
        await pool.query(`DROP DATABASE IF EXISTS "${database}"`).catch(() => undefined);
      }
    } finally {
      await pool.end().catch(() => undefined);
    }
  });
}
