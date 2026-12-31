// @vitest-environment jsdom

import { modelOptionKey } from "@rakazo/core";
import type { ComponentProps, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BotSettingsScreen from "../app/bot-settings";
import { MenuPicker } from "../components/menu-picker";
import type { ModelPicker } from "../components/model-picker";
import type { NativeSwitchProps } from "./native-controls";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  botId: "bot-fixture",
  deviceEnabled: true,
  deviceVoices: vi.fn(),
  voiceForBot: vi.fn(),
  setVoiceForBot: vi.fn(),
  stopVoicePlayback: vi.fn(),
  stop: vi.fn(),
  speak: vi.fn(),
}));
const offered = [
  { identifier: "voice-a", name: "Alice", language: "en-US" },
  { identifier: "voice-b", name: "Beth", language: "en-GB" },
];

function deferredSave() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((resolveSave, rejectSave) => {
    resolve = resolveSave;
    reject = rejectSave;
  });
  return { promise, resolve, reject };
}

vi.mock("../components/model-picker", () => ({
  ModelPicker: ({
    label,
    models,
    value,
    onChange,
    displayValue,
  }: ComponentProps<typeof ModelPicker>) => (
    <MenuPicker
      label={label}
      value={value}
      choices={[
        ...(displayValue ? [{ key: value, label: displayValue }] : []),
        ...models.map((item) => ({ key: item.id, label: item.label })),
      ]}
      onChange={onChange}
    />
  ),
}));
vi.mock("./bot-voices", () => ({
  voiceLabel: (voice: { language: string; name: string }) => `${voice.language} · ${voice.name}`,
  deviceVoices: mocks.deviceVoices,
  voiceForBot: mocks.voiceForBot,
  setVoiceForBot: mocks.setVoiceForBot,
}));
vi.mock("./device-voice", () => ({ loadDeviceVoiceEnabled: async () => mocks.deviceEnabled }));
vi.mock("./voice", () => ({ stopVoicePlayback: mocks.stopVoicePlayback }));
vi.mock("expo-speech", () => ({ stop: mocks.stop, speak: mocks.speak }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./document-export", () => ({ shareDocument: vi.fn() }));
vi.mock("./space-settings", () => {
  // Match the stable callback used by the settings client across renders.
  const isCurrent = () => true;
  return { useSpaceSettings: () => ({ rpc: mocks.rpc, isCurrent }) };
});
vi.mock("./api", () => ({ rpc: mocks.rpc }));
vi.mock("./pick-bot-avatar", () => ({ pickBotAvatar: vi.fn() }));
vi.mock("./mobile-scope", () => ({
  mobileScopeKey: () => "scope",
  subscribeMobileScope: () => () => {},
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ back: vi.fn() }),
  useLocalSearchParams: () => ({ botId: mocks.botId }),
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("react-native", () => {
  const view = ({
    children,
    style,
    accessibilityLabel,
    accessibilityRole,
    accessibilityValue,
  }: {
    children?: ReactNode;
    style?: unknown;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityValue?: { text: string };
  }) =>
    createElement(
      "div",
      {
        "data-style": JSON.stringify(style),
        "aria-label": accessibilityLabel,
        role: accessibilityRole,
        "aria-valuetext": accessibilityValue?.text,
      },
      children,
    );
  return {
    Platform: { OS: "ios" },
    useWindowDimensions: () => ({ fontScale: 1 }),
    Alert: { alert: mocks.alert },
    StyleSheet: { create: (styles: unknown) => styles },
    ScrollView: view,
    View: view,
    Text: ({ children, style }: { children?: ReactNode; style: unknown }) =>
      createElement("span", { "data-style": JSON.stringify(style) }, children),
    TextInput: ({
      accessibilityLabel,
      value,
      onChangeText,
    }: {
      accessibilityLabel?: string;
      value: string;
      onChangeText: (value: string) => void;
    }) =>
      createElement("input", {
        "aria-label": accessibilityLabel,
        value,
        onInput: (e: { currentTarget: HTMLInputElement }) => onChangeText(e.currentTarget.value),
      }),
    Pressable: ({
      children,
      onPress,
      accessibilityRole,
    }: {
      children?: ReactNode;
      onPress: () => void;
      accessibilityRole?: string;
    }) =>
      createElement(
        "button",
        { type: "button", role: accessibilityRole, onClick: onPress },
        children,
      ),
  };
});
vi.mock("./native", () => ({
  native: { tertiaryLabel: "muted" },
  useMobileTokens: () => ({ mutedForeground: "muted", foreground: "ink", destructive: "error" }),
  useResolvedAppearance: () => "light",
  useThemedStyles: (createStyles: () => unknown) => createStyles(),
}));
vi.mock("./i18n", () => {
  const t = (text: string, values?: { name: string }) => text.replace("{name}", values?.name ?? "");
  return { t, getActiveUiLocale: () => "zh-CN", useI18n: () => ({ t }) };
});
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/computer-mode-picker", () => ({ ComputerModePicker: () => null }));
vi.mock("../components/team-memory", () => ({
  TeamMemorySection: () => <div data-team-memory="" />,
}));
vi.mock("../components/space-members", () => ({
  TeamAccessSection: () => <div data-team-access="" />,
}));
vi.mock("../components/deployment-transfer-tools", () => ({
  NativeDeploymentTransferTools: () => null,
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({ accessibilityLabel, value, disabled, onValueChange }: NativeSwitchProps) => (
    <input
      aria-label={accessibilityLabel}
      type="checkbox"
      checked={value}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.checked)}
    />
  ),
}));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));
vi.mock("../components/native-symbol", () => ({
  NativeSymbol: ({ ios, android }: { ios: string; android: string }) =>
    createElement("i", { "data-ios": ios, "data-android": android }),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    title,
    actions,
    onPressAction,
    children,
  }: {
    title: string;
    actions: { id: string; title: string; state: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children: ReactNode;
  }) =>
    createElement(
      "section",
      { "data-menu": title },
      children,
      ...actions.map((action) =>
        createElement(
          "button",
          {
            type: "button",
            key: action.id,
            "data-state": action.state,
            "data-choice": action.id,
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));

describe("bot settings device voice menu", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.botId = "bot-fixture";
    mocks.deviceEnabled = true;
    mocks.rpc.mockReset().mockImplementation(async (procedure: string) => {
      if (procedure === "bots/get")
        return {
          id: "bot-fixture",
          name: "Fixture",
          title: "",
          color: "#62A8EC",
          computerMode: "team",
        };
      if (procedure === "bots/privateReminders") return null;
      if (procedure === "me") return {};
      return [];
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.deviceVoices.mockResolvedValue(offered);
    mocks.voiceForBot.mockResolvedValue("voice-a");
    mocks.setVoiceForBot.mockResolvedValue(undefined);
    mocks.stop.mockResolvedValue(undefined);
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const render = async () => act(async () => root.render(<BotSettingsScreen />));
  const menu = () => container.querySelector('[data-menu="Device voice"]');

  it("exposes a button to reload unavailable private reminder settings", async () => {
    const normal = mocks.rpc.getMockImplementation()!;
    const read = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({
      primary: false,
      enabled: false,
      revision: "loaded",
      sources: [],
    });
    mocks.rpc.mockImplementation(async (proc: string, input) => {
      if (proc === "bots/get") return { ...(await normal(proc)), spaceId: "studio" };
      if (proc === "bots/privateReminders") return read();
      return normal(proc, input);
    });
    await render();
    const reload = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((row) =>
      row.textContent?.includes("Reload"),
    );
    expect(reload).toBeDefined();
    await act(async () => reload!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.querySelector('input[aria-label="Primary Bot"]')).not.toBeNull();
  });

  it("saves private reminder consent independently of the mobile profile form", async () => {
    const normal = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (procedure: string, input) => {
      if (procedure === "bots/get")
        return {
          ...(await normal(procedure)),
          spaceId: "studio",
          chatAccess: { kind: "creator", shared: false },
        };
      if (procedure === "bots/privateReminders")
        return { primary: true, enabled: false, revision: "prior", sources: [] };
      if (procedure === "bots/setPrivateReminders")
        return {
          primary: true,
          enabled: true,
          revision: "saved",
          sources: [{ key: "calendar", kind: "calendar", name: "Studio", selected: false }],
        };
      return normal(procedure, input);
    });
    await render();
    const checkbox = (label: string) =>
      container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    expect(checkbox("Primary Bot")?.checked).toBe(true);
    expect(checkbox("Proactive reminders")?.checked).toBe(false);
    expect(checkbox("Schedule changes · Studio")).toBeNull();
    await act(async () => checkbox("Proactive reminders")!.click());
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/setPrivateReminders",
      {
        botId: mocks.botId,
        revision: "prior",
        change: { kind: "enabled", value: true, locale: "zh-CN" },
      },
      expect.anything(),
    );
    expect(checkbox("Schedule changes · Studio")?.checked).toBe(false);
    expect(mocks.rpc.mock.calls.some(([proc]) => proc === "bots/update")).toBe(false);
  });

  describe("bot role", () => {
    const click = async (label: string) =>
      act(async () => {
        const item = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
        expect(item, label).toBeDefined();
        item!.click();
      });
    const roleMenu = () => container.querySelector('[data-menu="Role"]');
    const writes = () => mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/update");

    function provideBot(role: string | undefined, managed = false) {
      const normal = mocks.rpc.getMockImplementation()!;
      const bot = {
        id: "bot-fixture",
        spaceId: "studio",
        name: "Fixture",
        title: "",
        description: "Support",
        instructions: "Keep the instructions.",
        color: "gray",
        role,
        computerMode: "team",
        autoSpeak: false,
        chatAccess: { kind: "creator", shared: managed, managed, revision: "r1" },
      };
      mocks.rpc.mockImplementation(async (proc: string, input) => {
        if (proc === "bots/get") return bot;
        if (proc === "bots/update") return { ...bot, ...input };
        return normal(proc, input);
      });
      return bot;
    }

    it("checks the current role and only saves a deliberate change", async () => {
      provideBot("coding");
      await render();
      expect(roleMenu()).toBeNull();
      await click("Advanced");
      expect(roleMenu()).not.toBeNull();
      const choices = [...roleMenu()!.querySelectorAll("button")];
      expect(choices.map((item) => item.textContent)).toEqual([
        "General",
        "Product",
        "Coding",
        "Review",
        "Testing",
      ]);
      expect(choices.filter((item) => item.dataset.state === "on")).toEqual([choices[2]]);
      await click("Product");
      expect(writes()).toEqual([]);
      await click("Save");
      expect(writes()).toEqual([
        ["bots/update", { botId: "bot-fixture", role: "product", requirePrivate: true }],
      ]);
    });

    it("does not send a role after reverting to the saved value", async () => {
      provideBot("review");
      await render();
      await click("Advanced");
      await click("General");
      await click("Review");
      await click("Save");
      expect(writes()).toEqual([]);
    });

    it.each([false, true])(
      "checks the reviewed role before sharing (changed elsewhere: %s)",
      async (stale) => {
        const bot = provideBot("general");
        const normal = mocks.rpc.getMockImplementation()!;
        let changedElsewhere = false;
        mocks.rpc.mockImplementation(async (proc: string, input) => {
          if (proc === "bots/get" && changedElsewhere) return { ...bot, role: "review" };
          if (proc === "bots/audience") {
            changedElsewhere = stale;
            return {
              audience: "personal",
              profile: { ...bot, role: stale ? "review" : "testing" },
              revision: "r2",
            };
          }
          return normal(proc, input);
        });
        await render();
        await click("Advanced");
        await click("Testing");
        await click("Everyone in Space");
        await click("Save");
        expect(mocks.alert.mock.calls[0]?.[1]).toContain("Role · Testing");
        expect(writes()).toEqual([]);
        await act(async () => mocks.alert.mock.calls[0]?.[2][1].onPress());
        const shares = mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/changeAudience");
        if (stale) {
          expect(shares).toEqual([]);
          expect(container.textContent).toContain("Bot settings changed. Review them again.");
          expect(roleMenu()?.querySelector('[data-state="on"]')?.textContent).toBe("Review");
          await click("Save");
          expect(mocks.alert.mock.calls[1]?.[1]).toContain("Role · Review");
          expect(writes()).toHaveLength(1);
        } else {
          expect(shares).toEqual([
            [
              "bots/changeAudience",
              {
                botId: bot.id,
                spaceId: bot.spaceId,
                revision: "r2",
                change: { kind: "audience", audience: "everyone" },
              },
            ],
          ]);
        }
      },
    );

    it.each([undefined, "unknown"])("preserves an unsupported role (%s)", async (role) => {
      provideBot(role);
      await render();
      await click("Advanced");
      expect(roleMenu()).toBeNull();
      await click("Save");
      expect(writes()).toEqual([]);
    });

    it("retains the role for retry after a failed save", async () => {
      provideBot("testing");
      await render();
      await click("Advanced");
      await click("General");
      mocks.rpc.mockRejectedValueOnce(new Error("Save failed"));
      await click("Save");
      expect(roleMenu()?.querySelector('[data-state="on"]')?.textContent).toBe("General");
      await click("Save");
      expect(writes()).toHaveLength(2);
      expect(writes()[1]).toEqual(writes()[0]);
      expect(writes()[1]?.[1]).toMatchObject({ role: "general" });
    });

    it("keeps a managed role in the team definition editor", async () => {
      provideBot("testing", true);
      await render();
      await click("Advanced");
      expect(container.querySelector("[data-team-access]")).not.toBeNull();
      expect(roleMenu()).toBeNull();
    });
  });

  it("stages team access until the creator reviews and confirms the current definition", async () => {
    const normal = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (proc: string, input?: unknown) => {
      const value = await normal(proc, input);
      if (proc !== "bots/get") return value;
      return {
        ...value,
        role: "general",
        description: "Support",
        instructions: "Use concise replies.",
        chatAccess: { kind: "creator", shared: false, revision: "reviewed" },
      };
    });
    await render();
    const team = container.querySelector<HTMLButtonElement>('[data-choice="choice:team"]')!;
    await act(async () => team.click());
    const written = () => mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/setTeamAccess");
    expect(written()).toEqual([]);
    const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
    await act(async () => save.click());
    expect(mocks.alert.mock.calls[0]?.[1]).toContain("Use concise replies.");
    expect(written()).toEqual([]);
    await act(async () => mocks.alert.mock.calls[0]?.[2][1].onPress());
    expect(written()).toEqual([
      ["bots/setTeamAccess", { botId: "bot-fixture", revision: "reviewed", shared: true }],
    ]);
    expect(mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/get")).toHaveLength(1);
  });

  it.each(["saved", "stale profile", "lost response"])(
    "keeps the selected audience consistent with the server (%s)",
    async (outcome) => {
      const stale = outcome === "stale profile";
      let shared = false;
      const normal = mocks.rpc.getMockImplementation()!;
      const profile = {
        name: "Fixture",
        title: "",
        description: "Support",
        instructions: "Personal draft",
        role: "general",
        color: "#62A8EC",
      };
      mocks.rpc.mockImplementation(async (proc: string, input?: unknown) => {
        if (proc === "bots/get")
          return {
            ...(await normal(proc, input)),
            ...profile,
            spaceId: "studio",
            computerMode: "dedicated",
            chatAccess: { kind: "creator", shared, managed: shared, revision: "original" },
          };
        if (proc === "bots/changeAudience") {
          shared = true;
          if (outcome === "lost response") throw new Error("Response lost");
        }
        if (proc === "bots/audience")
          return {
            audience: "personal",
            profile: stale ? { ...profile, instructions: "New instructions" } : profile,
            revision: "reviewed",
          };
        return normal(proc, input);
      });
      await render();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-choice="choice:selected"]')!.click(),
      );
      const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      await act(async () => save.click());
      const writes = () =>
        mocks.rpc.mock.calls.filter(
          ([proc]) => proc === "bots/changeAudience" || proc === "bots/setTeamAccess",
        );
      expect(writes()).toEqual([]);
      expect(mocks.alert.mock.calls[0]?.[1]).toContain(profile.instructions);
      await act(async () => mocks.alert.mock.calls[0]?.[2][1].onPress());
      if (outcome === "lost response") {
        expect(container.querySelector("[data-team-access]")).not.toBeNull();
        expect(container.querySelector('[data-choice="choice:private"]')).toBeNull();
      }
      expect(writes()).toEqual(
        stale
          ? []
          : [
              [
                "bots/changeAudience",
                {
                  spaceId: "studio",
                  botId: "bot-fixture",
                  revision: "reviewed",
                  change: { kind: "audience", audience: "selected" },
                },
              ],
            ],
      );
    },
  );

  it.each(["save", "publish"])(
    "requires fresh review when another device changes instructions during %s",
    async (stage) => {
      const normal = mocks.rpc.getMockImplementation()!;
      const profile = {
        ...(await normal("bots/get")),
        role: "general",
        description: "Support",
        instructions: "Original",
        chatAccess: { kind: "creator", shared: false, revision: "r1" },
      };
      const published: string[] = [];
      mocks.rpc.mockImplementation(async (proc: string, input) => {
        if (proc === "bots/get") return { ...profile };
        if (proc === "bots/update") {
          profile.name = input.name;
          profile.instructions = "Changed elsewhere";
          profile.chatAccess = { ...profile.chatAccess, revision: "r2" };
          return { ...profile };
        }
        if (proc === "bots/setTeamAccess") {
          if (stage === "publish" && input.revision === "r1") {
            profile.instructions = "Changed elsewhere";
            profile.chatAccess = { ...profile.chatAccess, revision: "r2" };
            throw Object.assign(new Error("Bot settings changed. Review them again."), {
              code: "CONFLICT",
            });
          }
          published.push(input.revision);
          return { ok: true };
        }
        return normal(proc, input);
      });
      await render();
      await act(async () => {
        if (stage === "save") {
          const name = container.querySelector<HTMLInputElement>('input[value="Fixture"]')!;
          name.value = "Renamed";
          name.dispatchEvent(new Event("input", { bubbles: true }));
        }
        container.querySelector<HTMLButtonElement>('[data-choice="choice:team"]')!.click();
      });
      const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      await act(async () => save.click());
      expect(mocks.alert.mock.calls[0]![1]).toContain("Original");
      await act(async () => mocks.alert.mock.calls[0]![2][1].onPress());
      expect(published).toEqual([]);
      expect(container.textContent).toContain("Bot settings changed. Review them again.");
      await act(async () => save.click());
      expect(mocks.alert.mock.calls[1]![1]).toContain("Changed elsewhere");
      await act(async () => mocks.alert.mock.calls[1]![2][1].onPress());
      expect(published).toEqual(["r2"]);
      expect(mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/get")).toHaveLength(
        stage === "publish" ? 2 : 1,
      );
    },
  );

  it.each([
    { shared: true, conflict: false },
    { shared: true, conflict: true },
    { shared: false, conflict: false },
  ])(
    "saves edited instructions safely when changing shared=$shared with conflict=$conflict",
    async ({ shared, conflict }) => {
      const normal = mocks.rpc.getMockImplementation()!;
      const profile = {
        ...(await normal("bots/get")),
        role: "general",
        description: "Support",
        instructions: "Original",
        chatAccess: { kind: "creator", shared, revision: "r1" },
      };
      let rejectOnce = true;
      mocks.rpc.mockImplementation(async (proc: string, input?: unknown) => {
        if (proc === "bots/get") return { ...profile };
        if (proc === "bots/update") {
          expect(input).toMatchObject({
            expectedInstructions: "Original",
            instructions: "New draft",
            requirePrivate: true,
          });
          profile.instructions = "New draft";
          profile.chatAccess = { ...profile.chatAccess, revision: "r2" };
          return { ...profile };
        }
        if (proc === "bots/setTeamAccess") {
          if (rejectOnce) {
            rejectOnce = false;
            if (conflict) {
              profile.chatAccess = { ...profile.chatAccess, revision: "refreshed" };
              throw Object.assign(new Error("Settings changed"), { code: "CONFLICT" });
            }
            throw new Error("Save failed");
          }
          profile.chatAccess = { ...profile.chatAccess, shared: !shared, revision: "r3" };
          return { ok: true };
        }
        return normal(proc, input);
      });
      await render();
      const field = container.querySelector<HTMLInputElement>('input[aria-label="Instructions"]')!;
      await act(async () => {
        field.value = "New draft";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        container
          .querySelector<HTMLButtonElement>(
            shared ? '[data-choice="choice:private"]' : '[data-choice="choice:team"]',
          )!
          .click();
      });
      const confirm = async () => {
        const save = [...container.querySelectorAll("button")].find(
          (b) => b.textContent === "Save",
        )!;
        await act(async () => save.click());
        await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
      };
      await confirm();
      expect(profile.instructions).toBe(shared ? "Original" : "New draft");
      expect(profile.chatAccess.shared).toBe(shared);
      await confirm();
      const writes = mocks.rpc.mock.calls.filter(
        ([proc]) => proc === "bots/update" || proc === "bots/setTeamAccess",
      );
      expect(writes.map(([proc]) => proc)).toEqual(
        shared
          ? ["bots/setTeamAccess", "bots/setTeamAccess", "bots/update"]
          : ["bots/update", "bots/setTeamAccess", "bots/setTeamAccess"],
      );
      expect(writes[1]![1]).toMatchObject({
        shared: !shared,
        revision: conflict ? "refreshed" : shared ? "r1" : "r2",
      });
      expect(profile.instructions).toBe("New draft");
      expect(profile.chatAccess.shared).toBe(!shared);
      expect(mocks.rpc.mock.calls.filter(([proc]) => proc === "bots/get")).toHaveLength(2);
    },
  );

  it("withdraws a share that committed before its response was lost", async () => {
    const normal = mocks.rpc.getMockImplementation()!;
    const profile = {
      ...(await normal("bots/get")),
      role: "general",
      description: "Support",
      instructions: "Original",
      chatAccess: { kind: "creator", shared: false, revision: "r1" },
    };
    mocks.rpc.mockImplementation(async (proc: string, input) => {
      if (proc === "bots/get") return { ...profile };
      if (proc === "bots/setTeamAccess") {
        profile.chatAccess = { ...profile.chatAccess, shared: input.shared, revision: "r2" };
        if (input.shared) throw new Error("Response lost");
        return { ok: true };
      }
      return normal(proc, input);
    });
    await render();
    for (const choice of ["team", "private"]) {
      await act(async () =>
        container.querySelector<HTMLButtonElement>(`[data-choice="choice:${choice}"]`)!.click(),
      );
      const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      await act(async () => save.click());
      await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
      expect(profile.chatAccess.shared).toBe(choice === "team");
    }
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/setTeamAccess",
      expect.objectContaining({ revision: "r2", shared: false }),
    );
  });

  it("clears a hosted voice through the Bot save while preserving device settings", async () => {
    mocks.deviceEnabled = false;
    const normal = mocks.rpc.getMockImplementation();
    mocks.rpc.mockImplementation(async (proc: string, input?: unknown) => {
      if (proc === "bots/get")
        return { ...(await normal?.(proc, input)), voiceId: "missing-local" };
      if (proc === "voice/voices") return [{ id: "hosted-fixture", label: "Hosted voice" }];
      return normal?.(proc, input);
    });
    await render();
    expect(menu()).toBeNull();
    expect(mocks.deviceVoices).not.toHaveBeenCalled();
    const hosted = container.querySelector('[data-menu="Voice"]')!;
    expect(hosted.querySelector("[data-state=on]")?.textContent).toBe("missing-local");
    const inherit = hosted.querySelector<HTMLButtonElement>('[data-choice="choice:"]')!;
    await act(async () => inherit.click());
    const save = [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Save",
    );
    await act(async () => save?.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", { botId: "bot-fixture", voiceId: null });
    expect(mocks.setVoiceForBot).not.toHaveBeenCalled();
  });

  it("marks the current voice, keeps the plain row, and saves before playing a sample", async () => {
    await render();
    expect(mocks.rpc.mock.calls.some(([proc]) => proc === "voice/voices")).toBe(false);
    const actions = menu()!.querySelectorAll("button");
    expect([...actions].map((action) => [action.textContent, action.dataset.state])).toEqual([
      ["en-US · Alice", "on"],
      ["en-GB · Beth", "off"],
    ]);
    const labels = [...container.querySelectorAll("span")];
    const label = (text: string) => labels.find((item) => item.textContent === text)!;
    expect(label("Device voice").dataset.style).toBe(label("Read replies aloud").dataset.style);
    const row = label("Device voice").parentElement!;
    expect(row.lastElementChild).toBe(menu());
    expect(JSON.parse(row.dataset.style!)).toEqual(
      JSON.parse(label("Read replies aloud").parentElement!.dataset.style!)[0],
    );
    expect(menu()!.contains(label("Device voice"))).toBe(false);
    const trigger = menu()!.firstElementChild!;
    expect(trigger.getAttribute("role")).toBe("button");
    expect(trigger.getAttribute("aria-label")).toBe("Device voice");
    expect(trigger.getAttribute("aria-valuetext")).toBe("en-US · Alice");
    expect(label("en-US · Alice").dataset.style).toContain('"textAlign":"right"');
    expect(menu()!.querySelector("i")!.dataset).toMatchObject({
      ios: "chevron.up.chevron.down",
      android: "chevron-expand",
    });
    await act(async () => actions[1]!.click());
    expect(mocks.setVoiceForBot).toHaveBeenCalledWith("bot-fixture", "voice-b");
    expect(mocks.stopVoicePlayback).toHaveBeenCalledOnce();
    expect(mocks.speak).toHaveBeenCalledWith("Hi, I'm Fixture.", { voice: "voice-b" });
    expect(mocks.setVoiceForBot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.speak.mock.invocationCallOrder[0]!,
    );
    expect([...menu()!.querySelectorAll("button")].map((action) => action.dataset.state)).toEqual([
      "off",
      "on",
    ]);
  });

  it("restores the checkmark and skips the sample when saving fails", async () => {
    mocks.setVoiceForBot.mockRejectedValueOnce(new Error("Save failed"));
    await render();
    await act(async () => menu()!.querySelectorAll("button")[1]!.click());
    expect(menu()!.querySelector("button")!.dataset.state).toBe("on");
    expect(container.textContent).toContain("Could not save that voice");
    expect(mocks.speak).not.toHaveBeenCalled();
  });

  it.each([
    { firstSucceeds: false, latestSucceeds: true },
    { firstSucceeds: false, latestSucceeds: false },
    { firstSucceeds: true, latestSucceeds: false },
    { firstSucceeds: true, latestSucceeds: true },
  ])(
    "keeps overlapping choices consistent (first saves: $firstSucceeds, latest saves: $latestSucceeds)",
    async ({ firstSucceeds, latestSucceeds }) => {
      mocks.deviceVoices.mockResolvedValue([
        ...offered,
        { identifier: "voice-c", name: "Clara", language: "en-US" },
      ]);
      const first = deferredSave();
      const latest = deferredSave();
      mocks.setVoiceForBot.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
      await render();
      const actions = () => [...menu()!.querySelectorAll("button")];
      await act(async () => actions()[1]!.click());
      await act(async () => actions()[2]!.click());
      expect(mocks.setVoiceForBot.mock.calls).toEqual([
        ["bot-fixture", "voice-b"],
        ["bot-fixture", "voice-c"],
      ]);

      await act(async () => {
        if (firstSucceeds) first.resolve();
        else first.reject(new Error("First save failed"));
      });
      expect(actions().map((action) => action.dataset.state)).toEqual(["off", "off", "on"]);
      expect(container.textContent).not.toContain("Could not save that voice");
      expect(mocks.speak).not.toHaveBeenCalled();

      await act(async () => {
        if (latestSucceeds) latest.resolve();
        else latest.reject(new Error("Latest save failed"));
      });
      const savedIndex = latestSucceeds ? 2 : firstSucceeds ? 1 : 0;
      expect(actions().map((action) => action.dataset.state)).toEqual(
        [0, 1, 2].map((index) => (index === savedIndex ? "on" : "off")),
      );
      if (latestSucceeds) {
        expect(container.textContent).not.toContain("Could not save that voice");
        expect(mocks.speak).toHaveBeenCalledExactlyOnceWith("Hi, I'm Fixture.", {
          voice: "voice-c",
        });
      } else {
        expect(container.textContent).toContain("Could not save that voice");
        expect(mocks.speak).not.toHaveBeenCalled();
      }
    },
  );

  it.each([{ voices: [] }, { voices: offered.slice(0, 1) }])(
    "shows a plain row without a menu for $voices.length voices",
    async ({ voices }) => {
      mocks.deviceVoices.mockResolvedValue(voices);
      await render();
      expect(menu()).toBeNull();
      const label = [...container.querySelectorAll("span")].find(
        (item) => item.textContent === "Device voice",
      )!;
      expect(label.parentElement!.lastElementChild!.tagName).toBe("SPAN");
      expect(label.parentElement!.lastElementChild!.getAttribute("data-style")).toContain(
        '"textAlign":"right"',
      );
      expect(container.querySelector("i")).toBeNull();
    },
  );

  it("keeps a destructive retry row after failure and replaces it with a menu on success", async () => {
    mocks.deviceVoices.mockRejectedValueOnce(new Error("Load failed"));
    await render();
    expect(menu()).toBeNull();
    expect(container.querySelector("i")).toBeNull();
    const retry = () =>
      [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("Could not load voices"),
      )!;
    expect(retry().querySelectorAll("span")[1]!.dataset.style).toContain('"color":"error"');
    mocks.deviceVoices.mockRejectedValueOnce(new Error("Still unavailable"));
    await act(async () => retry().click());
    expect(menu()).toBeNull();
    await act(async () => retry().click());
    expect(menu()).not.toBeNull();
    expect(container.textContent).not.toContain("Could not load voices");
    expect(mocks.speak).not.toHaveBeenCalled();
  });

  it("keeps the saved model visible and saves a confirmed replacement on its exact connection", async () => {
    const normal = mocks.rpc.getMockImplementation();
    const sol = "gpt-6.2-sol";
    const astra = "gpt-6.2-astra";
    mocks.rpc.mockImplementation(async (procedure: string, input?: unknown) => {
      if (procedure === "models/list")
        return [
          { provider: "openai-codex", id: "dated-sol", label: sol },
          { provider: "openai-codex", id: "dated-astra", label: astra },
        ];
      if (procedure === "bots/get")
        return {
          ...(await normal?.(procedure, input)),
          modelProvider: "openai-codex",
          modelCredentialId: "one",
          modelId: sol,
        };
      if (procedure === "models/credentials") {
        expect(input).toEqual({ includeBotModels: true });
        return [
          {
            id: "one",
            provider: "openai-codex",
            label: "Subscription",
            connectionRevision: 3,
            modelId: sol,
            botModelIds: [astra],
          },
        ];
      }
      return normal?.(procedure, input);
    });
    await render();
    const button = (text: string) =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === text)!;
    await act(async () => button("Advanced").click());
    expect(container.querySelector('[data-menu="Model"] [data-state="on"]')?.textContent).toBe(sol);
    await act(async () => button(`Subscription · ${astra}`).click());
    await act(async () => button("Save").click());
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/update",
      expect.objectContaining({
        modelProvider: "openai-codex",
        modelCredentialId: "one",
        modelId: astra,
        expectedRevision: 3,
      }),
    );
  });

  it("captures the displayed Bot connection revision after the same settings route changes", async () => {
    const connection = (id: string, revision: number) => ({
      id,
      provider: "openai-compatible",
      label: id,
      hasKey: true,
      isDefault: true,
      modelId: "model-a",
      enabledModelIds: ["model-a", "model-b"],
      connectionRevision: revision,
      thinkingLevels: ["low", "high"],
    });
    mocks.botId = "bot-a";
    mocks.rpc.mockImplementation(async (procedure: string, input: { botId?: string }) => {
      if (procedure === "bots/get")
        return {
          id: input.botId,
          name: input.botId,
          title: "",
          description: "",
          color: "#62A8EC",
          computerMode: "team",
          modelProvider: "openai-compatible",
          modelId: "model-a",
          modelCredentialId: input.botId === "bot-a" ? "connection-a" : "connection-b",
          thinkingLevel: null,
          autoSpeak: false,
        };
      if (procedure === "models/credentials")
        return [connection("connection-a", 7), connection("connection-b", 9)];
      if (procedure === "me") return {};
      return [];
    });
    await render();
    const namedButton = (label: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (entry) => entry.textContent === label,
      );
      if (!found) throw new Error(`Missing button ${label}`);
      return found;
    };
    await act(async () => namedButton("Advanced").click());
    const choice = [...container.querySelectorAll('[data-menu="Model"] button')].find(
      (entry) =>
        entry.getAttribute("data-choice") ===
        `choice:${modelOptionKey("openai-compatible", "model-b", "connection-a")}`,
    );
    if (!(choice instanceof HTMLButtonElement)) throw new Error("Missing explicit model choice");
    await act(async () => choice.click());
    mocks.botId = "bot-b";
    await render();
    const high = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-menu="Thinking"] button'),
    ].find((entry) => entry.textContent === "High");
    if (!high) throw new Error("Missing thinking level");
    await act(async () => high.click());
    await act(async () => namedButton("Save").click());
    expect(
      mocks.rpc.mock.calls.find(([procedure]) => procedure === "bots/update")?.[1],
    ).toMatchObject({
      botId: "bot-b",
      modelCredentialId: "connection-b",
      modelId: "model-a",
      thinkingLevel: "high",
      expectedRevision: 9,
    });
  });

  it("refreshes the read-aloud revision without rebaselining concurrent instructions", async () => {
    let hadConflict = false;
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === "bots/get")
        return {
          id: "bot-fixture",
          name: "Fixture",
          title: "",
          description: "",
          instructions: hadConflict ? "Concurrent instructions" : "Original instructions",
          color: "#62A8EC",
          computerMode: "team",
          readAloudRevision: hadConflict ? 3 : 2,
          autoSpeak: false,
          autoSpeakInherited: false,
        };
      if (procedure === "preferences/readAloudForBot") return { enabled: true, source: "account" };
      if (procedure === "bots/update" && !hadConflict) {
        hadConflict = true;
        throw Object.assign(new Error("Settings changed"), {
          code: "CONFLICT",
          data: { reason: "read_aloud_changed" },
        });
      }
      if (procedure === "me") return {};
      return [];
    });
    const click = async (label: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === label,
      );
      if (!found) throw new Error(`Missing button ${label}`);
      await act(async () => found.click());
    };
    await render();
    await click("Use Space default");
    expect(container.textContent).toContain("My default");
    await click("Save");
    expect(container.textContent).toContain("Settings changed elsewhere.");
    await click("Use Space default");
    await click("Save");
    const writes = mocks.rpc.mock.calls.filter(([procedure]) => procedure === "bots/update");
    expect(writes).toHaveLength(2);
    expect(writes[1]?.[1]).toMatchObject({
      autoSpeakInherited: true,
      expectedReadAloudRevision: 3,
    });
    expect(writes[1]?.[1]).not.toHaveProperty("instructions");
    expect(writes[1]?.[1]).not.toHaveProperty("expectedInstructions");
  });

  it("preserves Model/Thinking menus and their empty default choice", async () => {
    const onChange = vi.fn();
    const props: ComponentProps<typeof MenuPicker> = {
      label: "Model",
      choices: [
        { key: "", label: "Default" },
        { key: "model-a", label: "Model A" },
      ],
      value: "model-a",
      onChange,
    };
    await act(async () => root.render(<MenuPicker {...props} />));
    const actions = container.querySelectorAll("button");
    expect(actions[1]!.dataset.state).toBe("on");
    await act(async () => actions[0]!.click());
    expect(onChange).toHaveBeenCalledWith("");
    expect(container.querySelector("i")!.dataset.ios).toBe("chevron.up.chevron.down");
  });
});
