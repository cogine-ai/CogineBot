import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { PostgreSqlContainer } from "@testcontainers/postgresql";

export async function startHarnessDatabase(
  e2e: boolean,
  ci: boolean,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  if (e2e && !ci) {
    const mode = env.E2E_POSTGRES ?? "auto";
    if (mode !== "auto" && mode !== "local" && mode !== "container") {
      throw new Error("E2E_POSTGRES must be auto, local, or container");
    }
    if (mode !== "container") {
      const local = await startLocalDatabase(localAdminUrl(env.E2E_POSTGRES_URL));
      if (local) return { ...local, container: undefined };
      if (mode === "local") throw new Error("No usable local PostgreSQL for E2E");
    }
  }

  signal?.throwIfAborted();
  const container = await new PostgreSqlContainer("postgres:16-alpine")
    .withPassword(randomBytes(16).toString("hex"))
    .withTmpFs({ "/var/lib/postgresql/data": "rw,size=2g" })
    .withCommand([
      "postgres",
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      "full_page_writes=off",
      "-c",
      "checkpoint_timeout=1h",
      "-c",
      "max_connections=400",
      "-c",
      "shared_buffers=256MB",
    ])
    .start();
  const migrationUrl = container.getConnectionUri();
  const runtimeUrl = new URL(migrationUrl);
  if (e2e) {
    runtimeUrl.username = "coginebot_test_runtime";
    runtimeUrl.password = randomBytes(24).toString("hex");
  }
  return {
    name: container.getDatabase(),
    migrationUrl,
    runtimeUrl: e2e ? runtimeUrl.href : migrationUrl,
    container,
    stop: () => container.stop().catch(() => undefined),
  };
}

function localAdminUrl(configured: string | undefined): URL {
  try {
    const url = new URL(configured ?? "postgresql://127.0.0.1:5432/postgres");
    if (configured === undefined) url.username = encodeURIComponent(userInfo().username);
    // Prevent pg URL options from overriding the checked host or database.
    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      ["127.0.0.1", "[::1]"].includes(url.hostname) &&
      url.username &&
      /^\/[^/]+$/.test(url.pathname) &&
      !url.search &&
      !url.hash
    ) {
      return url;
    }
  } catch {
    // URL parse errors can include the input and its credentials.
  }
  throw new Error(
    "E2E_POSTGRES_URL must name a PostgreSQL login and database on a loopback address",
  );
}

async function startLocalDatabase(adminUrl: URL) {
  const { createPool, RUNTIME_ROLE, scramSha256Verifier } = await import("@rakazo/db");
  const pool = createPool(adminUrl.href, { poolMax: 1 });
  const ready = await pool
    .query<{ usable: boolean }>(`SELECT
      current_setting('server_version_num')::int >= 160000
      AND current_setting('transaction_read_only') = 'off'
      AND (rolsuper OR (rolcreatedb AND rolcreaterole)) AS usable
      FROM pg_catalog.pg_roles WHERE rolname = current_user`)
    .then(({ rows }) => rows[0]?.usable === true)
    .catch(() => false);
  if (!ready) {
    await pool.end();
    return undefined;
  }

  const name = `rakazo_e2e_${randomBytes(16).toString("hex")}`;
  const migrationUrl = new URL(adminUrl);
  migrationUrl.pathname = `/${name}`;
  const runtimeUrl = new URL(migrationUrl);
  runtimeUrl.password = randomBytes(24).toString("hex");
  let created = false;
  let runtimeRole: string | undefined;
  const stop = async () => {
    try {
      if (created) await pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      if (runtimeRole) await pool.query(`DROP ROLE "${runtimeRole}"`);
    } catch {
      throw new Error("Could not clean up the local E2E database or runtime role");
    } finally {
      await pool.end();
    }
  };

  try {
    await pool.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    const { rows } = await pool.query<{ oid: number }>(
      "SELECT oid FROM pg_catalog.pg_database WHERE datname = $1",
      [name],
    );
    const oid = rows[0]?.oid;
    if (!Number.isInteger(oid)) throw new Error("Missing E2E database OID");
    const role = `${RUNTIME_ROLE}_${oid}`;
    runtimeUrl.username = role;
    // Use the new database's grant role as its runtime login. Provisioning
    // grants it access only in this database and leaves its credentials alone.
    await pool.query(
      `CREATE ROLE "${role}" LOGIN PASSWORD '${scramSha256Verifier(runtimeUrl.password)}'`,
    );
    runtimeRole = role;
    await pool.query(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
    await pool.query(`GRANT CONNECT ON DATABASE "${name}" TO "${role}"`);
    return { name, migrationUrl: migrationUrl.href, runtimeUrl: runtimeUrl.href, stop };
  } catch {
    await stop();
    // Never fall back to Docker after beginning to create local resources.
    throw new Error("Could not create an isolated local E2E database and runtime role");
  }
}
