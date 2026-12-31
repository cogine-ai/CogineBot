// @vitest-environment jsdom
import type { TaughtSkill } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TaughtSkillScreen from "../app/taught-skill";
import { hasVisibleMessagePresentation, messagePresentationSegments } from "./message-presentation";

const app = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  scope: 1,
  memberGrant: undefined as string | undefined,
  alert: vi.fn(),
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: app.push }),
  useIsFocused: () => true,
  useLocalSearchParams: () => ({
    botId: "writer",
    skillId: "lesson",
    memberGrant: app.memberGrant,
  }),
  Stack: { Screen: () => null },
}));
vi.mock("./api", () => ({
  rpc: app.rpc,
  captureApiRequestContext: async () => ({ apiBase: "test", sessionGeneration: 1, headers: {} }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({
    apiBase: "test",
    sessionGeneration: 1,
    spaceId: "space",
    owner: app.scope,
  }),
  isMobileScopeCurrent: (scope: { owner: number }) => scope.owner === app.scope,
  mobileScopeKey: () => String(app.scope),
  subscribeMobileScope: () => () => {},
}));
vi.mock("./app-active", () => ({ useAppActive: () => true }));
vi.mock("./native", () => ({ native: {} }));
vi.mock("./i18n", () => ({ t: (s: string) => s, useI18n: () => ({ t: english }) }));
vi.mock("./user-error", () => ({ errorText: () => "not available" }));
const english = (s: string) => s;
type Children = { children: ReactNode };
type Button = {
  label?: string;
  title?: string;
  disabled?: boolean;
  onPress: () => void;
  value?: string;
};
function button({ label, title, disabled, onPress, value }: Button) {
  return (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label || title}
      {value}
    </button>
  );
}
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: (props: Button) => button(props),
}));
vi.mock("../components/settings-group", () => ({
  SettingsRow: (props: Button) => button(props),
  SettingsGroup: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("../components/work-screen", () => ({
  WorkScreen: ({ children, state }: Children & { state: { error: string; data: unknown } }) => (
    <div>{state.error || (state.data ? children : null)}</div>
  ),
}));
vi.mock("react-native", () => ({
  Alert: { alert: app.alert },
  View: ({ children }: Children) => <div>{children}</div>,
  Text: ({ children }: Children) => <span>{children}</span>,
  TextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <textarea
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(e) => props.onChangeText(e.target.value)}
    />
  ),
}));
let root: ReturnType<typeof createRoot>;
let div: HTMLDivElement;
let skill: TaughtSkill;
function respond(path: string, input: Record<string, unknown>) {
  if (path === "skills/get") return skill;
  if (path === "bots/get") return { id: "writer", spaceId: "space" };
  if (path === "skills/updateDraft") {
    skill = { ...skill, ...input };
    return skill;
  }
  if (path === "skills/testRun") return { runId: "test" };
  if (path === "skills/save") {
    skill = { ...skill, status: "saved" };
    return skill;
  }
  if (path === "runs/list")
    return {
      runs:
        input.filter === "active"
          ? []
          : [{ runId: "test", botId: "writer", trigger: "skill", status: "completed" }],
    };
  if (path === "threads/get")
    return {
      messages: [
        { id: "answer", role: "bot", botId: "writer", runId: "test" },
        { id: "other", role: "bot", botId: "writer", runId: "unrelated" },
      ],
    };
  throw new Error(path);
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  div = document.createElement("div");
  root = createRoot(div);
  app.scope = 1;
  app.memberGrant = undefined;
  vi.clearAllMocks();
  skill = {
    id: "lesson",
    botId: "writer",
    status: "draft",
    name: "Sort",
    goal: "Sort notes",
    playbook: {
      whenToUse: "Each day",
      inputs: [],
      steps: ["Sort"],
      howToCheck: "Read",
      whatToReturn: "List",
      approvalBoundaries: "Ask",
      failureHandling: "Stop",
    },
    recording: { events: [], snapshots: [] },
    createdAt: "now",
    updatedAt: "now",
    startedAt: null,
    stoppedAt: null,
    expiresAt: null,
  };
  app.rpc.mockImplementation(async (path: string, input: Record<string, unknown>) =>
    respond(path, input),
  );
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const render = () => act(async () => root.render(<TaughtSkillScreen />));
async function press(label: string) {
  const el = Array.from(div.querySelectorAll("button")).find((node) =>
    node.textContent?.startsWith(label),
  );
  if (!el) throw new Error(label);
  await act(async () => el.click());
}
async function edit(label: string, value: string) {
  const el = div.querySelector(`textarea[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("tests the edited playbook, opens its own answer, and seeds a routine by ID after saving", async () => {
  await render();
  expect(div.querySelectorAll("textarea")).toHaveLength(8);
  await edit("Steps, one per line", "Open\nSort notes");
  await press("Test run");
  expect(skill.playbook.steps).toEqual(["Open", "Sort notes"]);
  const writes = app.rpc.mock.calls.filter(
    ([path]) => path === "skills/updateDraft" || path === "skills/testRun",
  );
  expect(writes.map(([path]) => path)).toEqual(["skills/updateDraft", "skills/testRun"]);
  expect(writes[1]?.[1]).toEqual({ skillId: "lesson" });
  expect(div.textContent).toContain("Done");
  await press("View chat");
  expect(app.push).toHaveBeenLastCalledWith({
    pathname: "/thread",
    params: { botId: "writer", messageId: "answer" },
  });
  expect(div.textContent).not.toContain("Add to routine");
  await press("Save");
  await press("Add to routine");
  expect(app.push).toHaveBeenLastCalledWith({
    pathname: "/routine-edit",
    params: { spaceId: "space", botId: "writer", skillId: "lesson" },
  });
  await edit("Skill name", "New name");
  expect(div.textContent).not.toContain("Add to routine");
});
it("keeps unsaved input on failure and never runs a stale version", async () => {
  await render();
  await edit("Skill name", "Retry me");
  app.rpc.mockRejectedValueOnce(new Error("unavailable"));
  await press("Test run");
  expect(app.rpc.mock.calls.some(([p]) => p === "skills/testRun")).toBe(false);
  expect(
    (div.querySelector('textarea[aria-label="Skill name"]') as HTMLTextAreaElement).value,
  ).toBe("Retry me");
});
function privateLesson(grant = "private", sharedChat = false) {
  app.memberGrant = "private";
  app.rpc.mockImplementation(async (path: string, input: Record<string, unknown>) => {
    if (path === "bots/get")
      return { id: "writer", spaceId: "space", chatAccess: { kind: "member", grant, sharedChat } };
    if (path === "threads/get")
      return { ...respond(path, input), memberGrant: grant, botId: "writer" };
    return respond(path, input);
  });
}
it("edits, tests and saves in the private conversation without offering owner actions", async () => {
  privateLesson();
  await render();
  await edit("Skill name", "Review");
  await press("Test run");
  await press("View chat");
  expect(app.push).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: "writer", messageId: "answer" },
  });
  await press("Save");
  expect(div.textContent).toContain("Saved");
  expect(div.textContent).not.toContain("Add to routine");
  for (const path of ["skills/get", "skills/updateDraft", "skills/testRun", "skills/save"]) {
    const calls = app.rpc.mock.calls.filter(([p]) => p === path);
    expect(calls.length).toBeGreaterThan(0);
    for (const [, input] of calls)
      expect(input).toMatchObject({ memberGrant: "private", skillId: "lesson" });
  }
});
it.each([
  ["new", false],
  ["private", true],
] as const)(
  "hides a lesson after the private grant changes (%s, %s)",
  async (grant, sharedChat) => {
    privateLesson(grant, sharedChat);
    await render();
    expect(div.querySelector("textarea")).toBeNull();
    expect(app.rpc.mock.calls.some(([p]) => p === "skills/save")).toBe(false);
  },
);
it("clears the private draft on a denied write without starting a trial", async () => {
  privateLesson();
  await render();
  await edit("Skill name", "Private steps");
  app.rpc.mockRejectedValueOnce(Object.assign(new Error("Denied"), { status: 403 }));
  await press("Test run");
  expect(div.querySelector("textarea")).toBeNull();
  expect(app.rpc.mock.calls.some(([p]) => p === "skills/testRun")).toBe(false);
});
it("returns to the same private computer for a recording", async () => {
  privateLesson();
  skill.status = "recording";
  await render();
  await press("Continue teaching");
  expect(app.push).toHaveBeenCalledWith({
    pathname: "/computer",
    params: expect.objectContaining({ botId: "writer", memberGrant: "private" }),
  });
});
it.each(["changed", "shared", 403, 404, 503] as const)(
  "handles a private trial that loses access (%s)",
  async (reason) => {
    vi.useFakeTimers();
    try {
      privateLesson();
      const normal = app.rpc.getMockImplementation()!;
      let running = true;
      app.rpc.mockImplementation(async (path, input) => {
        if (path !== "threads/get") return normal(path, input);
        if (!running && typeof reason === "number")
          throw Object.assign(new Error("Failed"), { status: reason });
        return {
          botId: "writer",
          messages: [],
          memberGrant: !running && reason === "changed" ? "other" : "private",
          sharedChat: !running && reason === "shared",
          run: { id: "test", status: "running" },
        };
      });
      await render();
      await press("Test run");
      expect(div.textContent).toContain("Running");
      running = false;
      await act(async () => vi.advanceTimersByTimeAsync(3500));
      if (reason === 503) {
        expect(div.querySelector("textarea")).not.toBeNull();
        expect(div.textContent).toContain("Retry");
      } else {
        expect(div.querySelector("textarea")).toBeNull();
        expect(div.textContent).not.toContain("Sort notes");
      }
    } finally {
      vi.useRealTimers();
    }
  },
);
it("rejects a skill from another Bot", async () => {
  skill.botId = "other";
  await render();
  expect(div.querySelector("textarea")).toBeNull();
  expect(app.rpc.mock.calls.map(([path]) => path)).toEqual(["skills/get"]);
});
it("clears the editor on owner change", async () => {
  await render();
  expect(div.querySelector("textarea")).toBeTruthy();
  app.scope++;
  await render();
  expect(div.querySelector("textarea")).toBeNull();
});
it("displays a skill as a card without an empty text bubble", () => {
  const block = {
    kind: "skill_draft" as const,
    skillId: skill.id,
    playbook: skill.playbook,
    name: skill.name,
    goal: skill.goal,
    status: "draft" as const,
  };
  expect(hasVisibleMessagePresentation([block])).toBe(true);
  expect(messagePresentationSegments([block])).toEqual([]);
});
