// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkRequest } from "./use-work-resource";
import { useWorkResource, workRefreshDelay } from "./use-work-resource";

const scope = vi.hoisted(() => ({
  focused: true,
  version: 1,
  spaceId: "one" as string | null,
  rpc: vi.fn(),
}));
vi.mock("expo-router", () => ({ useIsFocused: () => scope.focused }));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("./api", () => ({
  rpc: scope.rpc,
  captureApiRequestContext: async () => ({ apiBase: "test", sessionGeneration: 1, headers: {} }),
}));
vi.mock("./app-active", () => ({ useAppActive: () => true }));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({
    apiBase: "test",
    sessionGeneration: 1,
    version: scope.version,
    spaceId: scope.spaceId,
  }),
  mobileScopeKey: () => String(scope.version),
  isMobileScopeCurrent: (owner: { version: number }) => owner.version === scope.version,
  subscribeMobileScope: () => () => {},
}));
vi.mock("./user-error", () => ({ errorText: () => "error" }));

const read = (call: WorkRequest) => call<string>("holdings/list");
let resource: ReturnType<typeof useWorkResource<string>>;
let root: ReturnType<typeof createRoot>;
function Screen() {
  resource = useWorkResource(read);
  return <div>{resource.data}</div>;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  vi.mocked(Alert.alert).mockClear();
  scope.focused = true;
  scope.version = 1;
  scope.spaceId = "one";
  scope.rpc.mockReset().mockResolvedValue("original");
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("drops an in-flight read and a delayed confirmation after changing Spaces", async () => {
  let resolve!: (text: string) => void;
  scope.rpc.mockReturnValueOnce(
    new Promise<string>((done) => {
      resolve = done;
    }),
  );
  await act(async () => root.render(<Screen />));
  const confirm = resource.mutate;
  const options = scope.rpc.mock.calls[0]![2];
  expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("one");
  scope.version++;
  await act(async () => {
    root.render(<Screen />);
    resolve("old");
    await confirm((call) => call("approvalRules/remove", { id: "one" }));
  });
  expect(resource.valid).toBe(false);
  expect(resource.data).toBeUndefined();
  expect(options.requestContext.isCurrent()).toBe(false);
  expect(scope.rpc).toHaveBeenCalledTimes(1);
});
it("serializes repeated presses and ignores completion after a session change", async () => {
  await act(async () => root.render(<Screen />));
  expect(resource.data).toBe("original");
  let finish!: () => void;
  const write = vi.fn(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  const onSuccess = vi.fn();
  let pending!: Promise<void>;
  await act(async () => {
    pending = resource.mutate(write, onSuccess);
    await resource.mutate(write, onSuccess);
  });
  expect(write).toHaveBeenCalledTimes(1);
  scope.version++;
  await act(async () => {
    finish();
    await pending;
  });
  expect(onSuccess).not.toHaveBeenCalled();
  expect(resource.data).toBeUndefined();
});

it("shows a single offline error and retries the read without replaying the write", async () => {
  await act(async () => root.render(<Screen />));
  const write = vi.fn().mockRejectedValue(new Error("Network request failed"));
  await act(async () => resource.mutate(write));
  expect(resource.error).toBe("error");
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(scope.rpc).toHaveBeenCalledTimes(1);
  scope.rpc.mockResolvedValue("restored");
  await act(async () => resource.refresh());
  expect(resource.data).toBe("restored");
  expect(resource.error).toBe("");
  expect(write).toHaveBeenCalledTimes(1);
});

it("keeps a rejected edit on screen with the server error", async () => {
  await act(async () => root.render(<Screen />));
  await act(async () =>
    resource.mutate(async () => {
      throw new Error("Invalid change");
    }),
  );
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  expect(resource.error).toBe("");
  expect(resource.data).toBe("original");
});

it("keeps a write in the Space loaded before the first local selection", async () => {
  scope.spaceId = null;
  let current = "first";
  scope.rpc.mockImplementation(async (route) => (route === "me" ? { spaceId: current } : "ok"));
  await act(async () => root.render(<Screen />));
  current = "second";
  await act(async () => resource.mutate((call) => call("autoReview/set", { enabled: true })));
  const write = scope.rpc.mock.calls.find(([route]) => route === "autoReview/set");
  expect(write?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("first");
});

it("pins only the first verified Space when two initial lookups disagree", async () => {
  scope.spaceId = null;
  scope.focused = false;
  await act(async () => root.render(<Screen />));
  scope.rpc.mockResolvedValueOnce({ spaceId: "one" }).mockResolvedValueOnce({ spaceId: "two" });
  const first = resource.request();
  const second = resource.request();
  await expect(first).resolves.toBeTypeOf("function");
  await expect(second).rejects.toThrow();
  const next = await resource.request();
  await next("holdings/list");
  expect(scope.rpc).toHaveBeenCalledTimes(3);
  expect(scope.rpc.mock.calls[2]![2].requestContext.headers["x-rakazo-space-id"]).toBe("one");
});

function Work() {
  resource = useWorkResource(read, workRefreshDelay);
  return null;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it("recovers visible work after a network failure and resumes its normal cadence", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(<Work />));
  scope.rpc.mockRejectedValueOnce(new Error("Network request failed")).mockResolvedValue("new");
  await advance(workRefreshDelay());
  expect(resource.data).toBe("original");
  await advance(5000);
  expect(resource.data).toBe("new");
  expect(resource.error).toBe("");
  await advance(workRefreshDelay());
  expect(scope.rpc).toHaveBeenCalledTimes(4);
});

it("backs off failed reads and cancels recovery on blur", async () => {
  vi.useFakeTimers();
  scope.rpc.mockRejectedValue(new Error("Network request failed"));
  await act(async () => root.render(<Work />));
  await advance(14_999);
  expect(scope.rpc).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(scope.rpc).toHaveBeenCalledTimes(3);
  scope.focused = false;
  await act(async () => root.render(<Work />));
  await advance(60_000);
  expect(scope.rpc).toHaveBeenCalledTimes(3);
});

it("does not keep polling forbidden work or replay an uncertain write", async () => {
  vi.useFakeTimers();
  scope.rpc.mockRejectedValueOnce(new Error("Forbidden"));
  await act(async () => root.render(<Work />));
  await advance(60_000);
  expect(scope.rpc).toHaveBeenCalledTimes(1);
  await act(async () => resource.refresh());
  const write = vi.fn().mockRejectedValue(new Error("Network request failed"));
  await act(async () => resource.mutate(write));
  await advance(60_000);
  expect(write).toHaveBeenCalledTimes(1);
  expect(scope.rpc).toHaveBeenCalledTimes(2);
});

it("refreshes visible work and cancels polling when navigation hides it", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(<Work />));
  scope.rpc.mockResolvedValue("updated");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(workRefreshDelay());
  });
  expect(resource.data).toBe("updated");
  scope.focused = false;
  await act(async () => root.render(<Work />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(workRefreshDelay() * 2);
  });
  expect(scope.rpc).toHaveBeenCalledTimes(2);
});
