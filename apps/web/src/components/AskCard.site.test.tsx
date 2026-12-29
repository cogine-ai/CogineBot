// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AskBlock } from "./AskCard";
import { AskCard } from "./AskCard";

vi.mock("@lingui/core/macro", () => ({ t: String.raw }));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: String.raw }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: ReactNode }) => children,
}));

it.each([
  { site: "example.com", label: "Always allow example.com" },
  { site: undefined, label: "Always allow this tool" },
  {
    site: undefined,
    approvalScope: "connector_batch" as const,
    label: "Always allow these actions",
  },
])(
  "renders $label and preserves the exact Always answer",
  async ({ site, label, approvalScope }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const answer = vi.fn(async () => {});
    const block: AskBlock = {
      kind: "ask",
      text: "Open this URL?",
      status: "pending",
      approvalEffectId: "effect-1",
      site,
      approvalScope,
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: approvalScope ? label : "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
    };
    try {
      await act(async () => root.render(<AskCard block={block} canAnswer onAnswer={answer} />));
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === label,
      );
      expect(button).toBeDefined();
      if (site || approvalScope)
        expect(container.textContent).not.toContain("Always allow this tool");
      await act(async () => button!.click());
      expect(answer).toHaveBeenCalledExactlyOnceWith("always", undefined);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("renders Allow web lookups for this run and its answered label", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const answer = vi.fn(async () => {});
  const pending: AskBlock = {
    kind: "ask",
    text: "Review before web_search",
    approvalReason: "cross_chat_history",
    status: "pending",
    approvalEffectId: "effect-web",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "allow_run_web_read", label: "Allow web lookups for this run" },
      { id: "deny", label: "Deny" },
    ],
  };
  try {
    await act(async () => root.render(<AskCard block={pending} canAnswer onAnswer={answer} />));
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Allow web lookups for this run",
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(answer).toHaveBeenCalledExactlyOnceWith("allow_run_web_read", undefined);

    const answered: AskBlock = { ...pending, status: "answered", answer: "allow_run_web_read" };
    await act(async () =>
      root.render(<AskCard block={answered} canAnswer={false} onAnswer={answer} />),
    );
    expect(container.textContent).toContain("Allowed web lookups for this run");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows Manage website access shortcut only on pending new_website cards when permitted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const answer = vi.fn(async () => {});
  const manage = vi.fn();
  const newSite: AskBlock = {
    kind: "ask",
    text: "Review before web_fetch",
    approvalReason: "new_website",
    site: "algolia.com",
    status: "pending",
    approvalEffectId: "effect-site",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow algolia.com" },
      { id: "deny", label: "Deny" },
    ],
  };
  try {
    await act(async () =>
      root.render(
        <AskCard block={newSite} canAnswer onAnswer={answer} onManageWebsiteAccess={manage} />,
      ),
    );
    const link = container.querySelector('[data-testid="manage-website-access-link"]');
    expect(link?.textContent).toBe("Manage website access");
    await act(async () => (link as HTMLButtonElement).click());
    expect(manage).toHaveBeenCalledTimes(1);

    // Hidden when answered
    await act(async () =>
      root.render(
        <AskCard
          block={{ ...newSite, status: "answered", answer: "allow" }}
          canAnswer={false}
          onAnswer={answer}
          onManageWebsiteAccess={manage}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="manage-website-access-link"]')).toBeNull();

    // Hidden for cross_chat_history
    await act(async () =>
      root.render(
        <AskCard
          block={{ ...newSite, approvalReason: "cross_chat_history" }}
          canAnswer
          onAnswer={answer}
          onManageWebsiteAccess={manage}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="manage-website-access-link"]')).toBeNull();

    await act(async () =>
      root.render(
        <AskCard
          block={{
            ...newSite,
            approvalReason: undefined,
            backgroundConfirmation: true,
            site: undefined,
          }}
          canAnswer
          onAnswer={answer}
          onManageWebsiteAccess={manage}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="manage-website-access-link"]')).toBeNull();
    expect(container.textContent).toContain("This background action needs your confirmation.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
