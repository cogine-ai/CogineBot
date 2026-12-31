// @vitest-environment jsdom

import { buildSkillMd } from "@rakazo/core";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SharedSkills from "../app/(settings)/shared-skills";

const state = vi.hoisted(() => ({
  space: "space-b",
  generation: 0,
  focused: true,
  rpc: vi.fn(),
  alert: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock("./api", () => ({
  rpc: state.rpc,
  captureApiRequestContext: async () => ({
    apiBase: "https://api.example.test",
    sessionGeneration: state.generation,
    headers: { "x-rakazo-space-id": "space-a" },
  }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => state.generation,
  mobileScopeKey: () => String(state.generation),
  isMobileScopeCurrent: (value: number) => value === state.generation,
  subscribeMobileScope: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ spaceId: state.space }),
  useIsFocused: () => state.focused,
  Stack: {
    Screen: ({
      options,
    }: {
      options: {
        headerRight?: () => ReactNode;
        headerSearchBarOptions?: {
          onChangeText: (event: { nativeEvent: { text: string } }) => void;
        };
      };
    }) => (
      <>
        {options.headerRight?.()}
        <input
          aria-label="Search"
          onInput={(e) =>
            options.headerSearchBarOptions?.onChangeText({
              nativeEvent: { text: e.currentTarget.value },
            })
          }
        />
      </>
    ),
  },
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Alert: { alert: state.alert },
    View: view,
    ScrollView: view,
    Text: view,
    Modal: view,
    KeyboardAvoidingView: view,
    ActivityIndicator: () => <span role="progressbar" />,
    Platform: { OS: "android" },
    Pressable: ({
      children,
      onPress,
      disabled,
    }: {
      children?: ReactNode;
      onPress: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
    TextInput: (props: {
      accessibilityLabel: string;
      value: string;
      editable?: boolean;
      onChangeText: (s: string) => void;
    }) => (
      <textarea
        aria-label={props.accessibilityLabel}
        value={props.value}
        disabled={props.editable === false}
        onInput={(e) => props.onChangeText(e.currentTarget.value)}
      />
    ),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ fontScale: 1 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: (make: () => unknown) => make(),
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/native-switch", () => ({ NativeSwitch: () => null }));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: (props: {
    label?: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    busy?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={props.disabled || props.busy} onClick={props.onPress}>
      {props.label ?? props.accessibilityLabel}
    </button>
  ),
}));

const fields = { name: "report", description: "Daily summary", body: "Use bullet points." };
const skill = {
  ...fields,
  id: "one",
  source: "user",
  readOnly: false,
  content: buildSkillMd({ ...fields, frontmatter: { category: "reports" } }),
  createdAt: "2026-10-21T00:00:00Z",
  updatedAt: "2026-10-21T00:00:00Z",
};
let root: Root;
let container: HTMLDivElement;

const render = async () => act(async () => root.render(<SharedSkills />));
function button(title: string) {
  const found = [...container.querySelectorAll("button")].find((element) =>
    element.textContent?.startsWith(title),
  );
  if (!found) throw new Error(`Missing ${title} in ${container.textContent}`);
  return found;
}
const press = (title: string) => act(async () => button(title).click());
function field(label: string) {
  return container.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
}
async function fill(label: string, value: string) {
  await act(async () => {
    const input = field(label);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const destructive = () =>
  state.alert.mock.calls
    .at(-1)?.[2]
    .find((item: { style: string }) => item.style === "destructive")
    .onPress();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.space = "space-b";
  state.generation = 0;
  state.focused = true;
  state.alert.mockReset();
  state.rpc.mockReset().mockImplementation(async (proc) => {
    if (proc === "me") return { spaceId: state.space };
    if (proc === "agentSkills/list") return [skill];
    if (proc === "agentSkills/get") return skill;
    throw new Error(proc);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("creates and edits through structured fields, then confirms deletion in the same Space", async () => {
  let saved: typeof skill | undefined;
  state.rpc.mockImplementation(async (proc, input) => {
    if (proc === "me") return { spaceId: state.space };
    if (proc === "agentSkills/list") return saved ? [saved] : [];
    if (proc === "agentSkills/get") return saved;
    if (proc === "agentSkills/create" || proc === "agentSkills/update") {
      saved = { ...skill, ...input, content: buildSkillMd({ ...fields, ...input }) };
      return saved;
    }
    if (proc === "agentSkills/remove") {
      saved = undefined;
      return { ok: true };
    }
    throw new Error(proc);
  });
  await render();
  await press("New skill");
  expect(button("Save").disabled).toBe(true);
  await fill("Skill name", fields.name);
  await fill("Description", fields.description);
  await fill("Instructions", fields.body);
  await act(async () => {
    button("Save").click();
    button("Save").click();
  });
  await press("report");
  expect(field("Instructions").value).toBe(fields.body);
  await fill("Skill name", "weekly");
  await press("Save");
  await press("weekly");
  await press("Delete skill");
  expect(saved?.name).toBe("weekly");
  await act(async () => destructive());
  expect(container.textContent).toContain("No skills yet");
  const calls = state.rpc.mock.calls;
  expect(
    calls.filter(([proc]) => /create|update|remove/.test(proc)).map(([proc, body]) => [proc, body]),
  ).toEqual([
    ["agentSkills/create", fields],
    [
      "agentSkills/update",
      { skillId: skill.id, name: "weekly", expectedUpdatedAt: skill.updatedAt },
    ],
    ["agentSkills/remove", { skillId: skill.id, expectedUpdatedAt: skill.updatedAt }],
  ]);
  for (const call of calls)
    expect(call[2].requestContext.headers["x-rakazo-space-id"]).toBe(state.space);
});

it.each(["builtin", "plugin", "user"])(
  "keeps a read-only %s recipe view-only even if one response disagrees",
  async (source) => {
    const original = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (proc) => {
      if (proc === "agentSkills/list") return [{ ...skill, source, readOnly: true }];
      if (proc === "agentSkills/get") return { ...skill, source, readOnly: false };
      return original(proc);
    });
    await render();
    await press("report");
    expect(container.textContent).toContain(fields.body);
    expect(container.textContent).not.toContain("category:");
    await press("SKILL.md");
    expect(container.textContent).toContain(skill.content);
    await press("Instructions");
    expect(container.textContent).not.toContain("category:");
    expect(container.textContent).not.toContain("Delete skill");
    expect(container.textContent).not.toContain("Save");
    expect(field("Instructions")).toBeNull();
  },
);

it("filters locally, rejects mismatched details and ignores a late response after changing Spaces", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const original = state.rpc.getMockImplementation()!;
  let calls = 0;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "agentSkills/get") return ++calls === 1 ? { ...skill, id: "foreign" } : pending;
    if (proc === "agentSkills/list" && state.space === "space-c") return [];
    return original(proc);
  });
  await render();
  await fill("Search", "none");
  expect(container.textContent).toContain("No results");
  await fill("Search", "SUMMarY");
  await press("report");
  expect(field("Instructions")).toBeNull();
  expect(container.textContent).toContain("Could not load skill");
  await press("Retry");
  state.space = "space-c";
  await render();
  await act(async () => finish(skill));
  expect(container.textContent).not.toContain("report");
  expect(field("Instructions")).toBeNull();
});

it("retains failed drafts and never treats an incomplete save response as success", async () => {
  const original = state.rpc.getMockImplementation()!;
  let writes = 0;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "agentSkills/update") {
      if (++writes === 1) throw Object.assign(new Error("duplicate"), { code: "CONFLICT" });
      return { id: skill.id };
    }
    return original(proc);
  });
  await render();
  await press("report");
  await fill("Skill name", "duplicate");
  await press("Save");
  expect(container.textContent).toContain("A skill with this name already exists.");
  await fill("Skill name", "weekly");
  await press("Save");
  expect(container.textContent).toContain("Could not save");
  expect(field("Skill name").value).toBe("weekly");
  await press("Cancel");
  expect(field("Skill name").value).toBe("weekly");
  await act(async () => destructive());
  expect(field("Skill name")).toBeNull();
});

it("blocks a stale skill mutation and preserves the new name in the draft", async () => {
  const original = state.rpc.getMockImplementation()!;
  let reads = 0;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "agentSkills/get" && ++reads > 1)
      return { ...skill, updatedAt: "2026-10-21T01:00:00Z" };
    return original(proc);
  });
  await render();
  await press("report");
  await fill("Skill name", " report ");
  expect(button("Save").disabled).toBe(true);
  await fill("Skill name", "weekly");
  await press("Save");
  expect(field("Skill name").value).toBe("weekly");
  await fill("Skill name", "weekly-summary");
  expect(button("Save").disabled).toBe(true);
  expect(container.textContent).toContain("This skill changed");
  expect(state.rpc.mock.calls.some(([proc]) => proc === "agentSkills/update")).toBe(false);
});

it("retains the draft if a concurrent save wins after preflight", async () => {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "agentSkills/update")
      throw Object.assign(new Error("changed"), { code: "PRECONDITION_FAILED" });
    return original(proc);
  });
  await render();
  await press("report");
  await fill("Instructions", "Keep me");
  await press("Save");
  expect(container.textContent).toContain("This skill changed");
  expect(field("Instructions").value).toBe("Keep me");
  expect(button("Save").disabled).toBe(true);
});

it("does not allow another create while refreshing after a successful save", async () => {
  const original = state.rpc.getMockImplementation()!;
  let after = false;
  state.rpc.mockImplementation(async (proc) => {
    if (proc === "agentSkills/list") {
      if (after) throw new Error("offline");
      return [];
    }
    if (proc === "agentSkills/create") {
      after = true;
      return skill;
    }
    return original(proc);
  });
  await render();
  await press("New skill");
  await fill("Skill name", fields.name);
  await fill("Description", fields.description);
  await fill("Instructions", fields.body);
  await press("Save");
  expect(button("New skill").disabled).toBe(true);
  expect(container.textContent).toContain("Could not load skills.");
  expect(field("Skill name")).toBeNull();
  await press("Retry");
  expect(state.rpc.mock.calls.filter(([proc]) => proc === "agentSkills/create")).toHaveLength(1);
});

it("disarms a pending delete confirmation when the session changes", async () => {
  await render();
  await press("report");
  await press("Delete skill");
  await act(async () => {
    state.generation++;
    for (const notify of state.listeners) notify();
  });
  await act(async () => destructive());
  expect(state.rpc.mock.calls.some(([proc]) => proc === "agentSkills/remove")).toBe(false);
  expect(field("Instructions")).toBeNull();
});
