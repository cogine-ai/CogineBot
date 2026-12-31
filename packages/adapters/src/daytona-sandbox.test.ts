import { Readable } from "node:stream";
import type { Sandbox } from "@daytona/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaytonaSandboxProvider, type DaytonaSandboxSdk } from "./daytona-sandbox.js";
import { desktopCommandResponder } from "./linux-desktop.test-support.js";

const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "workspace",
  userId: "user",
  signal: new AbortController().signal,
};

describe("DaytonaSandboxProvider", () => {
  it("leaves a stopped computer stopped when attaching a screen for attendance", async () => {
    const f = daytonaFixture({ id: "retained", state: "stopped" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const ref = { id: "retained", providerRef: "retained", kind: "daytona" as const, botId: "bot" };
    await expect(
      provider.connectScreen(ref, { view: "stream", onlyIfRunning: true }, context),
    ).resolves.toMatchObject({ url: null });
    await provider.setScreenControl(ref, false, context, "expired-control");
    expect(f.start).not.toHaveBeenCalled();
    expect(f.executeCommand).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["stop", false],
    ["stop", true],
    ["destroy", false],
    ["destroy", true],
  ] as const)(
    "does not re-enable old recovery after %s lookup is missing %s",
    async (teardown, missing) => {
      const f = daytonaFixture();
      let reject!: (error: unknown) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((_resolve, fail) => {
          reject = fail;
        }),
      );
      const failure = new Error("Synthetic provider unavailable");
      f.get.mockRejectedValueOnce(missing ? { statusCode: 404 } : failure);
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const request = {
        botId: ref.botId,
        homePath: "/unused",
        providerRef: ref.id,
        providerKind: ref.kind,
      };
      const recovering = provider.provision(request, context).catch((error: unknown) => error);
      const stopping = provider[teardown](ref, context).catch((error: unknown) => error);
      await expect(stopping).resolves.toBe(
        missing ? (teardown === "stop" ? "gone" : undefined) : failure,
      );
      reject({ statusCode: 404 });
      await expect(recovering).resolves.toMatchObject({
        message: "Daytona connection was invalidated during teardown",
      });
      await expect(provider.provision(request, context)).resolves.toMatchObject({
        providerRef: ref.id,
        fresh: false,
      });
      expect(f.create).not.toHaveBeenCalled();
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each([
    ["stop", "cold"],
    ["stop", "warm"],
    ["destroy", "cold"],
    ["destroy", "warm"],
  ] as const)(
    "waits for an active %s on a %s resource before recovering the same remote computer",
    async (teardown, cache) => {
      const f = sharedRemoteDaytonaFixture();
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const request = {
        botId: ref.botId,
        homePath: "/unused",
        providerRef: ref.id,
        providerKind: ref.kind,
      };
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const active = new Promise<void>((resolve) => {
        entered = resolve;
      });
      if (cache === "cold") {
        const handle = f.snapshot(ref.id);
        f.get.mockImplementationOnce(async () => {
          entered();
          await gate;
          return handle;
        });
      } else {
        await provider.provision(request, context);
        const handle = f.handles[0]!;
        const action = teardown === "stop" ? handle.stop : handle.deleteSandbox;
        const original = action.getMockImplementation()!;
        action.mockImplementationOnce(async () => {
          entered();
          await gate;
          return original();
        });
      }
      const old = provider[teardown](ref, context);
      await active;
      let completed = false;
      const successor = provider.provision(request, context).then((next) => {
        completed = true;
        return next;
      });
      for (let phase = 0; phase < 10; phase++) await Promise.resolve();
      const completedEarly = completed;
      const earlyGetCount = f.get.mock.calls.length;
      release();
      await old;
      const next = await successor;
      expect(completedEarly).toBe(false);
      expect(earlyGetCount).toBe(1);
      expect(f.remote.get(next.providerRef!)).toBe("started");
      expect(Buffer.from(await provider.readFile(next, "evidence.txt", context)).toString()).toBe(
        "workspace-preserved",
      );
      const again = await provider.provision(
        { ...request, providerRef: next.providerRef },
        context,
      );
      expect(again).toMatchObject({ providerRef: next.providerRef, fresh: false });
      expect(f.create).toHaveBeenCalledTimes(teardown === "destroy" ? 1 : 0);
      expect(f.handles.reduce((count, handle) => count + handle.start.mock.calls.length, 0)).toBe(
        teardown === "stop" ? 1 : 0,
      );
      expect((Reflect.get(provider, "teardowns") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each([
    ["stop", "lookup"],
    ["stop", "operation"],
    ["destroy", "lookup"],
    ["destroy", "operation"],
  ] as const)("releases waiting recovery when %s fails during %s", async (teardown, phase) => {
    const f = sharedRemoteDaytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const ref = {
      id: "daytona-box",
      providerRef: "daytona-box",
      botId: "bot",
      kind: "daytona" as const,
    };
    const request = {
      botId: ref.botId,
      homePath: "/unused",
      providerRef: ref.id,
      providerKind: ref.kind,
    };
    const failure = new Error("Synthetic teardown service unavailable");
    let fail!: (error: unknown) => void;
    let entered!: () => void;
    const active = new Promise<void>((resolve) => {
      entered = resolve;
    });
    if (phase === "lookup") {
      f.get.mockImplementationOnce(() => {
        entered();
        return new Promise<Sandbox>((_resolve, reject) => {
          fail = reject;
        });
      });
    } else {
      await provider.provision(request, context);
      const handle = f.handles[0]!;
      const action = teardown === "stop" ? handle.stop : handle.deleteSandbox;
      action.mockImplementationOnce(() => {
        entered();
        return new Promise<undefined>((_resolve, reject) => {
          fail = reject;
        });
      });
    }
    const stopping = provider[teardown](ref, context).catch((error: unknown) => error);
    await active;
    const waiting = provider.provision(request, context);
    for (let phase = 0; phase < 10; phase++) await Promise.resolve();
    const earlyGetCount = f.get.mock.calls.length;
    fail(failure);
    await expect(stopping).resolves.toBe(failure);
    const next = await waiting;
    expect(earlyGetCount).toBe(1);
    expect(Buffer.from(await provider.readFile(next, "evidence.txt", context)).toString()).toBe(
      "workspace-preserved",
    );
    expect(f.create).not.toHaveBeenCalled();
    expect((Reflect.get(provider, "teardowns") as Map<string, unknown>).size).toBe(0);
    expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
    expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
  });

  it.each([
    ["stop", 1],
    ["stop", 2],
    ["destroy", 1],
    ["destroy", 2],
  ] as const)(
    "does not recover when all callers cancel while waiting for %s (%s callers)",
    async (teardown, callers) => {
      const f = sharedRemoteDaytonaFixture();
      const handle = f.snapshot("daytona-box");
      let find!: (sandbox: Sandbox) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          find = resolve;
        }),
      );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const request = {
        botId: ref.botId,
        homePath: "/unused",
        providerRef: ref.id,
        providerKind: ref.kind,
      };
      const stopping = provider[teardown](ref, context);
      const controllers = Array.from({ length: callers }, () => new AbortController());
      const cancelled = new Error("Synthetic cancellation while teardown is pending");
      const waiting = controllers.map((controller) =>
        provider
          .provision(request, { ...context, signal: controller.signal })
          .catch((error: unknown) => error),
      );
      for (const controller of controllers) controller.abort(cancelled);
      find(handle);
      await stopping;
      expect(await Promise.all(waiting)).toEqual(controllers.map(() => cancelled));
      expect(f.remote.get(ref.id)).toBe(teardown === "stop" ? "stopped" : undefined);
      expect(f.handles.every((handle) => handle.start.mock.calls.length === 0)).toBe(true);
      expect(f.create).not.toHaveBeenCalled();
      const next = await provider.provision(request, context);
      expect(Buffer.from(await provider.readFile(next, "evidence.txt", context)).toString()).toBe(
        "workspace-preserved",
      );
      expect((Reflect.get(provider, "teardowns") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each(["live", "implicit"] as const)(
    "retains a %s sibling while a cancelled caller waits for teardown",
    async (sibling) => {
      const f = sharedRemoteDaytonaFixture();
      const handle = f.snapshot("daytona-box");
      let find!: (sandbox: Sandbox) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          find = resolve;
        }),
      );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const request = {
        botId: ref.botId,
        homePath: "/unused",
        providerRef: ref.id,
        providerKind: ref.kind,
      };
      const stopping = provider.stop(ref, context);
      const controller = new AbortController();
      const cancelled = provider.provision(request, { ...context, signal: controller.signal });
      controller.abort();
      const valid =
        sibling === "live" ? provider.provision(request, context) : provider.keepAlive(ref);
      find(handle);
      await stopping;
      const next = await cancelled;
      await valid;
      expect(f.handles.reduce((count, handle) => count + handle.start.mock.calls.length, 0)).toBe(
        1,
      );
      expect(Buffer.from(await provider.readFile(next, "evidence.txt", context)).toString()).toBe(
        "workspace-preserved",
      );
      expect((Reflect.get(provider, "teardowns") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each(["stop", "destroy"] as const)(
    "invalidates an old waiter across an overlapping %s and stop",
    async (firstTeardown) => {
      const f = sharedRemoteDaytonaFixture();
      const firstHandle = f.snapshot("daytona-box");
      const secondHandle = f.snapshot("daytona-box");
      let findFirst!: (sandbox: Sandbox) => void;
      let findSecond!: (sandbox: Sandbox) => void;
      f.get
        .mockReturnValueOnce(
          new Promise<Sandbox>((resolve) => {
            findFirst = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise<Sandbox>((resolve) => {
            findSecond = resolve;
          }),
        );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const request = {
        botId: ref.botId,
        homePath: "/unused",
        providerRef: ref.id,
        providerKind: ref.kind,
      };
      const first = provider[firstTeardown](ref, context);
      const superseded = provider.provision(request, context).catch((error: unknown) => error);
      const second = provider.stop(ref, context);
      const successor = provider.provision(request, context);
      findSecond(secondHandle);
      await second;
      for (let phase = 0; phase < 10; phase++) await Promise.resolve();
      const earlyGetCount = f.get.mock.calls.length;
      findFirst(firstHandle);
      await first;
      await expect(superseded).resolves.toMatchObject({
        message: "Daytona connection was invalidated during teardown",
      });
      const next = await successor;
      expect(earlyGetCount).toBe(2);
      expect(f.get).toHaveBeenCalledTimes(3);
      expect(f.create).toHaveBeenCalledTimes(firstTeardown === "destroy" ? 1 : 0);
      expect(Buffer.from(await provider.readFile(next, "evidence.txt", context)).toString()).toBe(
        "workspace-preserved",
      );
      expect((Reflect.get(provider, "teardowns") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each(["stop", "destroy"] as const)(
    "retains captured preview revocations without deleting another computer's preview after %s",
    async (teardown) => {
      const f = daytonaFixture();
      const next = daytonaFixture({ id: "daytona-next" });
      f.getSignedPreviewUrl.mockResolvedValue({
        url: "https://old.proxy.daytona.test",
        token: "old-token",
      });
      next.getSignedPreviewUrl.mockResolvedValue({
        url: "https://next.proxy.daytona.test",
        token: "next-token",
      });
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = await provider.provision({ botId: "bot", homePath: "/unused" }, context);
      f.create.mockResolvedValue(next.sandbox);
      await provider.prepare(ref, context);
      await provider.connectScreen(
        ref,
        { view: "stream", interactive: false },
        { ...context, botId: "old-viewer" },
      );
      let revoke!: () => void;
      const revocation = new Promise<undefined>((resolve) => {
        revoke = () => resolve(undefined);
      });
      let revoking!: () => void;
      const started = new Promise<void>((resolve) => {
        revoking = resolve;
      });
      f.expireSignedPreviewUrl.mockImplementationOnce(() => {
        revoking();
        return revocation;
      });
      const old = provider[teardown](ref, context);
      await started;
      const nextRef = await provider.provision({ botId: ref.botId, homePath: "/unused" }, context);
      const viewer = { ...context, botId: "next-viewer" };
      const preview = await provider.connectScreen(
        nextRef,
        { view: "stream", interactive: false },
        viewer,
      );
      revoke();
      await old;
      const retained = await provider.connectScreen(
        nextRef,
        { view: "stream", interactive: false },
        viewer,
      );
      expect(retained.url).toBe(preview.url);
      expect(next.getSignedPreviewUrl).toHaveBeenCalledOnce();
      expect(f.expireSignedPreviewUrl).toHaveBeenCalledWith(6100, "old-token");
      expect(next.expireSignedPreviewUrl).not.toHaveBeenCalled();
    },
  );

  it.each(["stop", "abort"] as const)(
    "returns an already dispatched replacement for caller cleanup after %s",
    async (teardown) => {
      const f = daytonaFixture();
      const replacement = daytonaFixture({ id: "replacement" });
      f.get.mockRejectedValueOnce({ statusCode: 404 });
      let create!: (sandbox: Sandbox) => void;
      const pending = new Promise<Sandbox>((resolve) => {
        create = resolve;
      });
      let creating!: () => void;
      const started = new Promise<void>((resolve) => {
        creating = resolve;
      });
      f.create.mockImplementationOnce(() => {
        creating();
        return pending;
      });
      const controller = new AbortController();
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const recovering = provider.provision(
        { botId: ref.botId, homePath: "/unused", providerRef: ref.id, providerKind: ref.kind },
        { ...context, signal: controller.signal },
      );
      await started;
      if (teardown === "stop") await provider.stop(ref, context);
      else controller.abort();
      create(replacement.sandbox);
      const fresh = await recovering;
      expect(fresh).toMatchObject({ providerRef: "replacement", fresh: true });
      await provider.destroy(fresh, context);
      expect(replacement.deleteSandbox).toHaveBeenCalledOnce();
      expect(f.create).toHaveBeenCalledOnce();
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it("returns an already connected handle for caller settlement after cancellation", async () => {
    const f = daytonaFixture();
    let connect!: (sandbox: Sandbox) => void;
    f.get.mockReturnValueOnce(
      new Promise<Sandbox>((resolve) => {
        connect = resolve;
      }),
    );
    const controller = new AbortController();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const connecting = provider.provision(
      { botId: "bot", homePath: "/unused", providerRef: "daytona-box", providerKind: "daytona" },
      { ...context, signal: controller.signal },
    );
    controller.abort();
    connect(f.sandbox);
    await expect(connecting).resolves.toMatchObject({ providerRef: "daytona-box", fresh: false });
    expect(f.create).not.toHaveBeenCalled();
    expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
  });

  it("does not create a replacement after the existing-resource request is cancelled", async () => {
    const f = daytonaFixture();
    let reject!: (error: unknown) => void;
    f.get.mockReturnValueOnce(
      new Promise<Sandbox>((_resolve, fail) => {
        reject = fail;
      }),
    );
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const controller = new AbortController();
    const cancelled = new Error("Synthetic request cancelled");
    const recovering = provider
      .provision(
        { botId: "bot", homePath: "/unused", providerRef: "daytona-box", providerKind: "daytona" },
        { ...context, signal: controller.signal },
      )
      .catch((error: unknown) => error);
    controller.abort(cancelled);
    reject({ statusCode: 404 });
    await expect(recovering).resolves.toBe(cancelled);
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "does not resume when all %s pending provision callers are cancelled",
    async (callers) => {
      const f = daytonaFixture({ state: "stopped" });
      let connect!: (sandbox: Sandbox) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          connect = resolve;
        }),
      );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const controllers = Array.from({ length: callers }, () => new AbortController());
      const cancelled = new Error("Synthetic pending lookup cancelled");
      const request = {
        botId: "bot",
        homePath: "/unused",
        providerRef: "daytona-box",
        providerKind: "daytona" as const,
      };
      const pending = controllers.map((controller) =>
        provider
          .provision(request, { ...context, signal: controller.signal })
          .catch((error: unknown) => error),
      );
      for (const controller of controllers) controller.abort(cancelled);
      connect(f.sandbox);
      expect(await Promise.all(pending)).toEqual(Array.from({ length: callers }, () => cancelled));
      expect(f.start).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
      await expect(provider.provision(request, context)).resolves.toMatchObject({ fresh: false });
      expect(f.get).toHaveBeenCalledTimes(2);
      expect(f.start).toHaveBeenCalledOnce();
    },
  );

  it.each(["first", "last"] as const)(
    "retains a valid shared recovery when the %s provision caller is cancelled",
    async (cancelledOrder) => {
      const f = daytonaFixture({ state: "stopped" });
      let connect!: (sandbox: Sandbox) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          connect = resolve;
        }),
      );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const controller = new AbortController();
      const request = {
        botId: "bot",
        homePath: "/unused",
        providerRef: "daytona-box",
        providerKind: "daytona" as const,
      };
      const contexts = [context, { ...context, signal: controller.signal }];
      if (cancelledOrder === "first") contexts.reverse();
      const first = provider.provision(request, contexts[0]!);
      controller.abort();
      const second = provider.provision(request, contexts[1]!);
      connect(f.sandbox);
      for (const ref of await Promise.all([first, second]))
        expect(ref).toMatchObject({ fresh: false });
      expect(f.get).toHaveBeenCalledOnce();
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.create).not.toHaveBeenCalled();
      expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it.each(["first", "last"] as const)(
    "retains an existing non-provision connection when its provision sibling is %s",
    async (provisionOrder) => {
      const f = daytonaFixture({ state: "stopped" });
      let connect!: (sandbox: Sandbox) => void;
      f.get.mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          connect = resolve;
        }),
      );
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const controller = new AbortController();
      const ref = {
        id: "daytona-box",
        botId: "bot",
        providerRef: "daytona-box",
        kind: "daytona" as const,
      };
      const provision = () =>
        provider.provision(
          { botId: ref.botId, homePath: "/unused", providerRef: ref.id, providerKind: ref.kind },
          { ...context, signal: controller.signal },
        );
      const first = provisionOrder === "first" ? provision() : provider.keepAlive(ref);
      controller.abort();
      const second = provisionOrder === "first" ? provider.keepAlive(ref) : provision();
      connect(f.sandbox);
      await Promise.all([first, second]);
      expect(f.get).toHaveBeenCalledOnce();
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
      expect(f.create).not.toHaveBeenCalled();
      expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
      expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
    },
  );

  it("returns an already dispatched start for caller settlement after cancellation", async () => {
    const f = daytonaFixture({ state: "stopped" });
    let complete!: () => void;
    const starting = new Promise<undefined>((resolve) => {
      complete = () => resolve(undefined);
    });
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    f.start.mockImplementationOnce(() => {
      dispatched();
      return starting;
    });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const controller = new AbortController();
    const pending = provider.provision(
      { botId: "bot", homePath: "/unused", providerRef: "daytona-box", providerKind: "daytona" },
      { ...context, signal: controller.signal },
    );
    await started;
    controller.abort();
    complete();
    await expect(pending).resolves.toMatchObject({ fresh: false });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.create).not.toHaveBeenCalled();
    expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
    expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
  });

  it("does not let a cancelled old lookup erase its successor after teardown", async () => {
    const f = daytonaFixture({ state: "stopped" });
    const teardown = daytonaFixture();
    const next = daytonaFixture({ state: "stopped" });
    let connectOld!: (sandbox: Sandbox) => void;
    let connectNext!: (sandbox: Sandbox) => void;
    f.get
      .mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          connectOld = resolve;
        }),
      )
      .mockResolvedValueOnce(teardown.sandbox)
      .mockReturnValueOnce(
        new Promise<Sandbox>((resolve) => {
          connectNext = resolve;
        }),
      );
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const controller = new AbortController();
    const ref = {
      id: "daytona-box",
      botId: "bot",
      providerRef: "daytona-box",
      kind: "daytona" as const,
    };
    const request = {
      botId: ref.botId,
      homePath: "/unused",
      providerRef: ref.id,
      providerKind: ref.kind,
    };
    const old = provider
      .provision(request, { ...context, signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();
    await provider.stop(ref, context);
    const successor = provider.provision(request, context);
    connectOld(f.sandbox);
    await expect(old).resolves.toMatchObject({
      message: "Daytona connection was invalidated during teardown",
    });
    expect(f.start).not.toHaveBeenCalled();
    expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(1);
    connectNext(next.sandbox);
    await expect(successor).resolves.toMatchObject({ fresh: false });
    await provider.keepAlive(ref);
    expect(next.start).toHaveBeenCalledOnce();
    expect(next.sandbox.refreshActivity).toHaveBeenCalledOnce();
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.create).not.toHaveBeenCalled();
    expect((Reflect.get(provider, "connections") as Map<string, unknown>).size).toBe(0);
    expect((Reflect.get(provider, "computerOperations") as Map<string, unknown>).size).toBe(0);
  });

  it.each(["stop", "destroy"] as const)(
    "rejects Gone handed from connect to provision after explicit %s",
    async (teardown) => {
      const f = daytonaFixture();
      let reject!: (error: unknown) => void;
      const connection = new Promise<Sandbox>((_resolve, fail) => {
        reject = fail;
      });
      f.get.mockReturnValueOnce(connection);
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const recovering = provider
        .provision(
          { botId: ref.botId, homePath: "/unused", providerRef: ref.id, providerKind: ref.kind },
          context,
        )
        .catch((error: unknown) => error);
      let stopped: Promise<void> | Promise<"gone" | undefined> | undefined;
      const schedule = (remaining: number): void =>
        queueMicrotask(() => {
          if (remaining) return schedule(remaining - 1);
          stopped = provider[teardown](ref, context);
        });
      reject({ statusCode: 404 });
      schedule(3);
      try {
        await expect(recovering).resolves.toMatchObject({
          message: "Daytona connection was invalidated during teardown",
        });
        expect(f.create).not.toHaveBeenCalled();
      } finally {
        await stopped;
      }
    },
  );

  it.each(["stop", "destroy"] as const)(
    "does not resume a pending old connection after explicit %s begins",
    async (teardown) => {
      const f = daytonaFixture();
      const stopped = daytonaFixture({ state: "stopped" });
      let connect!: (sandbox: Sandbox) => void;
      const connection = new Promise<Sandbox>((resolve) => {
        connect = resolve;
      });
      let find!: (sandbox: Sandbox) => void;
      const lookup = new Promise<Sandbox>((resolve) => {
        find = resolve;
      });
      f.get.mockReturnValueOnce(connection).mockReturnValueOnce(lookup);
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const ref = {
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona" as const,
      };
      const connecting = provider
        .provision(
          { botId: ref.botId, homePath: "/unused", providerRef: ref.id, providerKind: ref.kind },
          context,
        )
        .catch((error: unknown) => error);
      const teardownPending = provider[teardown](ref, context);
      connect(stopped.sandbox);
      try {
        await expect(connecting).resolves.toMatchObject({
          message: "Daytona connection was invalidated during teardown",
        });
        expect(stopped.start).not.toHaveBeenCalled();
        expect(f.create).not.toHaveBeenCalled();
      } finally {
        find(f.sandbox);
        await teardownPending;
      }
    },
  );

  it.each(["pending", "connected"])(
    "does not recover an old Gone after its successor connection is %s",
    async (state) => {
      const f = daytonaFixture();
      let reject!: (error: unknown) => void;
      const old = new Promise<Sandbox>((_resolve, fail) => {
        reject = fail;
      });
      let connect!: (sandbox: Sandbox) => void;
      const next = new Promise<Sandbox>((resolve) => {
        connect = resolve;
      });
      f.get.mockReturnValueOnce(old).mockReturnValue(next);
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      const request = {
        botId: "bot",
        homePath: "/unused",
        providerRef: "daytona-box",
        providerKind: "daytona" as const,
      };
      const superseded = provider.provision(request, context).catch((error: unknown) => error);
      reject({ statusCode: 404 });
      // Let the SDK rejection handler and connection cleanup run before its successor.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const successor = provider.provision(request, context).catch((error: unknown) => error);
      expect(f.get).toHaveBeenCalledTimes(2);
      if (state === "connected") connect(f.sandbox);
      await expect(superseded).resolves.toMatchObject({
        message: "Daytona connection was invalidated during teardown",
      });
      if (state === "pending") connect(f.sandbox);
      await expect(successor).resolves.toMatchObject({ providerRef: "daytona-box", fresh: false });
      await provider.keepAlive({
        id: "daytona-box",
        providerRef: "daytona-box",
        botId: "bot",
        kind: "daytona",
      });
      expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
      expect(f.get).toHaveBeenCalledTimes(2);
      expect(f.create).not.toHaveBeenCalled();
    },
  );

  it("rejects a late lost connection after teardown without replacing the current computer", async () => {
    const f = daytonaFixture();
    let reject!: (error: unknown) => void;
    f.get.mockReturnValueOnce(
      new Promise<Sandbox>((_resolve, fail) => {
        reject = fail;
      }),
    );
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const request = {
      botId: "bot",
      homePath: "/unused",
      providerRef: "daytona-box",
      providerKind: "daytona" as const,
    };
    const ref = {
      id: "daytona-box",
      providerRef: "daytona-box",
      botId: "bot",
      kind: "daytona" as const,
    };
    const superseded = provider.provision(request, context).catch((error: unknown) => error);
    await provider.stop(ref, context);
    await provider.provision(request, context);
    reject({ statusCode: 404 });
    await expect(superseded).resolves.toMatchObject({
      message: "Daytona connection was invalidated during teardown",
    });
    await provider.keepAlive(ref);
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("preserves a newer cached handle when an older provision is invalidated by teardown", async () => {
    const f = daytonaFixture();
    let release!: (sandbox: Sandbox) => void;
    f.get.mockReturnValueOnce(
      new Promise<Sandbox>((resolve) => {
        release = resolve;
      }),
    );
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const request = {
      botId: "bot",
      homePath: "/unused",
      providerRef: "daytona-box",
      providerKind: "daytona" as const,
    };
    const ref = {
      id: "daytona-box",
      providerRef: "daytona-box",
      botId: "bot",
      kind: "daytona" as const,
    };
    const superseded = provider.provision(request, context).catch((error: unknown) => error);
    await provider.stop(ref, context);
    await provider.provision(request, context);
    release(f.sandbox as unknown as Sandbox);
    await expect(superseded).resolves.toBeInstanceOf(Error);
    await provider.keepAlive(ref);
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("does not start a stopped computer returned after its connection was torn down", async () => {
    const f = daytonaFixture();
    const stopped = daytonaFixture({ state: "stopped" });
    let release!: (sandbox: Sandbox) => void;
    f.get.mockReturnValueOnce(
      new Promise<Sandbox>((resolve) => {
        release = resolve;
      }),
    );
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const ref = {
      id: "daytona-box",
      providerRef: "daytona-box",
      botId: "bot",
      kind: "daytona" as const,
    };
    const superseded = provider
      .provision(
        { botId: "bot", homePath: "/unused", providerRef: ref.id, providerKind: ref.kind },
        context,
      )
      .catch((error: unknown) => error);
    await provider.stop(ref, context);
    release(stopped.sandbox);
    await expect(superseded).resolves.toMatchObject({
      message: "Daytona connection was invalidated during teardown",
    });
    expect(stopped.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each(["stopped", "stopping", "archived", "unknown"])(
    "does not start a %s computer for attendance",
    async (state) => {
      const f = daytonaFixture({ state });
      const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
      await provider.keepAlive(
        { id: "daytona-box", providerRef: "daytona-box", kind: "daytona", botId: "home" },
        { onlyIfRunning: true },
      );
      expect(f.get).toHaveBeenCalledOnce();
      expect(f.sandbox.refreshActivity).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect(f.executeCommand).not.toHaveBeenCalled();
    },
  );

  it("refreshes attendance on a running computer without connecting or preparing it", async () => {
    const f = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    await provider.keepAlive(
      { id: "daytona-box", providerRef: "daytona-box", kind: "daytona", botId: "home" },
      { onlyIfRunning: true },
    );
    expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.executeCommand).not.toHaveBeenCalled();
  });

  it("does not replace a missing attendance target", async () => {
    const f = daytonaFixture();
    f.get.mockRejectedValueOnce({ statusCode: 404 });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    await provider.keepAlive(
      { id: "daytona-box", providerRef: "daytona-box", kind: "daytona", botId: "home" },
      { onlyIfRunning: true },
    );
    expect(f.sandbox.refreshActivity).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("does not retry or start after a running attendance target stops", async () => {
    const f = daytonaFixture();
    const failed = new Error("Synthetic computer stopped before refresh");
    vi.mocked(f.sandbox.refreshActivity).mockRejectedValueOnce(failed);
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    await expect(
      provider.keepAlive(
        { id: "daytona-box", providerRef: "daytona-box", kind: "daytona", botId: "home" },
        { onlyIfRunning: true },
      ),
    ).rejects.toBe(failed);
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("preserves the active-work keepalive connection behavior", async () => {
    const f = daytonaFixture({ state: "stopped" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    await provider.keepAlive({
      id: "daytona-box",
      providerRef: "daytona-box",
      kind: "daytona",
      botId: "home",
    });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.sandbox.refreshActivity).toHaveBeenCalledOnce();
  });

  it("does not start a stopped computer for retained-screen cleanup", async () => {
    const fixture = daytonaFixture({ state: "stopped" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    await provider.releaseScreen(
      { id: "daytona-box", botId: "home", kind: "daytona", providerRef: "daytona-box" },
      { ...context, botId: "bot-a", screenLeaseId: "run-a:2" },
      { onlyIfRunning: true },
    );

    expect(fixture.get).toHaveBeenCalledOnce();
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.executeCommand).not.toHaveBeenCalled();
  });

  it("cleans an existing running computer without connecting or preparing it", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    await provider.releaseScreen(
      { id: "daytona-box", botId: "home", kind: "daytona", providerRef: "daytona-box" },
      { ...context, botId: "bot-a", screenLeaseId: "run-a:2" },
      { onlyIfRunning: true },
    );

    expect(fixture.get).toHaveBeenCalledOnce();
    expect(fixture.executeCommand).toHaveBeenCalledOnce();
    expect(fixture.executeCommand.mock.calls[0]?.[0]).toContain("run-a:2");
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
  });

  it("does not restart a computer that stops after the cleanup state read", async () => {
    const fixture = daytonaFixture();
    const stopped = new Error("sandbox stopped before exec");
    fixture.executeCommand.mockRejectedValueOnce(stopped);
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    await expect(
      provider.releaseScreen(
        { id: "daytona-box", botId: "home", kind: "daytona", providerRef: "daytona-box" },
        { ...context, botId: "bot-a", screenLeaseId: "run-a:2" },
        { onlyIfRunning: true },
      ),
    ).rejects.toBe(stopped);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.executeCommand).toHaveBeenCalledOnce();
  });

  const retained = {
    id: "box",
    botId: "bot",
    kind: "daytona",
    providerRef: "daytona-box",
  } as const;

  it("treats a missing retained computer as already released without starting one", async () => {
    const fixture = daytonaFixture();
    fixture.get.mockRejectedValue({ statusCode: 404 });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const screen = { ...context, botId: "bot-a", screenLeaseId: "run-a:2" };
    await provider.releaseScreen(retained, screen, { onlyIfRunning: true });
    await provider.setScreenControl(retained, false, screen, "expired-control");
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.executeCommand).not.toHaveBeenCalled();
  });

  it("propagates lookup outages and 404s inside a live desktop during control release", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const release = () => provider.setScreenControl(retained, false, context, "expired-control");
    fixture.get.mockRejectedValueOnce({ statusCode: 503 });
    await expect(release()).rejects.toMatchObject({ statusCode: 503 });
    expect(fixture.executeCommand).not.toHaveBeenCalled();
    fixture.executeCommand.mockRejectedValueOnce({ statusCode: 404 });
    await expect(release()).rejects.toMatchObject({ statusCode: 404 });
  });

  it("forwards an optional snapshot name to create()", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider(
      { apiKey: "test-key", snapshot: "rakazo-computer" },
      fixture.client,
    );
    await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: "rakazo-computer" }),
      { timeout: 120 },
    );
  });

  it("falls back to DAYTONA_SNAPSHOT when config.snapshot is unset", async () => {
    vi.stubEnv("DAYTONA_SNAPSHOT", " env-snapshot ");
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: "env-snapshot" }),
      { timeout: 120 },
    );
  });

  it("prefers config.snapshot over DAYTONA_SNAPSHOT", async () => {
    vi.stubEnv("DAYTONA_SNAPSHOT", "env-snapshot");
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider(
      { apiKey: "test-key", snapshot: " config-snapshot " },
      fixture.client,
    );
    await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: "config-snapshot" }),
      { timeout: 120 },
    );
  });

  it("omits snapshot from create() when unset", async () => {
    vi.stubEnv("DAYTONA_SNAPSHOT", "   ");
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    expect(fixture.create.mock.calls[0]?.[0]).not.toHaveProperty("snapshot");
  });

  it("preserves desktop command output in failures", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    await provider.prepare(computer, context);
    fixture.executeCommand.mockResolvedValueOnce({ exitCode: 1, result: "could not start Xvfb" });

    await expect(provider.observe(computer, context)).rejects.toThrow("could not start Xvfb");
  });

  it("implements the portable command, file, screen, and computer-use contract", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    await provider.prepare(computer, context);

    expect(computer).toMatchObject({
      id: "daytona-box",
      kind: "daytona",
      providerRef: "daytona-box",
      fresh: true,
    });
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: { botId: "bot-a", rakazo: "computer" },
        envVars: { VNC_RESOLUTION: "1280x800" },
      }),
      { timeout: 120 },
    );

    const events = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["echo", "hello"], unsetEnv: ["FAILED"] },
      context,
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: "stdout", data: "hello\n" },
      { type: "exit", code: 0, terminalStateVerified: true },
    ]);
    expect(fixture.executeCommand).toHaveBeenCalledWith(
      "'env' '-u' 'FAILED' '--' 'echo' 'hello'",
      "/home/daytona/rakazo-home",
      undefined,
      300,
    );

    const binary = Uint8Array.from([0, 255, 1, 128]);
    await provider.writeFile(
      computer,
      { path: "bin/tool", content: binary, executable: true },
      context,
    );
    expect(await provider.readFile(computer, "bin/tool", context)).toEqual(binary);
    expect(await provider.listFiles(computer, "bin", context)).toEqual([
      { path: "bin/tool", kind: "file", size: 4, executable: true },
    ]);
    const exported = [];
    for await (const file of provider.exportWorkspace(computer, context)) exported.push(file);
    expect(exported).toContainEqual({
      path: "bin/tool",
      content: binary,
      executable: true,
    });
    const downloadFileStream = vi
      .fn()
      .mockResolvedValue(
        Readable.from([Buffer.from(binary.subarray(0, 2)), Buffer.from(binary.subarray(2))]),
      );
    fixture.sandbox.fs.downloadFileStream = downloadFileStream;
    for await (const file of provider.exportWorkspace(computer, context, {
      maxBytes: binary.byteLength,
      maxFiles: 1,
    })) {
      expect(file).toMatchObject({ path: "bin/tool", executable: true });
      expect(downloadFileStream).not.toHaveBeenCalled();
      if (!("body" in file)) throw new Error("Expected a streamed file");
      const chunks = [];
      for await (const chunk of file.body) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(binary));
    }
    expect(downloadFileStream).toHaveBeenCalledWith(expect.stringMatching(/\/bin\/tool$/), {
      signal: context.signal,
    });

    const observation = await provider.observe(computer, context);
    expect(observation).toMatchObject({
      mimeType: "image/png",
      width: 1280,
      height: 800,
      cursor: { x: 10, y: 20 },
    });
    expect(observation.image).toEqual(Uint8Array.from([1, 2, 3]));

    const result = await provider.act(
      computer,
      {
        actions: [
          { kind: "pointer", type: "down", x: 10, y: 20 },
          { kind: "pointer", type: "up", x: 30, y: 40 },
          { kind: "key", key: "enter" },
          { kind: "clipboard", text: "hello" },
          { kind: "scroll", direction: "down", amount: 2 },
        ],
        observe: false,
      },
      context,
    );
    expect(result).toEqual({ completed: 5 });
    expect(fixture.executeCommand).toHaveBeenCalledWith(
      expect.stringContaining("mousemove 10 20 mousedown 1"),
      undefined,
      undefined,
      300,
    );
    expect(fixture.executeCommand).toHaveBeenCalledWith(
      expect.stringContaining("mousemove 30 40 mouseup 1"),
      undefined,
      undefined,
      300,
    );
    const [screen, interactiveScreen] = await Promise.all([
      provider.connectScreen(computer, { view: "stream", interactive: false }, context),
      provider.connectScreen(
        computer,
        { view: "stream", interactive: true, controlToken: "control-1" },
        context,
      ),
    ]);
    expect(screen.url).toContain("/vnc.html");
    expect(new URL(screen.url!).searchParams.get("path")).toMatch(/^websockify\?token=view-/);
    await screen.close();
    expect(new URL(interactiveScreen.url!).searchParams.get("path")).toBe(
      "websockify?token=control-1",
    );
    expect(fixture.getSignedPreviewUrl).toHaveBeenCalledOnce();

    await provider.stop(computer, context);
    expect(fixture.expireSignedPreviewUrl).toHaveBeenCalledWith(6100, "preview-token");
    expect(fixture.stop).toHaveBeenCalledWith(120);
  });

  it("reopens the same workspace after another process stops the desktop", async () => {
    const f = sharedRemoteDaytonaFixture();
    const api = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const worker = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const request = {
      botId: "bot",
      homePath: "/unused",
      providerKind: "daytona" as const,
      providerRef: "daytona-box",
    };
    const first = await api.provision(request, context);
    await api.prepare(first, context);
    await worker.stop(first, context);
    const preview = { view: "stream" as const, onlyIfRunning: true };
    await expect(api.connectScreen(first, preview, context)).resolves.toMatchObject({ url: null });
    expect(f.remote.get(first.id)).toBe("stopped");

    const reopened = await api.provision(request, context);
    await api.prepare(reopened, context);
    expect(Buffer.from(await api.readFile(reopened, "note.txt", context)).toString()).toBe(
      "workspace-preserved",
    );
    expect(reopened).toMatchObject({ providerRef: first.id, fresh: false, started: true });
    expect(f.create).not.toHaveBeenCalled();
  });

  it("leaves a missing desktop closed during preview and replaces it only on open", async () => {
    const f = sharedRemoteDaytonaFixture();
    const api = new DaytonaSandboxProvider({ apiKey: "test-key" }, f.client);
    const request = {
      botId: "bot",
      homePath: "/unused",
      providerKind: "daytona" as const,
      providerRef: "daytona-box",
    };
    const first = await api.provision(request, context);
    f.remote.delete(first.id);
    await expect(
      api.connectScreen(first, { view: "stream", onlyIfRunning: true }, context),
    ).resolves.toMatchObject({ url: null });
    expect(f.create).not.toHaveBeenCalled();
    await expect(api.provision(request, context)).resolves.toMatchObject({
      providerRef: "daytona-replacement",
      fresh: true,
    });
  });

  it("reconnects stopped sandboxes and replaces missing ones", async () => {
    const existing = daytonaFixture({ id: "existing", state: "stopped" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, existing.client);
    const request = {
      botId: "bot-a",
      homePath: "/unused",
      providerRef: "existing",
      providerKind: "daytona" as const,
    };
    const reconnected = await provider.provision(request, context);
    expect(existing.start).toHaveBeenCalledWith(120);
    expect(reconnected).toMatchObject({
      providerRef: "existing",
      fresh: false,
      started: true,
    });
    expect(await provider.provision(request, context)).not.toHaveProperty("started");

    const replacement = daytonaFixture({ id: "replacement" });
    replacement.get.mockRejectedValueOnce({ statusCode: 404 });
    const replacingProvider = new DaytonaSandboxProvider(
      { apiKey: "test-key" },
      replacement.client,
    );
    const replaced = await replacingProvider.provision(
      {
        botId: "bot-b",
        homePath: "/unused",
        providerRef: "missing",
        providerKind: "daytona",
      },
      context,
    );
    expect(replaced).toMatchObject({ providerRef: "replacement", fresh: true });
  });

  it("coalesces concurrent reconnect and workspace preparation", async () => {
    const fixture = daytonaFixture({ id: "shared", state: "stopped" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const request = {
      botId: "bot-a",
      homePath: "/unused",
      providerRef: "shared",
      providerKind: "daytona" as const,
    };

    const computers = await Promise.all([
      provider.provision(request, context),
      provider.provision(request, context),
    ]);
    await Promise.all(computers.map((computer) => provider.prepare(computer, context)));

    expect(computers.map((computer) => computer.started)).toEqual([true, true]);
    expect(fixture.get).toHaveBeenCalledTimes(1);
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(
      fixture.executeCommand.mock.calls.filter(([command]) =>
        String(command).startsWith("mkdir -p -- "),
      ),
    ).toHaveLength(1);
  });

  it("returns a fresh reference before workspace preparation fails", async () => {
    const fixture = daytonaFixture({ prepareFails: true });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);

    expect(computer).toMatchObject({ providerRef: "daytona-box", fresh: true });
    await expect(provider.prepare(computer, context)).rejects.toThrow(
      /could not create Daytona workspace/,
    );
    expect(fixture.deleteSandbox).not.toHaveBeenCalled();
  });

  it("surfaces transient stop failures so cleanup can retry", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    await provider.prepare(computer, context);
    fixture.stop.mockRejectedValueOnce(new Error("temporary Daytona outage"));

    await expect(provider.stop(computer, context)).rejects.toThrow("temporary Daytona outage");
    await expect(provider.stop(computer, context)).resolves.toBeUndefined();
    expect(fixture.get).toHaveBeenCalledTimes(1);
    expect(fixture.stop).toHaveBeenCalledTimes(2);
  });

  it("distinguishes transient lookup failures from an already deleted sandbox", async () => {
    const fixture = daytonaFixture({ id: "remote" });
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = {
      id: "remote",
      botId: "bot-a",
      kind: "daytona" as const,
      providerRef: "remote",
      fresh: false,
    };
    fixture.get.mockRejectedValueOnce(new Error("temporary Daytona outage"));
    fixture.get.mockRejectedValueOnce({ statusCode: 404 });

    await expect(provider.stop(computer, context)).rejects.toThrow("temporary Daytona outage");
    await expect(provider.stop(computer, context)).resolves.toBe("gone");
  });

  it("accepts definitive deletion while preserving transient teardown failures", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    const failure = new Error("temporary Daytona outage");
    fixture.deleteSandbox.mockRejectedValueOnce(failure).mockRejectedValueOnce({ statusCode: 404 });

    await expect(provider.destroy(computer, context)).rejects.toBe(failure);
    await expect(provider.destroy(computer, context)).resolves.toBeUndefined();
    expect(fixture.deleteSandbox).toHaveBeenCalledTimes(2);
    // Subsequent teardown can also observe the missing resource during lookup.
    fixture.get.mockRejectedValueOnce({ statusCode: 404 });
    await expect(provider.destroy(computer, context)).resolves.toBeUndefined();
    expect(fixture.deleteSandbox).toHaveBeenCalledTimes(2);
  });

  it("gives Team bots distinct Daytona previews using the shared runtime", async () => {
    const fixture = daytonaFixture();
    const provider = new DaytonaSandboxProvider({ apiKey: "test-key" }, fixture.client);
    const computer = await provider.provision({ botId: "team-home", homePath: "/unused" }, context);
    await provider.prepare(computer, context);
    const writer = { ...context, botId: "writer" };
    const researcher = { ...context, botId: "researcher" };
    const _screenRegistry = desktopCommandResponder();

    fixture.getSignedPreviewUrl.mockImplementation(async (port: number) => ({
      url: `https://${port}-preview.proxy.daytona.test`,
      token: `token-${port}`,
    }));
    await provider.observe(computer, writer);
    await provider.observe(computer, researcher);
    const writerView = await provider.connectScreen(
      computer,
      { view: "stream", interactive: false },
      writer,
    );
    const researcherView = await provider.connectScreen(
      computer,
      { view: "stream", interactive: false },
      researcher,
    );
    expect(writerView.url).toContain("6100-preview");
    expect(researcherView.url).not.toBe(writerView.url);
    expect(researcherView.url).toContain("6100-preview");
    expect(new URL(researcherView.url!).searchParams.get("path")).toMatch(
      /^websockify\?token=view-/,
    );
    expect(fixture.computerUse.start).not.toHaveBeenCalled();
    expect(fixture.click).not.toHaveBeenCalled();

    await provider.act(
      computer,
      {
        actions: [{ kind: "pointer", type: "click", x: 4, y: 5 }],
        observe: false,
      },
      researcher,
    );
    expect(
      fixture.executeCommand.mock.calls.some(([command]) => command.includes("DISPLAY=:21")),
    ).toBe(true);
    expect(fixture.click).not.toHaveBeenCalled();

    await provider.releaseScreen(computer, writer);
    await expect(provider.observe(computer, researcher)).resolves.toMatchObject({
      width: 1280,
      height: 800,
    });

    const researcherControl = await provider.connectScreen(
      computer,
      { view: "stream", interactive: true, controlToken: "lease-1" },
      researcher,
    );
    expect(researcherControl.url).toContain("6100-preview");
    expect(new URL(researcherControl.url!).searchParams.get("path")).toBe(
      "websockify?token=lease-1",
    );
    expect(
      fixture.executeCommand.mock.calls.some(([command]) =>
        String(command).includes("sockets/control-"),
      ),
    ).toBe(true);

    expect(provider.describe().capabilities.multiScreen).toBe(true);
  });
});

function daytonaFixture(options: { id?: string; state?: string; prepareFails?: boolean } = {}) {
  const files = new Map<string, Buffer>();
  const modes = new Map<string, string>();
  const id = options.id ?? "daytona-box";
  const screenRegistry = desktopCommandResponder();
  const executeCommand = vi.fn(
    async (command: string, _cwd?: string, _env?: Record<string, string>, _timeout?: number) => {
      const registryResult = screenRegistry(command);
      if (registryResult)
        return { exitCode: registryResult.exitCode, result: registryResult.stdout };
      if (command.endsWith("'echo' 'hello'")) return { exitCode: 0, result: "hello\n" };
      if (options.prepareFails && command.startsWith("mkdir -p -- ")) {
        return { exitCode: 1, result: "could not create Daytona workspace" };
      }
      if (command.startsWith("chmod 700 -- ")) {
        for (const match of command.matchAll(/'([^']+)'/g)) modes.set(match[1]!, "0755");
      }
      return { exitCode: 0, result: "" };
    },
  );
  const uploadFile = vi.fn(async (content: Buffer, target: string) => {
    files.set(target, Buffer.from(content));
    modes.set(target, modes.get(target) ?? "0644");
  });
  const downloadFile = vi.fn(async (target: string) => Buffer.from(files.get(target) ?? []));
  const listFiles = vi.fn(async (directory: string) => {
    const prefix = `${directory.replace(/\/$/, "")}/`;
    const entries = new Map<string, ReturnType<typeof fileInfo>>();
    for (const [target, content] of files) {
      if (!target.startsWith(prefix)) continue;
      const remainder = target.slice(prefix.length);
      const [name, ...rest] = remainder.split("/");
      if (!name) continue;
      entries.set(
        name,
        fileInfo(name, rest.length > 0, rest.length ? 0 : content.byteLength, modes.get(target)),
      );
    }
    return [...entries.values()];
  });
  const start = vi.fn(async () => {
    Reflect.set(sandbox, "state", "started");
    return undefined;
  });
  const stop = vi.fn(async () => undefined);
  const deleteSandbox = vi.fn(async () => undefined);
  const expireSignedPreviewUrl = vi.fn(async () => undefined);
  const drag = vi.fn(async () => ({}));
  const click = vi.fn(async () => ({}));
  const press = vi.fn(async () => undefined);
  const type = vi.fn(async () => undefined);
  const scroll = vi.fn(async () => true);
  const getSignedPreviewUrl = vi.fn(async (_port: number) => ({
    url: `https://${_port}-preview.proxy.daytona.test`,
    token: "preview-token",
  }));
  const sandbox = {
    id,
    state: options.state ?? "started",
    process: { executeCommand },
    fs: {
      uploadFile,
      downloadFile,
      listFiles,
      getFileDetails: vi.fn(async (target: string) =>
        fileInfo(target.split("/").at(-1) ?? target, false, files.get(target)?.byteLength ?? 0),
      ),
    },
    computerUse: {
      start: vi.fn(async () => ({ message: "started" })),
      stop: vi.fn(async () => ({ message: "stopped" })),
      screenshot: {
        takeFullScreen: vi.fn(async () => ({
          screenshot: Buffer.from([1, 2, 3]).toString("base64"),
        })),
      },
      display: {
        getInfo: vi.fn(async () => ({
          displays: [{ width: 1280, height: 800, isActive: true }],
        })),
        getWindows: vi.fn(async () => ({
          windows: [{ id: 7, title: "Browser", isActive: true }],
        })),
      },
      mouse: {
        getPosition: vi.fn(async () => ({ x: 10, y: 20 })),
        move: vi.fn(async () => ({ x: 10, y: 20 })),
        click,
        drag,
        scroll,
      },
      keyboard: { press, type },
    },
    getUserHomeDir: vi.fn(async () => "/home/daytona"),
    getWorkDir: vi.fn(async () => "/home/daytona"),
    getSignedPreviewUrl,
    expireSignedPreviewUrl,
    refreshActivity: vi.fn(async () => undefined),
    start,
    stop,
    delete: deleteSandbox,
  } as unknown as Sandbox;
  const create = vi.fn(async (_config?: object, _opts?: object) => sandbox);
  const get = vi.fn(async () => sandbox);
  return {
    sandbox,
    client: { create, get } satisfies DaytonaSandboxSdk,
    create,
    get,
    executeCommand,
    computerUse: sandbox.computerUse,
    start,
    stop,
    deleteSandbox,
    getSignedPreviewUrl,
    expireSignedPreviewUrl,
    drag,
    click,
    press,
    type,
    scroll,
  };
}

function sharedRemoteDaytonaFixture() {
  const remote = new Map<string, string>([["daytona-box", "started"]]);
  const handles: ReturnType<typeof daytonaFixture>[] = [];
  const snapshot = (id: string): Sandbox => {
    const state = remote.get(id);
    if (!state) throw { statusCode: 404 };
    const f = daytonaFixture({ id, state });
    handles.push(f);
    f.start.mockImplementation(async () => {
      if (!remote.has(id)) throw { statusCode: 404 };
      remote.set(id, "started");
      Reflect.set(f.sandbox, "state", "started");
      return undefined;
    });
    f.stop.mockImplementation(async () => {
      remote.set(id, "stopped");
      Reflect.set(f.sandbox, "state", "stopped");
      return undefined;
    });
    f.deleteSandbox.mockImplementation(async () => {
      remote.delete(id);
      Reflect.set(f.sandbox, "state", "destroyed");
      return undefined;
    });
    Reflect.set(
      f.sandbox.fs,
      "downloadFile",
      vi.fn(async () => {
        if (remote.get(id) !== "started") throw new Error("Synthetic remote toolbox unavailable");
        return Buffer.from("workspace-preserved");
      }),
    );
    return f.sandbox;
  };
  const get = vi.fn(async (id: string) => snapshot(id));
  const create = vi.fn(async () => {
    remote.set("daytona-replacement", "started");
    return snapshot("daytona-replacement");
  });
  return {
    client: { get, create } satisfies DaytonaSandboxSdk,
    get,
    create,
    remote,
    handles,
    snapshot,
  };
}

function fileInfo(name: string, isDir: boolean, size: number, mode = "0644") {
  return {
    group: "daytona",
    isDir,
    modTime: "",
    modifiedAt: "2026-01-01T00:00:00Z",
    mode,
    name,
    owner: "daytona",
    permissions: mode === "0755" ? "rwxr-xr-x" : "rw-r--r--",
    size,
  };
}
