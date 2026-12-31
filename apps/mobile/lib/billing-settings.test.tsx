// @vitest-environment jsdom
import type { BillingStatus } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Billing from "../app/(settings)/billing";

const env = vi.hoisted(() => ({
  focused: true,
  active: true,
  version: 1,
  space: "one",
  rpc: vi.fn(),
  open: vi.fn(),
  alert: vi.fn(),
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ spaceId: env.space }),
  useIsFocused: () => env.focused,
}));
vi.mock("react-native", () => ({
  Alert: { alert: env.alert },
  Linking: { openURL: env.open },
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./native", () => ({ native: {} }));
vi.mock("./app-active", () => ({ useAppActive: () => env.active }));
vi.mock("./api", () => ({
  rpc: env.rpc,
  captureApiRequestContext: async () => ({ apiBase: "test", sessionGeneration: 1, headers: {} }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({
    apiBase: "test",
    sessionGeneration: 1,
    version: env.version,
    spaceId: "one",
  }),
  isMobileScopeCurrent: (owner: { version: number }) => env.version === owner.version,
  mobileScopeKey: () => String(env.version),
  subscribeMobileScope: () => () => {},
}));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({
    title,
    value,
    onPress,
    disabled,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) =>
    onPress ? (
      <button type="button" onClick={onPress} disabled={disabled}>
        {title}
      </button>
    ) : (
      <p>
        {title} {value}
      </p>
    ),
}));
vi.mock("../components/work-screen", () => ({
  WorkScreen: ({
    state,
    children,
  }: {
    state: { data: unknown; error: string; refresh: () => void };
    children: ReactNode;
  }) => (
    <div>
      {state.error || (state.data ? children : null)}
      <button type="button" onClick={state.refresh}>
        Refresh
      </button>
    </div>
  ),
}));
const initial: BillingStatus = {
  access: true,
  canManage: true,
  trialAvailable: false,
  trialDays: 14,
  state: "active",
  price: { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 },
  seats: 3,
  trialEndsAt: null,
  currentPeriodEndsAt: "2027-05-15T12:00:00.000Z",
  cancelAtPeriodEnd: false,
  hasCustomer: true,
};
let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
let status: BillingStatus;
let me: { billingEnabled: boolean; isDeploymentOwner: boolean; spaceId: string };
let link: () => Promise<{ url: string }>;
const url = "https://billing.example.test/portal";
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  env.active = env.focused = true;
  env.version = 1;
  env.space = "one";
  status = { ...initial };
  me = { billingEnabled: true, isDeploymentOwner: false, spaceId: "one" };
  link = async () => ({ url });
  env.open.mockResolvedValue(undefined);
  env.rpc.mockImplementation(async (name: string) => {
    if (name === "me") return me;
    if (name === "billing/status") return status;
    if (name === "billing/portal") return link();
    throw new Error("Unexpected billing request");
  });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const draw = () => act(async () => root.render(<Billing />));
const calls = (name: string) => env.rpc.mock.calls.filter(([method]) => method === name);
const press = async (title: string, twice = false) => {
  const button = [...node.querySelectorAll("button")].find((b) => b.textContent === title);
  expect(button, title).toBeDefined();
  await act(async () => {
    button?.click();
    if (twice) button?.click();
  });
};
it("uses the current Space and only opens a portal on explicit input", async () => {
  await draw();
  expect(node.textContent).toContain("Status Subscribed");
  expect(node.textContent).toContain("Price $12.00 / 1 month");
  expect(node.textContent).toContain("Seats 3");
  expect(node.textContent).toContain("Renews");
  expect(calls("billing/status")[0]?.[1]).toEqual({});
  expect(env.open).not.toHaveBeenCalled();
  await press("Manage billing", true);
  expect(calls("billing/portal")).toHaveLength(1);
  expect(calls("billing/checkout")).toHaveLength(0);
  expect(env.open).toHaveBeenCalledExactlyOnceWith(url);
  for (const [, , options] of env.rpc.mock.calls)
    expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("one");
});
it.each([{ canManage: false }, { hasCustomer: false }])(
  "keeps status but hides management %j",
  async (change) => {
    status = { ...initial, ...change, seats: 1, price: null, currentPeriodEndsAt: null };
    await draw();
    expect(node.textContent).toContain("Status Subscribed");
    expect(node.textContent).not.toMatch(/Manage billing|Price|Renews|Seats/);
  },
);
it.each([{ spaceId: "other" }, { billingEnabled: false }, { isDeploymentOwner: true }])(
  "rejects unrelated settings targets %j",
  async (change) => {
    me = { ...me, ...change };
    await draw();
    expect(node.textContent).toContain("This page isn't available");
    expect(calls("billing/status")).toHaveLength(0);
  },
);
it("rechecks trial, renewal and cancellation on refresh or foreground", async () => {
  status = { ...initial, state: "trialing", trialEndsAt: "2027-04-01T10:00:00.000Z" };
  await draw();
  expect(node.textContent).toContain("Trial ends");
  expect(node.textContent).not.toContain("Renews");
  status = { ...initial };
  await press("Refresh");
  expect(node.textContent).toContain("Renews");
  env.active = false;
  await draw();
  expect(node.textContent).toBe("");
  status = { ...initial, cancelAtPeriodEnd: true, canManage: false };
  env.active = true;
  await draw();
  expect(node.textContent).toContain("Ends");
  expect(node.textContent).not.toContain("Manage billing");
  expect(calls("billing/status").map(([, input]) => input)).toEqual([
    {},
    { refresh: true },
    { refresh: true },
  ]);
});
it.each(["space", "blur", "background"])("discards portal results after %s", async (reason) => {
  let finish!: (value: { url: string }) => void;
  link = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  await draw();
  await press("Manage billing");
  if (reason === "space") env.version++;
  if (reason === "blur") env.focused = false;
  if (reason === "background") env.active = false;
  await draw();
  await act(async () => finish({ url }));
  expect(env.open).not.toHaveBeenCalled();
  expect(node.textContent).not.toContain("Seats");
});
it("removes stale rights on a malformed response and recovers by pull to refresh", async () => {
  await draw();
  env.rpc.mockResolvedValueOnce(me).mockResolvedValueOnce({ canManage: true });
  await press("Refresh");
  expect(node.textContent).not.toContain("Manage billing");
  expect(node.textContent).toContain("Could not refresh billing");
  await press("Refresh");
  expect(node.textContent).toContain("Manage billing");
});
it("does not open invalid session links", async () => {
  link = async () => ({ url: "invalid link" });
  await draw();
  await press("Manage billing");
  expect(env.open).not.toHaveBeenCalled();
  expect(env.alert).toHaveBeenCalledWith("Could not open billing");
});
it("does not surface a session link on an OS launch failure", async () => {
  env.open.mockRejectedValueOnce(new Error(url));
  await draw();
  await press("Manage billing");
  expect(node.textContent).toContain("Could not open billing");
  expect(node.textContent).not.toContain(url);
});
