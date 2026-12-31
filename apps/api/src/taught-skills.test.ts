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
  const unpinTeachingGeometry = vi.fn().mockResolvedValue(undefined);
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
    sandbox: { connectScreen, setScreenControl, unpinTeachingGeometry },
    events: {},
    jobs: { enqueue: vi.fn(), cancel: vi.fn() },
  } as unknown as TaughtSkillsDeps);
  return {
    create,
    unpinTeachingGeometry,
    connectScreen,
    updateMany,
    setScreenControl,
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
      expect.objectContaining({
        controlToken: "lease",
        interactive: true,
        geometryPin: expect.any(String),
      }),
      expect.objectContaining({ botId: "bot", spaceId: "space" }),
    ),
  );
  expect(f.create).not.toHaveBeenCalled();
  expect(f.cancelRuns).not.toHaveBeenCalled();
  ready();
  await expect(start).rejects.toThrow("recording insert");
  expect(f.cancelRuns).toHaveBeenCalledOnce();
  expect(f.create).toHaveBeenCalledOnce();
  expect(f.unpinTeachingGeometry).toHaveBeenCalledWith(
    expect.objectContaining({ id: "container" }),
    { controlToken: "lease", geometryPin: f.connectScreen.mock.calls[0]?.[1].geometryPin },
    expect.anything(),
  );
});

it("does not start teaching when geometry verification fails", async () => {
  const f = fixture();
  f.connectScreen.mockResolvedValue({ url: null, close: async () => {} });
  await expect(f.start()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.cancelRuns).not.toHaveBeenCalled();
  expect(f.expireLeases).not.toHaveBeenCalled();
  expect(f.clearProgress).not.toHaveBeenCalled();
  expect(f.unpinTeachingGeometry).toHaveBeenCalledOnce();
  // The lease predates teaching. A failed start must not revoke that session.
  expect(f.setScreenControl).not.toHaveBeenCalled();
});

it("checks control again if the lease changes during display preparation", async () => {
  const f = fixture();
  f.connectScreen.mockImplementation(async () => {
    f.updateMany.mockResolvedValue({ count: 0 });
    return { url: "/screen", close: async () => {} };
  });
  await expect(f.start()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.setScreenControl).not.toHaveBeenCalled();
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
