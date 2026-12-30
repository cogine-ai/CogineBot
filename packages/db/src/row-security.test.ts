import { describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import {
  asSystem,
  currentDbContext,
  databaseCredentials,
  rlsBypassKey,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
  withRowLevelSecurity,
} from "./row-security.js";

describe("trusted database scopes (pure unit contracts)", () => {
  it("preserves synchronous SDK extension chains and method return values", async () => {
    const { prisma, pool } = createDb("postgres://unused:unused@127.0.0.1:1/unused", {
      rowSecurity: true,
    });
    try {
      const client = asSystem(prisma, "synchronous fixture").$extends({
        client: {
          scope() {
            return currentDbContext();
          },
          identity<T>(value: T): T {
            return value;
          },
          fail() {
            throw new Error("sync failure");
          },
        },
      });
      expect(client.scope()).toEqual({ kind: "system", reason: "synchronous fixture" });
      expect(client.identity(42)).toBe(42);
      expect(() => client.fail()).toThrow("sync failure");
      expect(currentDbContext()).toBeUndefined();
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it("defers SDK queries until awaited and keeps their system context inside a tenant", async () => {
    const { prisma, pool } = createDb("postgres://unused:unused@127.0.0.1:1/unused");
    const scopes: ReturnType<typeof currentDbContext>[] = [];
    try {
      const client = asSystem(
        withRowLevelSecurity(prisma, "offline-test-key"),
        "lazy SDK fixture",
      ).$extends({
        query: {
          async $allOperations() {
            scopes.push(currentDbContext());
            return [];
          },
        },
      });
      const pending = client.thread.findMany();
      expect(scopes).toEqual([]);
      await runAsTenant({ spaceId: "space-a", userId: "user-a" }, async () => {
        expect(await pending).toEqual([]);
        expect(scopes).toEqual([{ kind: "system", reason: "lazy SDK fixture" }]);
        expect(currentDbContext()).toEqual({
          kind: "tenant",
          spaceId: "space-a",
          userId: "user-a",
        });
      });
      expect(currentDbContext()).toBeUndefined();
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it("preserves native promise catch and finally binding plus plain synchronous values", async () => {
    const failure = new Error("native failure");
    const scopes: ReturnType<typeof currentDbContext>[] = [];
    const raw = {
      marker: "native marker",
      details: { count: 3 },
      read() {
        return this.marker;
      },
      reject() {
        return Promise.reject(failure);
      },
    };
    const client = asSystem(raw, "native fixture");
    expect(client.read()).toBe("native marker");
    expect(client.details).toEqual({ count: 3 });
    expect(client.details.count).toBe(3);
    await runAsTenant({ spaceId: "space-a", userId: "user-a" }, async () => {
      const pending = client
        .reject()
        .catch((error) => {
          expect(error).toBe(failure);
          scopes.push(currentDbContext());
          return 42;
        })
        .finally(() => {
          scopes.push(currentDbContext());
        });
      expect(pending).toBeInstanceOf(Promise);
      expect(await pending).toBe(42);
      expect(currentDbContext()).toEqual({ kind: "tenant", spaceId: "space-a", userId: "user-a" });
    });
    expect(scopes).toEqual([
      { kind: "system", reason: "native fixture" },
      { kind: "system", reason: "native fixture" },
    ]);
    expect(currentDbContext()).toBeUndefined();
  });

  it("awaits a lazy operation inside its scope and restores the parent after a failed bypass", async () => {
    const lazy = {
      // biome-ignore lint/suspicious/noThenProperty: Database operations are intentionally lazy thenables.
      then(resolve: (value: unknown) => void) {
        resolve(currentDbContext());
      },
    } as unknown as PromiseLike<ReturnType<typeof currentDbContext>>;
    await runAsTenant({ spaceId: "space-a", userId: "user-a" }, async () => {
      expect(await runAsSystem("lazy fixture lookup", () => lazy)).toEqual({
        kind: "system",
        reason: "lazy fixture lookup",
      });
      await expect(
        runAsSystem("failed fixture lookup", () => {
          throw new Error("failure");
        }),
      ).rejects.toThrow("failure");
      expect(currentDbContext()).toEqual({ kind: "tenant", spaceId: "space-a", userId: "user-a" });
    });
    expect(currentDbContext()).toBeUndefined();
  });

  it("rejects unbound raw clients passed to runAsSystemInTransaction", async () => {
    let called = false;
    await expect(
      runAsSystemInTransaction(
        {
          $queryRaw: (async () => {
            called = true;
            return [];
          }) as never,
        },
        "unknown raw client",
        async () => undefined,
      ),
    ).rejects.toThrow("context-aware interactive transaction");
    expect(called).toBe(false);
  });
});

describe("rlsBypassKey", () => {
  it("follows the password pg logs in with", () => {
    const key = rlsBypassKey("postgres://app:secret@db/coginebot");
    expect(key).toBe("e3ab53f78a8d87ee6f8476b690739dd5823af9545de951578b0c157049ce1cab");
    expect(rlsBypassKey("postgres://app@db/coginebot?password=secret")).toBe(key);
    expect(rlsBypassKey("postgres://app:other@db/coginebot?password=secret")).toBe(key);
    expect(rlsBypassKey("postgres://app:secret@db/coginebot?password=")).toBe(key);
    expect(rlsBypassKey("postgres://app:s%cret@db/coginebot")).toMatch(/^[0-9a-f]{64}$/);
    expect(rlsBypassKey("postgres://app:secret@db/coginebot?password=other")).not.toBe(key);
    expect(rlsBypassKey("postgres://app:wrong@db/coginebot?password=wrong&password=secret")).toBe(
      key,
    );
    expect(rlsBypassKey("postgres://app:secret@db/coginebot?password=secret&password=")).toBe(key);
  });

  it("uses the last credential query value and then falls back to URL userinfo", () => {
    expect(
      databaseCredentials(
        "postgres://url-user:url-password@db/coginebot?user=first&user=last&password=first&password=last",
      ),
    ).toEqual({ user: "last", password: "last" });
    expect(
      databaseCredentials(
        "postgres://url-user:url-password@db/coginebot?user=first&user=&password=first&password=",
      ),
    ).toEqual({ user: "url-user", password: "url-password" });
  });

  it("is empty without a password", () => {
    expect(rlsBypassKey("postgres://app@db/coginebot")).toBe("");
    expect(rlsBypassKey("not a url")).toBe("");
  });
});
