// @vitest-environment jsdom
import type { McpServer, PluginInstallReceipt, PluginPreview } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  preview: vi.fn(),
  install: vi.fn(),
  list: vi.fn(),
  uninstall: vi.fn(),
  search: vi.fn(),
  servers: vi.fn(),
  update: vi.fn(),
  begin: vi.fn(),
  space: "space-a",
  generation: 1,
  session: 1,
  listeners: new Set<() => void>(),
}));
vi.mock("../../lib/rpc", () => ({
  createSpaceRpc: () => ({
    plugins: {
      preview: api.preview,
      install: api.install,
      list: api.list,
      uninstall: api.uninstall,
      search: api.search,
    },
    mcp: { servers: { list: api.servers, update: api.update }, oauth: { begin: api.begin } },
  }),
  currentRpcSessionGeneration: () => api.session,
  currentSpaceSelectionGeneration: () => api.generation,
  selectedSpaceId: () => api.space,
  isRpcRecoveryScopeCurrent: (scope: {
    spaceId: string;
    sessionGeneration: number;
    selectionGeneration: number;
  }) =>
    scope.spaceId === api.space &&
    scope.sessionGeneration === api.session &&
    scope.selectionGeneration === api.generation,
  subscribeSelectedSpace: (listener: () => void) => {
    api.listeners.add(listener);
    return () => api.listeners.delete(listener);
  },
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + (index ? values[index - 1] : "") + part, ""),
  }),
  Trans: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
}));

import { PluginInstallsPanel } from "./PluginInstallsPanel";

function listing(
  owned: PluginInstallReceipt[] = [],
  managed: { receipt: PluginInstallReceipt; ownerName: string | null }[] = [],
) {
  return { owned, managed };
}

const preview: PluginPreview = {
  source: `https://github.com/example/plugin/tree/${"a".repeat(40)}`,
  sourceSha: "a".repeat(40),
  digest: `sha256:${"b".repeat(64)}`,
  format: "agent-plugins",
  name: "Research plugin",
  description: "Synthetic instructions",
  version: null,
  skills: [
    {
      name: "research",
      description: "Find material",
      content: "---\nname: research\n---\n<script>do not execute</script>\nFull instructions",
    },
  ],
  mcpServers: [
    {
      name: "Research service",
      transport: "streamable_http",
      endpoint: "https://service.example.test/mcp",
      headerKeys: ["Authorization"],
    },
  ],
  skipped: [
    { kind: "mcp_stdio", name: "Local command", reason: "Local commands are not imported" },
  ],
};
const receipt: PluginInstallReceipt = {
  id: "install-one",
  clientNonce: "",
  source: preview.source,
  sourceSha: preview.sourceSha,
  digest: preview.digest,
  name: preview.name,
  status: "installed",
  revision: 1,
  installedAt: "2026-11-01T00:00:00.000Z",
  skills: [{ id: "skill-one", name: "research" }],
  mcpServers: [
    {
      id: "mcp-one",
      name: "Research service",
      endpoint: preview.mcpServers[0]!.endpoint,
      transport: "streamable_http",
    },
  ],
};
let root: Root;
let node: HTMLDivElement;
beforeEach(async () => {
  vi.clearAllMocks();
  api.space = "space-a";
  api.generation = 1;
  api.session = 1;
  api.listeners.clear();
  api.preview.mockResolvedValue(preview);
  api.search.mockResolvedValue({
    entries: [],
    nextCursor: null,
    unavailableRegistries: [],
    skippedEntries: 0,
  });
  api.servers.mockResolvedValue([]);
  api.list.mockResolvedValue(listing([]));
  api.install.mockImplementation(async (input: { clientNonce: string }) => ({
    ...receipt,
    clientNonce: input.clientNonce,
  }));
  api.uninstall.mockResolvedValue({
    ...receipt,
    clientNonce: "nonce-installed",
    status: "removed",
    revision: 3,
  });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => {
    root.render(<PluginInstallsPanel ownerKey="owner-a" spaceId="space-a" onClose={() => {}} />);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.restoreAllMocks();
});
function button(label: string) {
  const found = Array.from(node.querySelectorAll("button")).find(
    (item) => item.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function input(value: string) {
  await act(async () => {
    const field = node.querySelector<HTMLInputElement>('input[aria-label="Plugin GitHub URL"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}
async function openPreview() {
  await input("https://github.com/example/plugin");
  await click("Preview");
}

it("shows complete plain-text instructions, actual endpoint and skipped components before installation", async () => {
  await openPreview();
  expect(node.textContent).toContain("https://service.example.test/mcp");
  expect(node.textContent).toContain("Local commands are not imported");
  const instructions = node.querySelector("pre")!;
  expect(instructions.textContent).toBe(preview.skills[0]?.content);
  expect(node.querySelector("script")).toBeNull();
  expect(api.install).not.toHaveBeenCalled();
  await click("Install plugin");
  expect(api.install).toHaveBeenCalledWith(
    expect.objectContaining({
      source: preview.source,
      sourceSha: preview.sourceSha,
      digest: preview.digest,
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(node.textContent).toContain("Installed");
});

it("requires an explicit status check after a lost install reply and keeps its request nonce", async () => {
  api.install.mockRejectedValueOnce(new Error("reply lost"));
  await openPreview();
  await click("Install plugin");
  expect(node.textContent).toContain("Could not confirm installation.");
  expect(
    Array.from(node.querySelectorAll("button")).some((item) => item.textContent === "Retry"),
  ).toBe(false);
  await click("Check status");
  await click("Retry");
  expect(api.install.mock.calls[0]?.[0]).toEqual(api.install.mock.calls[1]?.[0]);
});

it("keeps one mutation for same-tick double clicks", async () => {
  let resolve!: (value: PluginInstallReceipt) => void;
  api.install.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await openPreview();
  const installButton = button("Install plugin");
  await act(async () => {
    installButton.click();
    installButton.click();
  });
  expect(api.install).toHaveBeenCalledTimes(1);
  const submitted = api.install.mock.calls[0]?.[0] as { clientNonce: string };
  await act(async () => resolve({ ...receipt, clientNonce: submitted.clientNonce }));
});

it("does not reset the draft on an unrelated parent rerender", async () => {
  await input("https://github.com/example/draft");
  await act(async () =>
    root.render(<PluginInstallsPanel ownerKey="owner-a" spaceId="space-a" onClose={() => {}} />),
  );
  expect(node.querySelector<HTMLInputElement>('input[aria-label="Plugin GitHub URL"]')!.value).toBe(
    "https://github.com/example/draft",
  );
});

it("aborts a late preview across Space A to B to A and preserves the new draft", async () => {
  let resolve!: (value: PluginPreview) => void;
  api.preview.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await input("https://github.com/example/old");
  await click("Preview");
  const options = api.preview.mock.calls[0]?.[1] as { signal: AbortSignal };
  await act(async () => {
    api.space = "space-b";
    api.generation += 1;
    root.render(<PluginInstallsPanel ownerKey="owner-a" spaceId="space-b" onClose={() => {}} />);
  });
  await act(async () => {
    api.space = "space-a";
    api.generation += 1;
    root.render(<PluginInstallsPanel ownerKey="owner-a" spaceId="space-a" onClose={() => {}} />);
  });
  await input("https://github.com/example/new");
  await act(async () => resolve(preview));
  expect(options.signal.aborted).toBe(true);
  expect(node.querySelector<HTMLInputElement>('input[aria-label="Plugin GitHub URL"]')!.value).toBe(
    "https://github.com/example/new",
  );
  expect(node.querySelector('[data-testid="plugin-preview"]')).toBeNull();
});

it("does not adopt a late install receipt after the account changes", async () => {
  let resolve!: (value: PluginInstallReceipt) => void;
  api.install.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await openPreview();
  await click("Install plugin");
  const submitted = api.install.mock.calls[0]?.[0] as { clientNonce: string };
  await act(async () => {
    api.session += 1;
    root.render(<PluginInstallsPanel ownerKey="owner-b" spaceId="space-a" onClose={() => {}} />);
  });
  await act(async () => resolve({ ...receipt, clientNonce: submitted.clientNonce }));
  expect(node.textContent).toContain("No plugins installed");
  expect(node.querySelector('[data-testid="plugin-preview"]')).toBeNull();
});

it("confirms removal and retries failed cleanup using the latest receipt", async () => {
  const installed = { ...receipt, clientNonce: "nonce-installed" };
  api.list.mockResolvedValue(listing([installed]));
  await click("Refresh");
  await click("Remove plugin");
  expect(api.uninstall).not.toHaveBeenCalled();
  api.uninstall.mockResolvedValueOnce({
    ...installed,
    status: "cleanup_failed" as const,
    revision: 3,
  });
  await click("Confirm removal");
  expect(node.textContent).toContain("Cleanup incomplete");
  api.uninstall.mockResolvedValueOnce({ ...installed, status: "removed", revision: 5 });
  await click("Retry cleanup");
  expect(api.uninstall.mock.calls[1]?.[0]).toEqual({
    installId: installed.id,
    expectedRevision: 3,
  });
  expect(node.textContent).toContain("No plugins installed");
});

it("keeps durable installation in progress check-only and renders a failed outcome without claiming success", async () => {
  let pending: PluginInstallReceipt | null = null;
  api.install.mockImplementation(async (value: { clientNonce: string }) => {
    pending = {
      ...receipt,
      clientNonce: value.clientNonce,
      status: "installing" as const,
      installedAt: null,
    };
    return pending;
  });
  api.list.mockImplementation(async () => listing(pending ? [pending] : []));
  await openPreview();
  await click("Install plugin");
  expect(node.textContent).toContain("Installation pending.");
  expect(
    Array.from(node.querySelectorAll("button")).some((item) => item.textContent === "Retry"),
  ).toBe(false);
  expect(
    Array.from(node.querySelectorAll("span")).some((item) => item.textContent === "Installed"),
  ).toBe(false);
  pending = { ...pending!, status: "failed", revision: 2 };
  await click("Check status");
  expect(node.textContent).toContain("Installation failed.");
  expect(api.install).toHaveBeenCalledTimes(1);
  await click("Preview again");
  expect(button("Install plugin")).toBeDefined();
});

it("never uses another plugin's pending confirmation when retrying cleanup", async () => {
  const first = { ...receipt, clientNonce: "first-nonce" };
  const second = {
    ...receipt,
    id: "install-two",
    name: "Second plugin",
    clientNonce: "second-nonce",
    status: "cleanup_failed" as const,
    revision: 3,
  };
  api.list.mockResolvedValue(listing([first, second]));
  api.uninstall.mockResolvedValue({ ...second, status: "removed", revision: 5 });
  await click("Refresh");
  await click("Remove plugin");
  await click("Retry cleanup");
  expect(api.uninstall).toHaveBeenCalledWith(
    { installId: "install-two", expectedRevision: 3 },
    expect.anything(),
  );
});

it("explicitly confirms cleanup of a persisted pending receipt after reopening", async () => {
  const pending = {
    ...receipt,
    clientNonce: "nonce-installed",
    status: "installing" as const,
    installedAt: null,
  };
  api.list.mockResolvedValue(listing([pending]));
  api.uninstall.mockResolvedValue({ ...pending, status: "removed", revision: 3 });
  await click("Refresh");
  expect(node.textContent).toContain("Installation pending.");
  await click("Remove plugin");
  expect(api.uninstall).not.toHaveBeenCalled();
  await click("Confirm removal");
  expect(api.uninstall).toHaveBeenCalledWith(
    { installId: pending.id, expectedRevision: 1 },
    expect.anything(),
  );
  expect(node.textContent).toContain("No plugins installed");
  expect(api.install).not.toHaveBeenCalled();
});

it("settles the current pending review after confirmed cleanup without replaying installation", async () => {
  let pending: PluginInstallReceipt | null = null;
  api.install.mockImplementation(async (value: { clientNonce: string }) => {
    pending = {
      ...receipt,
      clientNonce: value.clientNonce,
      status: "installing" as const,
      installedAt: null,
    };
    return pending;
  });
  api.uninstall.mockImplementation(async () => ({ ...pending!, status: "removed", revision: 3 }));
  await openPreview();
  await click("Install plugin");
  await click("Remove plugin");
  await click("Confirm removal");
  expect(node.textContent).toContain("This installation was removed.");
  expect(node.textContent).not.toContain("Installation pending.");
  expect(api.install).toHaveBeenCalledTimes(1);
  expect(api.uninstall).toHaveBeenCalledTimes(1);
});

it("disables unrelated cleanup while an installation acknowledgement is unknown", async () => {
  const pending = {
    ...receipt,
    clientNonce: "old-nonce",
    status: "installing" as const,
    installedAt: null,
  };
  api.list.mockResolvedValue(listing([pending]));
  await click("Refresh");
  expect(button("Remove plugin").disabled).toBe(false);
  api.install.mockRejectedValueOnce(new Error("reply lost"));
  await openPreview();
  await click("Install plugin");
  expect(button("Remove plugin").disabled).toBe(true);
  await click("Remove plugin");
  expect(api.uninstall).not.toHaveBeenCalled();
  await click("Check status");
  expect(button("Remove plugin").disabled).toBe(true);
  expect(api.uninstall).not.toHaveBeenCalled();
});

it.each(["Alex", null])(
  "lets an owner confirm removal of a member installation attributed to %s",
  async (ownerName) => {
    const managed = {
      ...receipt,
      id: "member-install",
      clientNonce: "member-nonce",
      name: "Member plugin",
    };
    api.list.mockResolvedValue(listing([], [{ receipt: managed, ownerName }]));
    api.uninstall.mockResolvedValue({ ...managed, status: "removed", revision: 3 });
    await click("Refresh");
    expect(node.textContent).toContain(`Installed by ${ownerName ?? "Another member"}`);
    await openPreview();
    await click("Remove plugin");
    expect(api.uninstall).not.toHaveBeenCalled();
    await click("Confirm removal");
    expect(api.uninstall).toHaveBeenCalledWith(
      { installId: managed.id, expectedRevision: 1 },
      expect.anything(),
    );
    expect(node.textContent).not.toContain("Member plugin");
    expect(button("Install plugin")).toBeDefined();
    expect(api.install).not.toHaveBeenCalled();
  },
);

it("shows a member only owned installations and clears an obsolete management confirmation", async () => {
  const managed = {
    ...receipt,
    id: "member-install",
    clientNonce: "member-nonce",
    name: "Member plugin",
  };
  const own = { ...receipt, clientNonce: "own-nonce" };
  api.list.mockResolvedValue(listing([own], [{ receipt: managed, ownerName: "Alex" }]));
  await click("Refresh");
  const row = node.querySelector('article[aria-label="Member plugin"]')!;
  await act(async () => (row.querySelector("button")! as HTMLButtonElement).click());
  api.list.mockResolvedValue(listing([own]));
  await click("Refresh");
  expect(node.textContent).not.toContain("Member plugin");
  expect(node.textContent).not.toContain("Installed by");
  expect(api.uninstall).not.toHaveBeenCalled();
});

it("does not restore a revoked member row when cleanup replies after a concurrent refresh", async () => {
  const managed = {
    ...receipt,
    id: "member-install",
    clientNonce: "member-nonce",
    name: "Member plugin",
  };
  api.list.mockResolvedValue(listing([], [{ receipt: managed, ownerName: "Alex" }]));
  await click("Refresh");
  let resolveRead!: (value: ReturnType<typeof listing>) => void;
  let resolveWrite!: (value: PluginInstallReceipt) => void;
  api.list.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolveRead = done;
      }),
  );
  api.uninstall.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolveWrite = done;
      }),
  );
  await click("Refresh");
  await click("Remove plugin");
  await click("Confirm removal");
  await act(async () => resolveRead(listing()));
  await act(async () => resolveWrite({ ...managed, status: "cleanup_failed", revision: 3 }));
  expect(node.textContent).not.toContain("Member plugin");
  expect(node.textContent).not.toContain("Installed by");
  expect(node.textContent).toContain("No plugins installed");
  expect(api.uninstall).toHaveBeenCalledTimes(1);
});

const guideReceipt = { ...receipt, clientNonce: "nonce-installed" };
const serverFixture = {
  id: "mcp-one",
  spaceId: "space-a",
  slug: "research",
  name: "Research service",
  description: "",
  transport: "streamable_http" as const,
  endpoint: preview.mcpServers[0]!.endpoint,
  command: null,
  args: [],
  envKeys: [],
  headerKeys: ["Authorization", "X-Workspace"],
  hasSecret: true,
  oauthStatus: "none" as const,
  enabled: false,
  verbatimResults: false,
  allowServerGuidance: false,
  guidanceChanged: false,
  botScope: "all" as const,
  botIds: [],
  allowAllTools: false,
  allowedTools: [],
  revision: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};
async function fillField(label: string, value: string) {
  await act(async () => {
    const field = node.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("uses registry entries only to request the existing pinned review", async () => {
  api.search.mockResolvedValue({
    entries: [
      {
        id: "registry-one",
        name: "Research listing",
        description: "Registry description",
        source: "https://github.com/example/discovered",
        installedSource: "https://github.com/example/discovered",
        registry: "Cursor",
        keywords: [],
      },
    ],
    nextCursor: null,
    unavailableRegistries: ["xAI"],
    skippedEntries: 0,
  });
  await fillField("Search plugins", "research");
  await click("Search");
  expect(api.search.mock.calls[0]?.[0]).toEqual({ query: "research" });
  expect(node.textContent).toContain("Some registries are unavailable.");
  const result = node.querySelector<HTMLButtonElement>(
    'button[aria-label="Preview Research listing"]',
  )!;
  await act(async () => result.click());
  expect(api.preview.mock.calls[0]?.[0]).toEqual({
    source: "https://github.com/example/discovered",
  });
  expect(node.textContent).toContain("Full instructions");
  expect(api.install).not.toHaveBeenCalled();
  expect(api.update).not.toHaveBeenCalled();
});
it("guides an owned imported server with explicit secret-preserving enable and named header updates", async () => {
  let current = serverFixture;
  api.list.mockResolvedValue(listing([guideReceipt]));
  api.servers.mockImplementation(async () => [
    current,
    { ...serverFixture, id: "unrelated", name: "Unrelated" },
  ]);
  api.update.mockImplementation(async ({ connection }) => {
    current = { ...current, enabled: connection.enabled, revision: current.revision + 1 };
    return current;
  });
  await click("Refresh");
  await click("Set up connections");
  expect(node.textContent).not.toContain("Unrelated");
  expect(button("Enable connection")).toBeTruthy();
  expect(api.update).not.toHaveBeenCalled();
  await click("Enable connection");
  expect(api.update.mock.calls[0]?.[0]).toEqual({
    id: serverFixture.id,
    connection: { revision: 1, enabled: true },
  });
  await click("Edit credentials");
  await fillField("Authorization", "fake-replacement");
  await click("Save credentials");
  expect(api.update.mock.calls[1]?.[0]).toEqual({
    id: serverFixture.id,
    connection: {
      revision: 2,
      enabled: true,
      headerUpdates: { Authorization: "fake-replacement" },
    },
  });
  expect(node.querySelector('input[aria-label="Authorization"]')).toBeNull();
  expect(JSON.stringify(api.update.mock.calls)).not.toContain('"X-Workspace":');
});
it("keeps sign-in uncertain until the exact server is read back as connected", async () => {
  vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
  let current: McpServer = { ...serverFixture, enabled: true };
  api.list.mockResolvedValue(listing([guideReceipt]));
  api.servers.mockImplementation(async () => [current]);
  api.begin.mockResolvedValue({ status: "already_connected" });
  await click("Refresh");
  await click("Set up connections");
  await click("Sign in");
  expect(node.textContent).toContain("Could not confirm sign-in.");
  expect(node.textContent).not.toContain("Connected");
  current = { ...current, oauthStatus: "connected" };
  await click("Check status");
  expect(node.textContent).toContain("Connected");
});
it("never offers connection configuration for an installation managed for another member", async () => {
  api.list.mockResolvedValue(listing([], [{ receipt: guideReceipt, ownerName: "Alex" }]));
  await click("Refresh");
  expect(node.textContent).toContain("Installed by Alex");
  expect(node.textContent).not.toContain("Set up connections");
  expect(api.servers).not.toHaveBeenCalled();
});
it("clears mounted secret drafts and aborts setup when the selected Space changes", async () => {
  api.list.mockResolvedValue(listing([guideReceipt]));
  api.servers.mockResolvedValue([serverFixture]);
  await click("Refresh");
  await click("Set up connections");
  await click("Edit credentials");
  await fillField("Authorization", "fake-unsaved");
  await act(async () => {
    api.space = "space-b";
    api.generation += 1;
    for (const listener of api.listeners) listener();
  });
  expect(node.querySelector('input[aria-label="Authorization"]')).toBeNull();
  expect(api.update).not.toHaveBeenCalled();
});

it("lets a server without predefined headers save an explicitly named credential", async () => {
  const current = { ...serverFixture, headerKeys: [] };
  api.list.mockResolvedValue(listing([guideReceipt]));
  api.servers.mockResolvedValue([current]);
  api.update.mockResolvedValue({ ...current, revision: 2, headerKeys: ["X-Api-Key"] });
  await click("Refresh");
  await click("Set up connections");
  await click("Add header");
  await fillField("Header name", "X-Api-Key");
  await fillField("Header value", "fake-explicit-key");
  await click("Save credentials");
  expect(api.update.mock.calls[0]?.[0]).toEqual({
    id: current.id,
    connection: {
      revision: 1,
      enabled: false,
      headerUpdates: { "X-Api-Key": "fake-explicit-key" },
    },
  });
  expect(node.querySelector('input[aria-label="Header value"]')).toBeNull();
});

it("requires status readback before offering sign-in for an unread credential", async () => {
  api.list.mockResolvedValue(listing([guideReceipt]));
  api.servers.mockResolvedValue([{ ...serverFixture, enabled: true, oauthStatus: "unknown" }]);
  await click("Refresh");
  await click("Set up connections");
  expect(node.textContent).toContain("Connection status unavailable.");
  expect([...node.querySelectorAll("button")].some((item) => item.textContent === "Sign in")).toBe(
    false,
  );
  expect(api.begin).not.toHaveBeenCalled();
  api.servers.mockResolvedValue([{ ...serverFixture, enabled: true }]);
  await click("Check status");
  expect(button("Sign in")).toBeTruthy();
});

it("distinguishes unavailable registry results from a healthy empty catalog", async () => {
  api.search.mockResolvedValue({
    entries: [],
    nextCursor: null,
    unavailableRegistries: ["Cursor", "xAI"],
    skippedEntries: 0,
  });
  await click("Search");
  expect(node.textContent).toContain("Some registries are unavailable.");
  expect(node.textContent).not.toContain("No plugins found");
  api.search.mockResolvedValue({
    entries: [],
    nextCursor: null,
    unavailableRegistries: [],
    skippedEntries: 0,
  });
  await click("Search");
  expect(node.textContent).toContain("No plugins found");
  expect(node.textContent).not.toContain("Some registries are unavailable.");
});
