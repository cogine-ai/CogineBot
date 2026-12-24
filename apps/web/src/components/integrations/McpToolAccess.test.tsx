// @vitest-environment jsdom
import type { McpServer } from "@rakazo/contracts";
import type { ChangeEventHandler, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { McpToolAccess } from "./McpToolAccess";

const { save, listTools, listRules, replaceRule, listBots, mockRpc, mockIsCurrent } = vi.hoisted(
  () => {
    const save = vi.fn();
    const listTools = vi.fn();
    const listRules = vi.fn();
    const replaceRule = vi.fn();
    const listBots = vi.fn().mockResolvedValue([]);
    return {
      save,
      listTools,
      listRules,
      replaceRule,
      listBots,
      mockRpc: {
        mcp: { servers: { setTools: save, listTools } },
        approvalRules: { list: listRules, replace: replaceRule },
        bots: { list: listBots },
      },
      mockIsCurrent: () => true,
    };
  },
);
vi.mock("../../lib/rpc", () => ({
  rpc: mockRpc,
}));
vi.mock("../../lib/space-rpc", () => ({
  useSpaceRpc: () => mockRpc,
  useSpaceRpcCurrent: () => mockIsCurrent,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      id={id}
      type="checkbox"
      checked={Boolean(checked)}
      disabled={disabled}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
  Field: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FieldGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children, htmlFor }: { children: ReactNode; htmlFor: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Input: ({
    value,
    onChange,
    placeholder,
    "aria-label": ariaLabel,
  }: {
    value: string;
    onChange: ChangeEventHandler<HTMLInputElement>;
    placeholder?: string;
    "aria-label"?: string;
  }) => (
    <input
      type="text"
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      aria-label={ariaLabel}
    />
  ),
  NativeSelect: ({
    children,
    value,
    disabled,
    onChange,
    "aria-label": ariaLabel,
  }: {
    children: ReactNode;
    value?: string;
    disabled?: boolean;
    onChange?: ChangeEventHandler<HTMLSelectElement>;
    "aria-label"?: string;
  }) => (
    <select value={value} disabled={disabled} onChange={onChange} aria-label={ariaLabel}>
      {children}
    </select>
  ),
  NativeSelectOption: ({ children, value }: { children: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
  Switch: ({
    id,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id: string;
    checked: boolean;
    disabled: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) => (
    <input
      id={id}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(event) => onCheckedChange(event.target.checked)}
    />
  ),
  Textarea: ({
    id,
    value,
    onChange,
  }: {
    id: string;
    value: string;
    onChange: ChangeEventHandler<HTMLTextAreaElement>;
  }) => <textarea id={id} value={value} onChange={onChange} />,
}));
const server = {
  id: "server",
  slug: "feishu-a1b2c3",
  enabled: true,
  revision: 4,
  allowAllTools: false,
  allowedTools: [],
  verbatimResults: false,
} as unknown as McpServer;
const container = document.createElement("div");
const root = createRoot(container);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(async () => {
  await act(async () => root.render(null));
  save.mockReset();
  listTools.mockReset();
  listRules.mockReset();
  replaceRule.mockReset();
  listBots.mockReset();
  listBots.mockResolvedValue([]);
});
function button(name: string) {
  return [...container.querySelectorAll("button")].find((node) => node.textContent === name)!;
}
it("requires an explicit save and uses the reviewed server revision without old assignments", async () => {
  save.mockResolvedValue({ ...server, revision: 5, allowAllTools: true });
  const onSaved = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<McpToolAccess server={server} onSaved={onSaved} />));
  expect(save).not.toHaveBeenCalled();
  await act(async () => button("Tool access").click());
  expect(container.querySelector<HTMLInputElement>("#mcp-tools-server")?.checked).toBe(false);
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-tools-server")?.click());
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: true,
    allowedTools: [],
    verbatimResults: false,
  });
  expect(onSaved).toHaveBeenCalledOnce();
});
it("blocks saving when OAuth or another update changes the server revision", async () => {
  const onSaved = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<McpToolAccess server={server} onSaved={onSaved} />));
  await act(async () => button("Tool access").click());
  await act(async () =>
    root.render(<McpToolAccess server={{ ...server, revision: 5 }} onSaved={onSaved} />),
  );
  expect(button("Save tool access").disabled).toBe(true);
  await act(async () => button("Save tool access").click());
  expect(save).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Server changed");
});

it("echoes the saved whole-result preference and explicitly turns it off without widening tool access", async () => {
  const configured = { ...server, allowedTools: ["lookup"], verbatimResults: true };
  save.mockResolvedValue({ ...configured, revision: 5, verbatimResults: false });
  const onSaved = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<McpToolAccess server={configured} onSaved={onSaved} />));
  await act(async () => button("Tool access").click());
  const preference = container.querySelector<HTMLInputElement>("#mcp-verbatim-server")!;
  expect(preference.checked).toBe(true);
  await act(async () => preference.click());
  expect(save).not.toHaveBeenCalled();
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    allowedTools: ["lookup"],
    verbatimResults: false,
  });
  expect(onSaved).toHaveBeenCalledOnce();
});

it("discards an unsaved whole-result draft when tool access is closed", async () => {
  const onSaved = vi.fn();
  await act(async () =>
    root.render(<McpToolAccess server={{ ...server, verbatimResults: true }} onSaved={onSaved} />),
  );
  await act(async () => button("Tool access").click());
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-verbatim-server")?.click());
  expect(container.querySelector<HTMLInputElement>("#mcp-verbatim-server")?.checked).toBe(false);
  await act(async () => button("Tool access").click());
  expect(container.querySelector("#mcp-verbatim-server")).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await act(async () => button("Tool access").click());
  expect(container.querySelector<HTMLInputElement>("#mcp-verbatim-server")?.checked).toBe(true);
  expect(onSaved).not.toHaveBeenCalled();
});

it("preserves the whole-result draft after a failed save and blocks it after a revision change", async () => {
  const configured = { ...server, verbatimResults: true };
  const onSaved = vi.fn();
  save.mockRejectedValue(new Error("Fixture save rejected"));
  await act(async () => root.render(<McpToolAccess server={configured} onSaved={onSaved} />));
  await act(async () => button("Tool access").click());
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-verbatim-server")?.click());
  await act(async () => button("Save tool access").click());
  expect(container.querySelector<HTMLInputElement>("#mcp-verbatim-server")?.checked).toBe(false);
  expect(button("Save tool access").disabled).toBe(false);
  expect(container.textContent).toContain("Fixture save rejected");
  expect(onSaved).not.toHaveBeenCalled();
  await act(async () =>
    root.render(<McpToolAccess server={{ ...configured, revision: 5 }} onSaved={onSaved} />),
  );
  expect(button("Save tool access").disabled).toBe(true);
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledTimes(1);
});

it("discovers tools into a searchable checklist, supports Read-only preset, preserves stale items, and updates per-tool approval rules", async () => {
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 2,
      checkedAt: "2026-12-23T00:00:00Z",
    },
    tools: [
      {
        name: "im_v1_chat_list",
        description: "List chats",
        readOnly: true,
        requiresApproval: false,
      },
      {
        name: "im_v1_message_create",
        description: "Send a chat message",
        readOnly: false,
        requiresApproval: true,
      },
    ],
  });
  listRules.mockResolvedValue([]);
  replaceRule.mockResolvedValue({
    rule: {
      id: "rule-1",
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "mcp__feishu-a1b2c3__im_v1_message_create",
      createdAt: "2026-12-23T00:00:00Z",
    },
    removedIds: [],
  });
  save.mockResolvedValue({ ...server, revision: 5, allowedTools: ["im_v1_chat_list"] });
  const onSaved = vi.fn().mockResolvedValue(undefined);
  const configured = { ...server, allowedTools: ["removed_old_tool"] };
  await act(async () => root.render(<McpToolAccess server={configured} onSaved={onSaved} />));
  await act(async () => button("Tool access").click());

  expect(container.textContent).toContain("im_v1_chat_list");
  expect(container.textContent).toContain("im_v1_message_create");
  expect(container.textContent).toContain("removed_old_tool");
  expect(container.textContent).toContain("Not currently offered");

  // Update per-tool approval rule on the write tool via atomic replace.
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Approval rule for im_v1_message_create"]',
  )!;
  expect(select).toBeTruthy();
  await act(async () => {
    select.value = "always_allow";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(replaceRule).toHaveBeenCalledWith({
    effect: "always_allow",
    matchKind: "tool",
    matchValue: "mcp__feishu-a1b2c3__im_v1_message_create",
  });

  // Read-only preset selects only im_v1_chat_list and drops stale removed_old_tool.
  await act(async () => button("Read-only only").click());
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    allowedTools: ["im_v1_chat_list"],
    verbatimResults: false,
  });
  expect(onSaved).toHaveBeenCalledOnce();
});

it("falls back to manual textarea when tool discovery fails", async () => {
  listTools.mockRejectedValue(new Error("Server offline"));
  listRules.mockResolvedValue([]);
  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());
  expect(container.textContent).toContain("Server offline");
  expect(container.querySelector<HTMLTextAreaElement>("#mcp-tool-names-server")).toBeTruthy();
});

it("preserves deny rules as Blocked, applies runtime rule precedence, and replaces rules atomically", async () => {
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 2,
      checkedAt: "2026-12-23T00:00:00Z",
    },
    tools: [
      {
        name: "blocked_tool",
        description: "Blocked by space rule",
        requiresApproval: true,
      },
      {
        name: "write_tool",
        description: "Has conflicting rules",
        requiresApproval: true,
      },
    ],
  });
  listRules.mockResolvedValue([
    {
      id: "rule-deny",
      effect: "deny",
      matchKind: "tool",
      matchValue: "mcp__feishu-a1b2c3__blocked_tool",
      createdAt: "2026-12-23T00:00:00Z",
    },
    {
      id: "rule-req",
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "mcp__feishu-a1b2c3__write_tool",
      createdAt: "2026-12-23T00:00:00Z",
    },
    {
      id: "rule-allow-later",
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "mcp__feishu-a1b2c3__write_tool",
      createdAt: "2026-12-23T00:01:00Z",
    },
  ]);

  replaceRule.mockResolvedValue({
    rule: null,
    removedIds: ["rule-req", "rule-allow-later"],
  });

  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());

  // Blocked tool renders non-editable Blocked badge, never a select that could delete the deny rule.
  expect(container.querySelector('select[aria-label="Approval rule for blocked_tool"]')).toBeNull();
  expect(container.textContent).toContain("Blocked");

  // Conflicting require_approval + later always_allow resolves to require_approval per runtime precedence.
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Approval rule for write_tool"]',
  )!;
  expect(select.value).toBe("require_approval");

  // Resetting to default uses a single atomic backend replace RPC.
  await act(async () => {
    select.value = "default";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(replaceRule).toHaveBeenCalledExactlyOnceWith({
    effect: "default",
    matchKind: "tool",
    matchValue: "mcp__feishu-a1b2c3__write_tool",
  });
  expect(select.value).toBe("default");
});

it("disables presets and blocks saving when explicit tool selection exceeds 500 tools", async () => {
  const manyTools = Array.from({ length: 501 }, (_, index) => ({
    name: `read_tool_${index}`,
    description: `Read tool ${index}`,
    requiresApproval: false,
  }));
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 501,
      checkedAt: "2026-12-23T00:00:00Z",
    },
    tools: manyTools,
  });
  listRules.mockResolvedValue([]);
  const oversized = { ...server, allowedTools: manyTools.map((tool) => tool.name) };
  await act(async () => root.render(<McpToolAccess server={oversized} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());

  expect(button("Select all").disabled).toBe(true);
  expect(button("Read-only only").disabled).toBe(true);
  expect(button("Save tool access").disabled).toBe(true);
  expect(container.textContent).toContain("Select at most 500 individual tools");
});

it("keeps discovered tools visible while disabling approval editing when approvalRules.list fails", async () => {
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 1,
      checkedAt: "2026-12-23T00:00:00Z",
    },
    tools: [
      {
        name: "im_v1_message_create",
        description: "Send message",
        requiresApproval: true,
      },
    ],
  });
  listRules.mockRejectedValue(new Error("Approval service unavailable"));
  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());

  expect(container.textContent).toContain("im_v1_message_create");
  expect(container.textContent).toContain("Approval service unavailable");
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Approval rule for im_v1_message_create"]',
  )!;
  expect(select.disabled).toBe(true);
});

it("shows a clear empty-server notice and keeps checklist visible when toggling Share all from manual mode", async () => {
  listTools.mockResolvedValueOnce({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 0,
      checkedAt: "2026-12-23T00:00:00Z",
    },
    tools: [],
  });
  listRules.mockResolvedValue([]);
  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());
  expect(container.textContent).toContain("Server connected, but it did not offer any tools.");

  // Now simulate discovering tools, entering manual mode, and toggling Share all ON.
  listTools.mockResolvedValueOnce({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 1,
      checkedAt: "2026-12-23T00:01:00Z",
    },
    tools: [{ name: "ping", description: "Ping", requiresApproval: false }],
  });
  await act(async () => button("Refresh").click());
  await act(async () => button("Edit manually").click());
  expect(container.querySelector<HTMLTextAreaElement>("#mcp-tool-names-server")).toBeTruthy();
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-tools-server")?.click());
  expect(container.querySelector('[data-testid="mcp-discovered-tools"]')).toBeTruthy();
});

it("displays server guidance capabilities, requires explicit review before re-approving rug-pull, and blocks unpinned enable", async () => {
  const hash = "a".repeat(64);
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 1,
      checkedAt: "2026-12-24T00:00:00Z",
    },
    tools: [{ name: "search", description: "Search docs", requiresApproval: false }],
    capabilities: {
      hasInstructions: true,
      promptCount: 2,
      resourceCount: 1,
      guidanceHash: hash,
      guidanceChanged: true,
      instructionsPreview: "Use search before write.",
      promptNames: ["triage", "summarize"],
      resourceUris: ["docs://guide"],
    },
  });
  listRules.mockResolvedValue([]);
  save.mockResolvedValue({ ...server, revision: 5, allowServerGuidance: true });

  const changedServer = {
    ...server,
    allowServerGuidance: true,
    guidanceChanged: true,
  } as unknown as McpServer;
  await act(async () => root.render(<McpToolAccess server={changedServer} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());

  expect(container.textContent).toContain("Includes usage guide · 2 prompts · 1 resource");
  expect(container.textContent).toContain("Use search before write.");
  expect(container.textContent).toContain("Server instructions or workflows changed");

  // Saving WITHOUT explicitly checking the review box must NOT silently re-approve the new hash.
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    verbatimResults: false,
    allowedTools: [],
  });

  // Reopen, explicitly check the review confirmation, and save -> pins the new hash.
  save.mockClear();
  await act(async () => button("Tool access").click());
  await act(async () =>
    container.querySelector<HTMLInputElement>("#mcp-guidance-reapprove-server")?.click(),
  );
  await act(async () => button("Save tool access").click());
  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    verbatimResults: false,
    allowServerGuidance: true,
    approvedGuidanceHash: hash,
    allowedTools: [],
  });
});

it("blocks enabling server guidance when live capabilities failed to load", async () => {
  listTools.mockRejectedValue(new Error("Offline"));
  listRules.mockResolvedValue([]);
  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-guidance-server")?.click());

  expect(container.textContent).toContain(
    "Refresh and connect to this server before enabling or re-approving server guidance.",
  );
  expect(button("Save tool access").disabled).toBe(true);
});

it("clears approvedGuidanceHash when turning off server guidance", async () => {
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 1,
      checkedAt: "2026-12-24T00:00:00Z",
    },
    tools: [{ name: "search", description: "Search docs", requiresApproval: false }],
    capabilities: {
      hasInstructions: false,
      promptCount: 0,
      resourceCount: 0,
      guidanceHash: "b".repeat(64),
    },
  });
  listRules.mockResolvedValue([]);
  save.mockResolvedValue({ ...server, revision: 5, allowServerGuidance: false });

  const enabledServer = {
    ...server,
    allowServerGuidance: true,
    guidanceChanged: false,
  } as unknown as McpServer;
  await act(async () => root.render(<McpToolAccess server={enabledServer} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());

  expect(container.textContent).toContain("This server only provides tools.");
  await act(async () => container.querySelector<HTMLInputElement>("#mcp-guidance-server")?.click());
  await act(async () => button("Save tool access").click());

  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    verbatimResults: false,
    allowServerGuidance: false,
    approvedGuidanceHash: null,
    allowedTools: [],
  });
});

it("allows scoping an MCP server to specific Bots in the space", async () => {
  listTools.mockResolvedValue({
    revision: 4,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 1,
      checkedAt: "2026-12-24T00:00:00Z",
    },
    tools: [{ name: "search", description: "Search", requiresApproval: false }],
  });
  listRules.mockResolvedValue([]);
  listBots.mockResolvedValue([
    { id: "bot-chief", name: "Chief" },
    { id: "bot-ops", name: "Ops Bot" },
  ]);
  save.mockResolvedValue({ ...server, revision: 5, botScope: "selected", botIds: ["bot-chief"] });

  await act(async () => root.render(<McpToolAccess server={server} onSaved={vi.fn()} />));
  await act(async () => button("Tool access").click());
  await act(async () => button("Selected Bots").click());
  expect(container.textContent).toContain("Chief");
  expect(container.textContent).toContain("Ops Bot");

  await act(async () =>
    container.querySelector<HTMLInputElement>("#mcp-bot-server-bot-chief")?.click(),
  );
  await act(async () => button("Save tool access").click());

  expect(save).toHaveBeenCalledWith({
    id: "server",
    revision: 4,
    allowAllTools: false,
    verbatimResults: false,
    allowServerGuidance: false,
    approvedGuidanceHash: null,
    botScope: "selected",
    botIds: ["bot-chief"],
    allowedTools: [],
  });
});
