import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// This exercises an existing Compose deployment. Offline discovery must never probe it.
describe.runIf(process.env.VERIFY_COMPOSE_BACKUP === "1")("compose backup and restore", () => {
  it("dumps postgres and restores into a side database", () => {
    const id = randomUUID().replaceAll("-", "");
    const database = `rakazo_restore_${id}`;
    const stamp = `verify-${id}`;
    const folder = path.resolve("backups", stamp);
    const compose = [
      "compose",
      ...(existsSync(".env") ? ["--env-file", path.resolve(".env")] : []),
      "-f",
      path.resolve("infra/compose/docker-compose.yml"),
      "exec",
      "-T",
      "postgres",
    ];
    const psql = (name: string, input: string) =>
      execFileSync(
        "docker",
        [
          ...compose,
          "sh",
          "-c",
          'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"',
          "psql",
          name,
        ],
        { input, encoding: "utf8", timeout: 60_000 },
      );
    try {
      execFileSync(path.resolve("scripts/backup.sh"), [stamp], {
        timeout: 60_000,
        env: { ...process.env, RAKAZO_BACKUP_SKIP_HOMES: "1" },
      });
      const sql = readFileSync(path.join(folder, "rakazo.sql"), "utf8");
      expect(sql).toMatch(/CREATE TABLE|CREATE TABLE IF NOT EXISTS/i);
      expect(sql.toLowerCase()).toContain("bots");
      expect(sql).not.toMatch(/OPENROUTER_API_KEY|sk-or-v1-/);

      psql("postgres", `CREATE DATABASE ${database};`);
      try {
        psql(database, sql);
        expect(psql(database, "\\dt\n")).toMatch(/bots/);
      } finally {
        psql("postgres", `DROP DATABASE ${database};`);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 90_000);
});
