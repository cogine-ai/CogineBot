import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { startHarnessDatabase } from "./harness-database.js";

const { startContainer } = vi.hoisted(() => ({
  startContainer: vi.fn().mockRejectedValue(new Error("container start intercepted")),
}));

vi.mock("@testcontainers/postgresql", () => ({
  PostgreSqlContainer: class {
    withPassword() {
      return this;
    }
    withTmpFs() {
      return this;
    }
    withCommand() {
      return this;
    }
    start = startContainer;
  },
}));

describe("harness PostgreSQL selection", () => {
  it("falls back to the container when loopback does not speak PostgreSQL", async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const env = { E2E_POSTGRES_URL: `postgresql://test@127.0.0.1:${port}/postgres` };
      startContainer.mockClear();
      await expect(startHarnessDatabase(true, false, env)).rejects.toThrow(
        "container start intercepted",
      );
      expect(startContainer).toHaveBeenCalledOnce();

      startContainer.mockClear();
      await expect(
        startHarnessDatabase(true, false, { ...env, E2E_POSTGRES: "local" }),
      ).rejects.toThrow("No usable local PostgreSQL for E2E");
      expect(startContainer).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    { e2e: true, ci: true, mode: "local" },
    { e2e: false, ci: false, mode: "local" },
    { e2e: true, ci: false, mode: "container" },
  ])("skips local PostgreSQL with e2e=$e2e, ci=$ci, mode=$mode", async ({ e2e, ci, mode }) => {
    await expect(
      startHarnessDatabase(e2e, ci, { E2E_POSTGRES: mode, E2E_POSTGRES_URL: "invalid" }),
    ).rejects.toThrow("container start intercepted");
  });

  it("rejects a connection that can override the loopback host", async () => {
    startContainer.mockClear();
    await expect(
      startHarnessDatabase(true, false, {
        E2E_POSTGRES_URL: "postgresql://test@127.0.0.1/postgres?host=db.example.test",
      }),
    ).rejects.toThrow(
      "E2E_POSTGRES_URL must name a PostgreSQL login and database on a loopback address",
    );
    expect(startContainer).not.toHaveBeenCalled();
  });
});
