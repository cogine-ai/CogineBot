// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../model-picker", () => import("../model-picker-test"));
vi.mock("../../lib/rpc", () => ({
  currentSpaceSelectionGeneration: () => 0,
  rpc: {
    bots: { privateReminders: vi.fn(async () => null), setPrivateReminders: vi.fn() },
    voice: { voices: vi.fn(async () => []) },
    models: {
      credentials: vi.fn(async () => []),
      list: vi.fn(async () => []),
    },
    me: vi.fn(async () => ({})),
  },
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`,
          "",
        );
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
  NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"button"> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange?.(!checked)}
      {...props}
    />
  ),
  Toggle: ({
    pressed: _pressed,
    onPressedChange: _onPressedChange,
    ...props
  }: ComponentProps<"button"> & {
    pressed?: boolean;
    onPressedChange?: (pressed: boolean) => void;
    variant?: string;
  }) => <button type="button" {...props} />,
}));
vi.mock("../KnowledgeSection", () => ({ KnowledgeSection: () => null }));
vi.mock("./avatar-studio-popover", () => ({
  AvatarStudioPopover: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
  }) => (
    <button
      type="button"
      data-testid="avatar-choice"
      data-value={value}
      onClick={() => onChange("#62A8EC::shape_10")}
    >
      Choose avatar
    </button>
  ),
}));
vi.mock("./bot-credentials", () => ({ BotCredentialsSection: () => null }));

import { rpc } from "../../lib/rpc";
import { BotSettings } from "./bot-panel";

const bot = {
  id: "bot-1",
  spaceId: "space-1",
  name: "Ada",
  title: "Helper",
  description: "Helps",
  instructions: "Helps",
  color: "ink",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "thread-1",
  preview: "",
  status: "idle",
  computerMode: "dedicated",
  role: "general",
  updatedAt: "2026-09-01T00:00:00.000Z",
  createdAt: "2026-09-01T00:00:00.000Z",
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  disabledBuiltinTools: ["remember"],
  webhookConfigured: false,
  spawnKey: null,
} as Bot;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

type SavePatch = { disabledBuiltinTools?: string[]; color?: string; name?: string };

function setField(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submitToolName(input: HTMLInputElement, value: string) {
  await act(async () => {
    setField(input, value);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flush();
}

async function renderSettings(onSave: (patch: SavePatch) => Promise<void>, currentBot = bot) {
  await act(async () => {
    root.render(
      <BotSettings
        bot={currentBot}
        memoryProviderConfigured={false}
        onSkillsChange={() => undefined}
        onSave={async (patch) => {
          await onSave(patch);
          return undefined;
        }}
        onExport={async () => undefined}
        onClear={() => undefined}
      />,
    );
  });
  await flush();
  const tools = container.querySelector<HTMLButtonElement>('[data-page="tools"]')!;
  if (!container.querySelector('[id$="-disabled-tools"]')) await act(async () => tools.click());
}

async function renderMainSettings(
  onSave: (patch: SavePatch & { role?: string }) => Promise<void>,
  currentBot: Bot,
) {
  await act(async () => {
    root.render(
      <BotSettings
        bot={currentBot}
        memoryProviderConfigured={false}
        onSkillsChange={() => undefined}
        onSave={async (patch) => {
          await onSave(patch);
          return undefined;
        }}
        onExport={async () => undefined}
        onClear={() => undefined}
      />,
    );
  });
  await flush();
}

describe("BotSettings private reminders", () => {
  it("saves only the selected source, reloads conflicts, and never resubmits the old choice", async () => {
    const current = {
      revision: "first",
      primary: true,
      enabled: true,
      replacesReminders: false,
      sources: [
        { kind: "mail" as const, name: "Work", key: "first-mail", selected: false },
        { kind: "calendar" as const, name: "Work", key: "second-calendar", selected: false },
      ],
    };
    const read = vi
      .mocked(rpc.bots.privateReminders)
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({
        ...current,
        revision: "reloaded",
        primary: false,
        enabled: false,
        sources: [],
      });
    const save = vi
      .mocked(rpc.bots.setPrivateReminders)
      .mockClear()
      .mockResolvedValueOnce({
        ...current,
        revision: "second",
        sources: current.sources.map((s) => ({ ...s, selected: s.kind === "mail" })),
      })
      .mockRejectedValueOnce(new Error("conflict"));
    const onSave = vi.fn();
    await renderMainSettings(onSave, bot);
    const control = (title: string) =>
      [...container.querySelectorAll("label")].find((label) => label.textContent === title)
        ?.control as HTMLButtonElement;
    const mail = control("Urgent email Work");
    const calendar = control("Schedule changes Work");
    await act(async () => mail.click());
    expect(save).toHaveBeenCalledWith(
      {
        botId: bot.id,
        revision: "first",
        change: { kind: "source", key: "first-mail", value: true },
      },
      expect.objectContaining({ context: { spaceId: bot.spaceId } }),
    );
    expect(mail.getAttribute("aria-checked")).toBe("true");
    expect(calendar.getAttribute("aria-checked")).toBe("false");
    await act(async () => calendar.click());
    expect(save.mock.calls[1]?.[0].revision).toBe("second");
    const reload = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Reload",
    );
    await act(async () => reload!.click());
    expect(read).toHaveBeenLastCalledWith(
      { botId: bot.id },
      expect.objectContaining({ context: { spaceId: bot.spaceId } }),
    );
    expect(container.textContent).toContain("Primary Bot");
    expect(container.textContent).not.toContain("Proactive reminders");
    expect(save).toHaveBeenCalledTimes(2);
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("BotSettings role", () => {
  const select = () => container.querySelector<HTMLSelectElement>('select[id$="-role"]')!;

  const roles = ["general", "product", "coding", "review", "testing"] as const;

  it.each(roles)("opens and closes a %s Bot without saving", async (role) => {
    const onSave = vi.fn(async () => undefined);
    await renderMainSettings(onSave, { ...bot, role });

    expect(select().value).toBe(role);
    expect([...select().options].map((option) => option.value)).toEqual(roles);
    expect([...select().options].map((option) => option.textContent)).toEqual([
      "General",
      "Product",
      "Coding",
      "Review",
      "Testing",
    ]);
    await act(async () => root.render(null));
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each(roles)("saves only the role when changed to %s", async (role) => {
    const onSave = vi.fn(async () => undefined);
    await renderMainSettings(onSave, { ...bot, role: role === "general" ? "testing" : "general" });

    await act(async () => {
      const element = select();
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        element,
        role,
      );
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ role });
    expect(select().value).toBe(role);
  });
});

describe("BotSettings disabled tools", () => {
  it("omits the disabled-tool list from an unrelated save", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);

    const name = container.querySelector<HTMLInputElement>('[id$="-name"]')!;
    await act(async () => setField(name, "New name"));
    await act(async () => name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("disabledBuiltinTools");
  });

  it("sends the disabled-tool list when that list changes", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);

    const toggle = container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]');
    if (!toggle) throw new Error("Missing tool toggle");
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ disabledBuiltinTools: [] }));
  });

  it("uses a refreshed server list for the next addition and removal", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["web_fetch"] });
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "web_search");
    expect(onSave.mock.calls[0]?.[0].disabledBuiltinTools).toEqual(["web_fetch", "web_search"]);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-web_fetch"]')!.click();
    });
    expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["web_search"]);
  });

  it.each([false, true])(
    "rebases a refresh during an in-flight save (reject: %s)",
    async (reject) => {
      let release: (() => void) | undefined;
      const onSave = vi
        .fn<(patch: SavePatch) => Promise<void>>()
        .mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (reject) throw new Error("Network failed");
        })
        .mockResolvedValue(undefined);
      await renderSettings(onSave);
      const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]')!;
      await submitToolName(input, "web_search");
      await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["web_fetch"] });
      await act(async () => {
        release?.();
      });
      await flush();
      expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
      expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
      if (reject) {
        expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();
        await submitToolName(input, "web_search");
      }
      expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["web_fetch", "web_search"]);
      expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    },
  );

  it("rebases queued edits and a removal on a refresh during a save", async () => {
    let release: (() => void) | undefined;
    const onSave = vi
      .fn<(patch: SavePatch) => Promise<void>>()
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      })
      .mockResolvedValue(undefined);
    await renderSettings(onSave);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "web_search");
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["remember", "web_fetch"] });
    await act(async () => {
      release?.();
    });
    await flush();
    expect(onSave.mock.calls.map(([patch]) => patch.disabledBuiltinTools)).toEqual([
      [],
      ["web_fetch"],
      ["web_fetch", "web_search"],
    ]);
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
  });

  it("reconciles a fresh server list even when it matches the opening value", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]')!.click();
    });
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["remember"] });
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "web_search");
    expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["remember", "web_search"]);
  });

  it("drops a failed disable so the same name can be saved again", async () => {
    let fail = true;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => {
      if (fail) throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "web_search");

    expect(container.textContent).toContain("Network failed");
    expect(container.textContent).toContain("remember");
    expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();

    fail = false;
    await submitToolName(input, "web_search");

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ disabledBuiltinTools: ["remember", "web_search"] }),
    );
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Network failed");
  });

  it("restores a tool when turning it back on fails", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => {
      throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const toggle = container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]');
    if (!toggle) throw new Error("Missing tool toggle");
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(container.textContent).toContain("Network failed");
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ disabledBuiltinTools: [] }));
  });

  it("keeps a newer disable when an earlier save fails", async () => {
    let releaseFirst: (() => void) | undefined;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async (patch) => {
      const tools = patch.disabledBuiltinTools ?? [];
      if (tools.includes("web_search") && !tools.includes("web_fetch")) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new Error("Network failed");
      }
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "web_search");
    expect(releaseFirst).toBeTypeOf("function");
    await submitToolName(input, "web_fetch");

    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();

    await act(async () => {
      releaseFirst?.();
    });
    await flush();
    await flush();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        disabledBuiltinTools: ["remember", "web_search", "web_fetch"],
      }),
    );
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Network failed");
  });

  it("returns to the last saved list when a later disable also fails", async () => {
    let releaseFirst: (() => void) | undefined;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async (patch) => {
      const tools = patch.disabledBuiltinTools ?? [];
      if (tools.includes("web_search") && !tools.includes("web_fetch")) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "web_search");
    await submitToolName(input, "web_fetch");
    await act(async () => {
      releaseFirst?.();
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("Network failed");
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).toBeNull();
  });

  it("clears an unknown-tool error while the name is edited and keeps other errors", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => {
      throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLInputElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");

    await act(async () => {
      setField(input, "not_a_tool");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain("Unknown tool");

    await act(async () => {
      setField(input, "web");
    });
    await flush();
    expect(container.textContent).not.toContain("Unknown tool");

    await submitToolName(input, "web_search");
    expect(container.textContent).toContain("Network failed");

    await act(async () => {
      setField(input, "web_search");
    });
    await flush();
    expect(container.textContent).toContain("Network failed");
    expect(container.textContent).not.toContain("Unknown tool");
  });
});

describe("BotSettings avatar auto-save", () => {
  it("shows a failed save and retries the same preview without changing Bot settings", async () => {
    const onSave = vi
      .fn<(patch: SavePatch) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Network failed"))
      .mockResolvedValue(undefined);
    await renderSettings(onSave);
    const choice = container.querySelector<HTMLButtonElement>('[data-testid="avatar-choice"]')!;
    await act(async () => {
      choice.click();
    });
    await flush();
    expect(choice.dataset.value).toBe("#62A8EC::shape_10");
    expect(container.textContent).toContain("Network failed");
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Retry")
        ?.click();
    });
    await flush();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(onSave.mock.calls[0]?.[0]);
    expect(onSave.mock.calls[1]?.[0]).toHaveProperty("color", "#62A8EC::shape_10");
    expect(onSave.mock.calls[1]?.[0]).not.toHaveProperty("disabledBuiltinTools");
    expect(container.textContent).not.toContain("Network failed");
  });
});
