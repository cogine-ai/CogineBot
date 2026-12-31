import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  urls: vi.fn(),
  create: vi.fn(),
  describe: vi.fn(),
  apply: vi.fn(),
  disconnect: vi.fn(),
  end: vi.fn(),
  queryRaw: vi.fn(),
  pendingStops: vi.fn(),
  requiresTeamAccess: vi.fn(),
  requiresT3ControlRecovery: vi.fn(),
  verify: vi.fn(),
}));

vi.mock("@rakazo/core/node/load-root-env", () => ({ loadRootEnv: mocks.load }));
vi.mock("@rakazo/db", () => ({
  databaseUrls: mocks.urls,
  createDb: mocks.create,
  describeRowSecurityPolicies: mocks.describe,
  applyRowSecurityPolicies: mocks.apply,
  hasUnconfirmedComputerStops: mocks.pendingStops,
  verifyRuntimeDatabase: mocks.verify,
  requiresTeamAccess: mocks.requiresTeamAccess,
  requiresT3ControlRecovery: mocks.requiresT3ControlRecovery,
  runAsSystem: (_reason: string, work: () => unknown) => work(),
}));

describe("row-security maintenance command", () => {
  const previousArgv = process.argv;
  const previousExitCode = process.exitCode;
  const ownerUrl = "postgres://fixture_owner:synthetic-owner@example.test/fixture";
  const runtimeUrl = "postgres://fixture_runtime:synthetic-runtime@example.test/fixture";
  const prisma = { $disconnect: mocks.disconnect, $queryRaw: mocks.queryRaw };
  const pool = { end: mocks.end };
  let stdout: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  const state = (verified = false) => ({
    expectedTables: 84,
    policyInstalled: verified,
    policyEnabled: verified,
    connectionEnforced: verified,
    deploymentEnforced: false as const,
    guardValid: true,
    legacyPolicyCount: 0,
    tables: [],
    problems: [],
  });
  const output = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.map((call: readonly unknown[]) => String(call[0])).join("");

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    process.argv = ["node", "row-security"];
    process.exitCode = undefined;
    mocks.urls.mockReturnValue({ migrationUrl: ownerUrl, url: runtimeUrl, separate: true });
    mocks.pendingStops.mockResolvedValue(false);
    mocks.create.mockReturnValue({ prisma, pool });
    mocks.describe.mockResolvedValue(state());
    mocks.verify.mockResolvedValue(state(true));
    mocks.apply.mockResolvedValue(state(true));
    mocks.disconnect.mockResolvedValue(undefined);
    mocks.end.mockResolvedValue(undefined);
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    process.argv = previousArgv;
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  async function run(...args: string[]) {
    process.argv.push(...args);
    await import("./row-security.js");
    await vi.waitFor(() =>
      expect(stdout.mock.calls.length + stderr.mock.calls.length).toBeGreaterThan(0),
    );
  }

  it("defaults to a read-only current-connection inspection", async () => {
    await run();
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(runtimeUrl, {
      poolMax: 1,
      rowSecurity: true,
    });
    expect(mocks.describe).toHaveBeenCalledExactlyOnceWith(prisma);
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(output(stdout)).toContain("Row-level isolation: not verified");
    expect(output(stdout)).toContain("Deployment isolation: not verified.");
    expect(output(stderr)).toBe("");
  });

  it("applies only when explicitly requested and still distinguishes deployment proof", async () => {
    await run("apply");
    expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(ownerUrl, runtimeUrl);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(output(stdout)).toContain("verified for this connection");
    expect(output(stdout)).toContain("Deployment isolation: not verified.");
  });

  it.each([["unknown"], ["status", "extra"], ["apply", "extra"]])(
    "rejects unsupported arguments before opening either database",
    async (...args) => {
      await run(...args);
      expect(mocks.urls).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.apply).not.toHaveBeenCalled();
      expect(output(stderr)).toContain("db:row-security status");
      expect(process.exitCode).toBe(1);
    },
  );

  it("blocks an older runtime while the database contains unconfirmed computer stops", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ present: true, tools: false }]);
    mocks.pendingStops.mockResolvedValue(true);
    await run("verify", "--computer-rollback");
    expect(mocks.pendingStops).toHaveBeenCalledWith(prisma, false);
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("Resolve unconfirmed computer stops");
    expect(mocks.disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    ["--computer-rollback", true],
    ["--member-chat-rollback", true],
    ["--team-access-rollback", false],
  ] as const)(
    "protects restricted bots even with row policies during %s",
    async (flag, blocked) => {
      mocks.queryRaw.mockResolvedValueOnce([{ present: true, teams: true }]);
      mocks.requiresTeamAccess.mockResolvedValue(true);
      await run("verify", flag);
      expect(process.exitCode).toBe(blocked ? 1 : undefined);
      if (blocked) expect(output(stderr)).toContain("--shared-chat-rollback");
    },
  );

  it.each([
    [false, false, "standard"],
    [true, false, "shared-chat"],
    [false, true, "shared-chat"],
  ] as const)(
    "plans rollback for team access=%s and retained private chats=%s",
    async (team, chats, writers) => {
      mocks.verify.mockResolvedValue({ ...state(), memberChatPolicies: "unverified" });
      mocks.requiresTeamAccess.mockResolvedValue(team);
      mocks.queryRaw
        .mockResolvedValueOnce([{ present: true, teams: true }])
        .mockResolvedValueOnce([{ present: chats }]);
      await run("verify", "--plan-rollback");
      expect(output(stdout)).toBe(`rollback-writers=${writers}\n`);
    },
  );

  it.each([
    "--plan-rollback",
    "--shared-chat-rollback",
    "--t3-control-rollback",
    "--member-tools-rollback",
  ])(
    "requires private-tool writers for retained member data without row policies (%s)",
    async (flag) => {
      mocks.verify.mockResolvedValue({ ...state(), memberChatPolicies: "unverified" });
      mocks.requiresT3ControlRecovery.mockResolvedValue(flag === "--plan-rollback");
      mocks.queryRaw
        .mockResolvedValueOnce([
          {
            present: true,
            teams: true,
            tools: true,
            controls: true,
            policy: true,
            wakeRevision: true,
          },
        ])
        .mockResolvedValue([{ present: true }]);
      await run("verify", flag);
      expect(mocks.pendingStops).toHaveBeenCalledWith(prisma, true);
      if (flag === "--plan-rollback")
        expect(output(stdout)).toBe("rollback-writers=member-tools\n");
      else if (flag !== "--member-tools-rollback")
        expect(output(stderr)).toContain("--member-tools-rollback");
      else expect(output(stdout)).toContain("Runtime database validation");
    },
  );

  it.each([
    { controls: true, required: true, team: false, writers: "t3-control" },
    { controls: true, required: true, team: true, writers: "t3-control" },
    { controls: true, required: false, team: true, writers: "shared-chat" },
    { controls: true, required: false, team: false, writers: "standard" },
    { controls: false, required: false, team: false, writers: "standard" },
  ])(
    "plans $writers rollback with T3 recovery=$required and team access=$team",
    async ({ controls, required, team, writers }) => {
      mocks.queryRaw.mockResolvedValueOnce([{ present: false, teams: true, controls }]);
      mocks.requiresTeamAccess.mockResolvedValue(team);
      mocks.requiresT3ControlRecovery.mockResolvedValue(required);
      await run("verify", "--plan-rollback");
      expect(output(stdout)).toBe(`rollback-writers=${writers}\n`);
      expect(mocks.requiresT3ControlRecovery).toHaveBeenCalledTimes(controls ? 1 : 0);
    },
  );

  it.each([
    { controls: true, policy: true, wakeRevision: true },
    { controls: true, policy: true, wakeRevision: false },
    { controls: true, policy: false, wakeRevision: true },
    { controls: false, policy: true, wakeRevision: true },
    { controls: false, policy: false, wakeRevision: false },
  ])(
    "requires all T3 migrations before admitting a writer (controls=$controls, policy=$policy, wakeRevision=$wakeRevision)",
    async ({ controls, policy, wakeRevision }) => {
      mocks.queryRaw
        .mockResolvedValueOnce([{ present: true, teams: true, controls, policy, wakeRevision }])
        .mockResolvedValueOnce([{ pending: false }]);
      await run("verify", "--t3-control-rollback");
      expect(process.exitCode).toBe(controls && policy && wakeRevision ? undefined : 1);
      expect(mocks.verify).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          allowPreMemberChats: false,
          allowPreTeamConversations: false,
        }),
      );
      if (!controls || !policy || !wakeRevision)
        expect(output(stderr)).toContain("T3 control migrations are missing");
    },
  );

  it("never treats shared chat alone as proof of T3 control recovery", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ present: false, teams: true, controls: true }]);
    mocks.requiresT3ControlRecovery.mockResolvedValue(true);
    await run("verify", "--shared-chat-rollback");
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("--t3-control-rollback");
  });

  it("requires the cached shared-chat writer's current policies and settled computers", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ present: true, teams: true }]);
    mocks.pendingStops.mockResolvedValue(true);
    await run("verify", "--shared-chat-rollback");
    expect(mocks.verify).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        allowPreMemberChats: false,
        allowPreTeamConversations: false,
      }),
    );
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("Resolve unconfirmed computer stops");
  });

  it("allows verification before the computer stop migration", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ present: false }]);
    await run("verify", "--computer-rollback");
    expect(process.exitCode).toBeUndefined();
    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    expect(mocks.pendingStops).not.toHaveBeenCalled();
    expect(mocks.verify).toHaveBeenCalledWith(prisma, {
      allowPrePages: true,
      allowPreModelAuth: true,
      allowPreAudit: true,
      allowPreComputerCleanup: true,
      allowPreMemberChats: true,
      allowPreTeamConversations: true,
    });
  });

  it.each([
    ["not installed", false, "--computer-rollback", false],
    ["unverified", false, "--computer-rollback", false],
    ["unverified", true, "--computer-rollback", true],
    ["unverified", true, "--member-chat-rollback", false],
  ] as const)(
    "checks %s member data (retained=%s) for %s",
    async (memberChatPolicies, present, flag, blocked) => {
      mocks.verify.mockResolvedValue({ ...state(), memberChatPolicies });
      mocks.queryRaw
        .mockResolvedValueOnce([{ present: true }])
        .mockResolvedValueOnce([{ present }]);
      await run("verify", flag);
      expect(process.exitCode).toBe(blocked ? 1 : undefined);
      if (blocked) expect(output(stderr)).toContain("compatible rollback target");
      if (memberChatPolicies === "not installed") expect(mocks.queryRaw).toHaveBeenCalledOnce();
    },
  );

  it("requires the audit schema during regular runtime verification", async () => {
    await run("verify");
    expect(mocks.verify).toHaveBeenCalledExactlyOnceWith(prisma, {
      allowPrePages: true,
      allowPreModelAuth: false,
      allowPreAudit: false,
      allowPreComputerCleanup: false,
      allowPreMemberChats: false,
      allowPreTeamConversations: false,
    });
  });

  it("closes the runtime client and pool and redacts a failed inspection", async () => {
    mocks.describe.mockRejectedValue(
      new Error(`Synthetic driver failure at ${runtimeUrl}`, {
        cause: new Error("synthetic-secret-cause"),
      }),
    );
    await run("status");
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("Database preparation failed");
    expect(output(stderr)).not.toContain("synthetic-runtime");
    expect(output(stderr)).not.toContain("synthetic-secret-cause");
    expect(output(stderr)).not.toContain("postgres:");
  });

  it("still closes the pool if client disconnection fails", async () => {
    mocks.disconnect.mockRejectedValue(new Error(`Synthetic close failure at ${runtimeUrl}`));
    await run("status");
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(output(stderr)).not.toContain("postgres:");
  });

  it("redacts a throwing error message getter without failing its error handler", async () => {
    const failure = Object.defineProperty(new Error("synthetic"), "message", {
      get() {
        throw new Error(`Synthetic getter failure at ${runtimeUrl}`);
      },
    });
    mocks.describe.mockRejectedValue(failure);
    await run("status");
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toBe(
      "Database preparation failed. Check the administrator connection, runtime role grants, and credential configuration.\n",
    );
    expect(output(stdout)).toBe("");
  });

  it("reports a committed installation without exposing the failed probe's cause", async () => {
    mocks.apply.mockRejectedValue(
      new Error("Database policies were committed, but runtime verification failed", {
        cause: new Error(`Synthetic authentication failure at ${runtimeUrl}`),
      }),
    );
    await run("apply");
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("were committed");
    expect(output(stderr)).toContain("not rolled back");
    expect(output(stderr)).not.toContain("synthetic-runtime");
    expect(output(stderr)).not.toContain("postgres:");
  });

  it("distinguishes administrator cleanup failure from runtime verification and redacts its cause", async () => {
    mocks.apply.mockRejectedValue(
      new Error(
        "Database policies were committed, but the administrator connection did not close cleanly",
        { cause: new Error(`Synthetic administrator close failure at ${ownerUrl}`) },
      ),
    );
    await run("apply");
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("administrator connection did not close cleanly");
    expect(output(stderr)).toContain("not rolled back");
    expect(output(stderr)).not.toContain("runtime verification failed");
    expect(output(stderr)).not.toContain("uncertain");
    expect(output(stderr)).not.toContain("synthetic-owner");
    expect(output(stderr)).not.toContain("postgres:");
    expect(output(stdout)).toBe("");
  });

  it("reports an uncertain commit without implying rollback or exposing its cause", async () => {
    mocks.apply.mockRejectedValue(
      new Error("Database policy commit outcome is uncertain; policies may have committed", {
        cause: new Error(`Synthetic lost acknowledgement at ${runtimeUrl}`),
      }),
    );
    await run("apply");
    expect(process.exitCode).toBe(1);
    expect(output(stderr)).toContain("outcome is uncertain");
    expect(output(stderr)).toContain("may have committed");
    expect(output(stderr)).toContain("Run db:row-security status before retrying");
    expect(output(stderr)).not.toContain("were committed");
    expect(output(stderr)).not.toContain("rolled back");
    expect(output(stderr)).not.toContain("postgres:");
    expect(output(stdout)).toBe("");
  });

  it("does not promote fully enabled tables when their policies are not verified", async () => {
    mocks.describe.mockResolvedValue({
      ...state(),
      policyEnabled: true,
      tables: [{ table: "memory_documents", enabled: true, problems: ["policy-mismatch"] }],
      problems: ["unexpected-policy"],
    });
    await run("status");
    expect(output(stdout)).toContain("Row-level isolation: not verified");
    expect(output(stdout)).toContain("unexpected-policy");
    expect(output(stdout)).toContain("memory_documents:policy-mismatch");
    expect(output(stdout)).toContain("Deployment isolation: not verified.");
  });
});
