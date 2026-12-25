// @vitest-environment jsdom

import { ORPCError } from "@orpc/client";
import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), get: vi.fn() }));
const memory = vi.hoisted(() => ({
  list: vi.fn().mockResolvedValue([]),
  download: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../lib/rpc", () => ({
  rpc: { agentSkills: api, memory: { list: memory.list, update: memory.update } },
}));
vi.mock("../lib/artifact-open", () => ({ downloadArtifactBytes: memory.download }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
      <button {...props} />
    ),
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    Skeleton: Container,
    Tabs: Container,
    TabsList: Container,
    TabsTrigger: Container,
    TabsContent: Container,
    Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  };
});

import { KnowledgeSection, PersonalMemory, SpaceMemorySection } from "./KnowledgeSection";

it("keeps a stale personal Space edit open with the revision it started from", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = { id: "personal", path: "MEMORY.md", content: "First", revision: 2 };
  memory.list
    .mockResolvedValueOnce([original])
    .mockResolvedValueOnce([{ ...original, content: "Saved on mobile", revision: 3 }]);
  memory.update.mockRejectedValueOnce(new ORPCError("CONFLICT"));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) =>
    act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes(label))!
        .click();
    });
  try {
    await act(async () => root.render(<SpaceMemorySection />));
    await click("MEMORY.md");
    const editor = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        editor,
        "Web draft",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save");
    expect(memory.update).toHaveBeenCalledWith({
      documentId: original.id,
      content: "Web draft",
      expectedRevision: 2,
    });
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(editor.value).toBe("Web draft");
    await click("Cancel");
    await click("MEMORY.md");
    expect(container.querySelector("textarea")?.value).toBe("Saved on mobile");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    memory.list.mockReset().mockResolvedValue([]);
    memory.update.mockReset();
    vi.unstubAllGlobals();
  }
});

it("exports the latest Bot documents in the shared Markdown format", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = { id: "one", path: "MEMORY.md", content: "Old", revision: 1 };
  memory.list.mockResolvedValueOnce([original]).mockResolvedValueOnce([
    { ...original, content: "Latest", revision: 2 },
    { id: "two", path: "notes.md", content: "中文", revision: 1 },
  ]);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PersonalMemory botId="bot-fixture" />));
    const download = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Download as markdown",
    );
    expect(download).toBeDefined();
    await act(async () => download!.click());
    expect(memory.list).toHaveBeenCalledTimes(2);
    expect(memory.list).toHaveBeenLastCalledWith({ botId: "bot-fixture", scope: "bot" });
    expect(memory.download).toHaveBeenCalledWith(
      "memory.md",
      "text/markdown",
      new TextEncoder().encode("# MEMORY.md\n\nLatest\n\n# notes.md\n\n中文"),
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("disables skill rows while a completed save is refreshing the catalog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const skill = {
    id: "skill-fixture",
    name: "greeting",
    description: "Greet politely",
    content: "Hello",
  };
  let finishRefresh!: (value: (typeof skill)[]) => void;
  const refresh = new Promise<(typeof skill)[]>((resolve) => {
    finishRefresh = resolve;
  });
  api.list.mockResolvedValueOnce([skill]).mockReturnValueOnce(refresh);
  api.create.mockResolvedValue(skill);
  api.get.mockResolvedValue(skill);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    await act(async () => button("New skill").click());
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(button("greeting").disabled).toBe(true);
    await act(async () => button("greeting").click());
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => finishRefresh([skill]));
    expect(button("greeting").disabled).toBe(false);
    await act(async () => button("greeting").click());
    expect(container.querySelector("textarea")?.value).toBe("Hello");
  } finally {
    await act(async () => {
      finishRefresh([skill]);
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("labels the skills tab as shared and badges built-in and plugin skills", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog: AgentSkillCatalogEntry[] = [
    {
      id: "builtin:interrogate",
      name: "Interrogate",
      description: "Review a change",
      source: "builtin",
      readOnly: true,
    },
    {
      id: "plugin:mail",
      name: "Triage mail",
      description: "Sort the inbox",
      source: "plugin",
      readOnly: true,
    },
    {
      id: "user-1",
      name: "greeting",
      description: "Greet politely",
      source: "user",
      readOnly: false,
    },
  ];
  api.list.mockReset();
  api.get.mockReset();
  api.list.mockResolvedValueOnce(catalog);
  api.get.mockImplementation(async ({ skillId }: { skillId: string }) => {
    const entry = catalog.find((skill) => skill.id === skillId);
    if (!entry) throw new Error(`Missing skill: ${skillId}`);
    return { ...entry, content: "Steps", createdAt: "", updatedAt: "" };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    expect(container.textContent).toContain("Shared skills");
    expect(button("Interrogate").textContent).toContain("Built-in");
    expect(button("Triage mail").textContent).toContain("Plugin");
    expect(button("greeting").textContent).not.toContain("Built-in");
    expect(button("greeting").textContent).not.toContain("Plugin");
    await act(async () => button("Interrogate").click());
    expect(container.querySelector("textarea")?.readOnly).toBe(true);
    expect(container.textContent).toContain("Built-in");
    expect(button("Close")).toBeTruthy();
    expect(container.textContent).not.toContain("Delete");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["update", "remove"])(
  "retains a skill draft after a stale %s and refreshes on exit",
  async (operation) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const skill = {
      id: "one",
      source: "user",
      readOnly: false,
      name: "digest",
      description: "Summary",
      content: "Initial",
      updatedAt: "2026-10-21T00:00:00.000Z",
    };
    const newest = {
      ...skill,
      name: "summary",
      content: "Newer",
      updatedAt: "2026-10-21T00:02:00.000Z",
    };
    const write = vi.fn().mockRejectedValue(new ORPCError("PRECONDITION_FAILED"));
    Object.assign(api, { [operation]: write });
    api.list.mockReset().mockResolvedValueOnce([skill]).mockResolvedValueOnce([newest]);
    api.get.mockReset().mockResolvedValueOnce(skill).mockResolvedValueOnce(newest);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const button = (text: string) =>
      [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
    const click = async (text: string) => act(async () => button(text).click());
    try {
      await act(async () =>
        root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
      );
      await click("digest");
      const field = container.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Edited",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (operation === "update") await click("Save");
      else {
        await click("Delete");
        await click("Confirm delete");
      }
      expect(write).toHaveBeenCalledWith({
        skillId: skill.id,
        expectedUpdatedAt: skill.updatedAt,
        ...(operation === "update" && { content: "Edited" }),
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "This skill changed",
      );
      expect(field.value).toBe("Edited");
      expect(button("Save").disabled).toBe(true);
      expect(button("Delete").disabled).toBe(true);
      await click("Cancel");
      await click("summary");
      expect(container.querySelector("textarea")?.value).toBe("Newer");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
