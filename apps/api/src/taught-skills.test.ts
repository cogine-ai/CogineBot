import { expect, it, vi } from "vitest";
import { createTaughtSkillsService, type TaughtSkillsDeps } from "./taught-skills.js";

const actor = {
  spaceId: "space",
  userId: "owner",
  email: "owner@example.test",
  isDeploymentOwner: false,
};
function fixture() {
  const computer = {
    spaceId: actor.spaceId,
    userId: actor.userId,
    id: "computer",
    kind: "docker",
    providerRef: "container",
    homeKey: "bot",
    state: "running",
    controlLeaseId: "lease",
    controlBotId: "bot",
    controlHolder: "user",
    controlLeaseExpiresAt: new Date(Date.now() + 60_000),
  };
  const create = vi.fn().mockRejectedValue(new Error("recording insert"));
  const connectScreen = vi.fn();
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const setScreenControl = vi.fn();
  const finalizeComputerControlRelease = vi.fn();
  const findRecording = vi.fn().mockResolvedValue(null);
  const db = {
    bot: {
      findFirst: async () => ({ id: "bot", computer }),
      findUnique: async () => ({ id: "bot", computer }),
    },
    taughtSkill: { findFirst: findRecording, create },
    computer: { updateMany },
    run: { updateManyAndReturn: vi.fn().mockResolvedValue([]) },
    event: { deleteMany: vi.fn() },
    computerExecutionLease: { updateMany: vi.fn() },
    $executeRaw: vi.fn(),
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
  };
  const service = createTaughtSkillsService({
    prisma: db,
    sandbox: { connectScreen, setScreenControl },
    events: { finalizeComputerControlRelease },
    jobs: { enqueue: vi.fn(), cancel: vi.fn() },
  } as unknown as TaughtSkillsDeps);
  return {
    create,
    connectScreen,
    updateMany,
    setScreenControl,
    finalizeComputerControlRelease,
    findRecording,
    cancelRuns: db.run.updateManyAndReturn,
    expireLeases: db.computerExecutionLease.updateMany,
    clearProgress: db.event.deleteMany,
    start: () => service.start(actor, "bot", "Demo"),
  };
}

it("verifies the current control screen before recording any coordinates", async () => {
  const f = fixture();
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => {
    ready = resolve;
  });
  f.connectScreen.mockImplementation(async () => {
    await pending;
    return { url: "/screen", close: async () => {} };
  });
  const start = f.start();
  await vi.waitFor(() =>
    expect(f.connectScreen).toHaveBeenCalledWith(
      expect.objectContaining({ id: "container" }),
      expect.objectContaining({ controlToken: "lease", interactive: true, fixedGeometry: true }),
      expect.objectContaining({ botId: "bot", spaceId: "space" }),
    ),
  );
  expect(f.create).not.toHaveBeenCalled();
  expect(f.cancelRuns).not.toHaveBeenCalled();
  ready();
  await expect(start).rejects.toThrow("recording insert");
  expect(f.cancelRuns).toHaveBeenCalledOnce();
  expect(f.create).toHaveBeenCalledOnce();
});

it("does not start teaching when geometry verification fails", async () => {
  const f = fixture();
  f.connectScreen.mockResolvedValue({ url: null, close: async () => {} });
  await expect(f.start()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.cancelRuns).not.toHaveBeenCalled();
  expect(f.expireLeases).not.toHaveBeenCalled();
  expect(f.clearProgress).not.toHaveBeenCalled();
  expect(f.finalizeComputerControlRelease).toHaveBeenCalledWith(
    expect.objectContaining({ leaseId: "lease" }),
  );
});

it("checks control again if the lease changes during display preparation", async () => {
  const f = fixture();
  f.connectScreen.mockImplementation(async () => {
    f.updateMany.mockResolvedValue({ count: 0 });
    return { url: "/screen", close: async () => {} };
  });
  await expect(f.start()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.finalizeComputerControlRelease).not.toHaveBeenCalled();
  expect(f.setScreenControl).toHaveBeenCalledWith(
    expect.anything(),
    false,
    expect.anything(),
    "lease",
  );
});

it("keeps control when a competing start already created the recording", async () => {
  const f = fixture();
  f.connectScreen.mockImplementation(async () => {
    f.findRecording.mockResolvedValue({ id: "other" });
    return { url: "/screen", close: async () => {} };
  });
  await expect(f.start()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.cancelRuns).not.toHaveBeenCalled();
  expect(f.setScreenControl).not.toHaveBeenCalled();
});
