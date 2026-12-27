// @vitest-environment jsdom
import { validateUpdateRequest } from "@rakazo/core";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerUpdateSettings } from "../components/server-update-settings";

type AlertAction = { text: string; onPress?: () => void };
const env = vi.hoisted(() => ({
  active: true,
  focused: true,
  current: true,
  alert: vi.fn(),
  capture: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("expo-router", () => ({ useIsFocused: () => env.focused }));
vi.mock("react-native", () => ({ Alert: { alert: env.alert } }));
vi.mock("./app-active", () => ({ useAppActive: () => env.active }));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({}),
  isMobileScopeCurrent: () => env.current,
}));
vi.mock("./api", () => ({ captureApiRequestContext: env.capture, rpc: env.rpc }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children, label }: { children: ReactNode; label: string }) => (
    <div>
      {label}
      {children}
    </div>
  ),
  SettingsRow: ({
    title,
    detail,
    onPress,
    disabled,
  }: {
    title: string;
    detail?: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button aria-label={title} disabled={disabled} type="button" onClick={onPress}>
      {title}
      {detail}
    </button>
  ),
}));
const released = {
  ok: true,
  fromTag: "before",
  toTag: "after",
  startedAt: "new",
  finishedAt: "done",
};
const initial = {
  supported: true,
  installKind: "sidecar",
  dirty: false,
  running: false,
  imageTag: "before",
  commit: "a",
  source: { repoUrl: "https://example.test/team/product", branch: "main" },
  lastRun: null,
};
const scope = { apiBase: "https://api.example.test", headers: {} };
let status: Record<string, unknown>;
let plan: string;
let submit: () => Promise<unknown>;
let root: Root;
let panel: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  env.active = env.focused = env.current = true;
  status = { ...initial };
  plan = "available";
  submit = async () => released;
  env.capture.mockResolvedValue(scope);
  env.rpc.mockImplementation(async (method: string) => {
    if (method === "updater/status") return status;
    if (method === "updater/check") return { status: plan };
    if (method === "updater/apply") return submit();
    throw new Error("unexpected request");
  });
  panel = document.createElement("div");
  root = createRoot(panel);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const calls = (name: string) =>
  env.rpc.mock.calls.filter(([method]) => method === `updater/${name}`);
const draw = async (disabled = false) =>
  act(async () => root.render(<ServerUpdateSettings disabled={disabled} />));
async function press(label: string) {
  const control = panel.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(control, label).toBeTruthy();
  await act(async () => control?.click());
}
async function ask() {
  await draw();
  await press("Check for updates");
  await press("Update server");
  const actions = env.alert.mock.lastCall?.[2] as AlertAction[];
  return actions;
}
async function confirm() {
  const actions = await ask();
  await act(async () => actions[1]?.onPress?.());
}
const advance = async (ms = 2000) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it.each(["active", "focused", "disabled"])(
  "avoids requests when the owner cannot interact (%s)",
  async (flag) => {
    env.active = flag !== "active";
    env.focused = flag !== "focused";
    await draw(flag === "disabled");
    expect(env.rpc).not.toHaveBeenCalled();
  },
);
it.each(["source", "compose", "unknown"])(
  "hides unsupported %s deployments",
  async (installKind) => {
    status = { ...initial, installKind, supported: false };
    await draw();
    expect(panel.textContent).toBe("");
    expect(env.rpc).toHaveBeenCalledOnce();
  },
);
it.each([
  ["up-to-date", "Up to date"],
  ["dirty", "Local changes prevent this update."],
  ["unavailable", "Unavailable"],
])("offers no apply action when the plan is %s", async (result, copy) => {
  plan = result;
  await draw();
  await press("Check for updates");
  expect(panel.textContent).toContain(copy);
  expect(panel.textContent).not.toContain("Update server");
  expect(calls("apply")).toHaveLength(0);
});
it("checks without a Space header and separates a native cancel from a single confirmation", async () => {
  const buttons = await ask();
  expect(env.capture.mock.calls.every(([id]) => id === null)).toBe(true);
  expect(calls("check")).toHaveLength(1);
  expect(env.alert.mock.lastCall?.[1]).toContain("disconnect everyone");
  expect(buttons[0]?.text).toBe("Cancel");
  await act(async () => buttons[0]?.onPress?.());
  expect(calls("apply")).toHaveLength(0);
  await press("Update server");
  const approve = env.alert.mock.lastCall?.[2][1].onPress;
  await act(async () => {
    approve();
    approve();
  });
  expect(calls("apply")).toEqual([
    [
      "updater/apply",
      initial.source,
      expect.objectContaining({ requestContext: scope, signal: expect.any(AbortSignal) }),
    ],
  ]);
  expect(panel.textContent).toContain("Updated");
  expect(panel.textContent).not.toContain("Update server");
});
it.each([
  { imageTag: "other" },
  { commit: "other" },
  { lastRun: released },
  { dirty: true },
  { running: true },
  { supported: false },
  { source: { ...initial.source, branch: "next" } },
])("does not update when the checked deployment changes: %j", async (change) => {
  const buttons = await ask();
  status = { ...initial, ...change };
  await act(async () => buttons[1]?.onPress?.());
  expect(calls("apply")).toHaveLength(0);
  expect(panel.textContent).not.toContain("Update server");
});
it("sends the deployment source and branch through the sidecar validator", async () => {
  const source = { repoUrl: "https://example.test/team/fork", branch: "release/mobile" };
  status = { ...initial, source: { ...source, official: false } };
  await confirm();
  for (const method of ["check", "apply"]) {
    const input = calls(method)[0]?.[1];
    expect(validateUpdateRequest(input)).toEqual({ request: { ...source, official: false } });
    expect(input).toEqual(source);
  }
});
it("does not submit an incomplete deployment source", async () => {
  status = { ...initial, source: { ...initial.source, branch: "" } };
  await draw();
  await press("Check for updates");
  expect(calls("check")).toHaveLength(0);
  expect(panel.textContent).not.toContain("Update server");
  expect(panel.textContent).toContain("Last check failed");
});
it("discards stale confirmation callbacks on blur and across a new session", async () => {
  const buttons = await ask();
  env.focused = false;
  await draw();
  env.focused = true;
  await draw();
  await act(async () => buttons[1]?.onPress?.());
  expect(calls("apply")).toHaveLength(0);
  const next = await ask();
  env.current = false;
  await act(async () => next[1]?.onPress?.());
  expect(calls("apply")).toHaveLength(0);
});
it("recovers a dropped apply without resubmitting and ignores the old run", async () => {
  status = { ...initial, lastRun: { ...released, startedAt: "prior" } };
  submit = async () => {
    throw new Error("Network request failed");
  };
  await confirm();
  expect(panel.textContent).toContain("Updating…");
  await advance();
  expect(panel.textContent).not.toContain("Updated");
  status = { ...initial, imageTag: "after", running: true, lastRun: released };
  await advance();
  expect(panel.textContent).toContain("Updating…");
  status = { ...status, running: false };
  await advance();
  expect(panel.textContent).toContain("Updated");
  expect(calls("apply")).toHaveLength(1);
});
it("ignores a late response on background and verifies the run on return", async () => {
  let finish!: (value: unknown) => void;
  submit = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  await confirm();
  env.active = false;
  await draw();
  expect(calls("apply")[0]?.[2].signal.aborted).toBe(true);
  await act(async () => finish(released));
  expect(panel.textContent).toBe("");
  status = { ...initial, lastRun: { ...released, ok: false } };
  env.active = true;
  await draw();
  await advance();
  expect(panel.textContent).toContain("Update failed");
  expect(calls("apply")).toHaveLength(1);
});
it("does not count a changed tag alone as completion, and stops waiting", async () => {
  submit = async () => {
    throw new Error("Request timed out");
  };
  await confirm();
  status = { ...initial, imageTag: "after" };
  await advance(181000);
  expect(panel.textContent).toContain("Update not confirmed");
  expect(calls("apply")).toHaveLength(1);
  const count = env.rpc.mock.calls.length;
  await advance(10000);
  expect(env.rpc).toHaveBeenCalledTimes(count);
  plan = "up-to-date";
  await press("Check for updates");
  expect(calls("check")).toHaveLength(2);
  expect(panel.textContent).toContain("Up to date");
  expect(calls("apply")).toHaveLength(1);
});
it("rechecks an unavailable plan with a single press", async () => {
  plan = "unavailable";
  await draw();
  await press("Check for updates");
  plan = "available";
  await press("Check for updates");
  expect(panel.textContent).toContain("Update server");
  expect(calls("apply")).toHaveLength(0);
});
it("stops on an explicit owner rejection without any retry", async () => {
  submit = async () => {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  };
  await confirm();
  const count = env.rpc.mock.calls.length;
  await advance(6000);
  expect(panel.textContent).toContain("Update failed");
  expect(env.rpc).toHaveBeenCalledTimes(count);
});
it("never applies a preflight response delivered after leaving settings", async () => {
  const buttons = await ask();
  let resume!: (value: unknown) => void;
  env.rpc.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resume = resolve;
      }),
  );
  await act(async () => buttons[1]?.onPress?.());
  env.focused = false;
  await draw();
  await act(async () => resume(initial));
  expect(calls("apply")).toHaveLength(0);
  expect(panel.textContent).toBe("");
});
it("keeps a failed run distinct from a successful update", async () => {
  submit = async () => ({ ...released, ok: false });
  await confirm();
  expect(panel.textContent).toContain("Update failed");
  expect(panel.textContent).not.toContain("Updated");
});
