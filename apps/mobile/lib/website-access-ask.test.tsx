// @vitest-environment jsdom
import type { MessageBlock } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@expo/ui", () => ({
  Checkbox: () => null,
  Column: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Host: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios", select: <T,>(obj: Record<string, T>) => obj.ios ?? obj.default },
  StyleSheet: {
    hairlineWidth: 1,
    create: <T,>(styles: T) => styles,
  },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../components/thread/ChoiceRow", () => ({
  ChoiceRow: () => null,
}));

vi.mock("../components/AskActions", () => ({
  AskActions: () => null,
}));

vi.mock("../components/approval-details", () => ({
  ApprovalDetails: () => null,
}));

vi.mock("../components/website-login-sheet", () => ({
  WebsiteLoginSheet: () => null,
}));

vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("./native", () => ({
  useMobileTokens: () => ({
    border: "#ccc",
    card: "#fff",
    foreground: "#111",
    mutedForeground: "#666",
    background: "#fff",
    destructive: "#c00",
    success: "#090",
  }),
  useResolvedAppearance: () => "light",
}));

vi.mock("./i18n", () => ({
  t: (key: string) => key,
  useI18n: () => ({ t: (key: string) => key }),
}));

import { ChoiceAskCard } from "../components/thread/AskBlock";

it("renders Manage website access shortcut on mobile only for pending new_website cards", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const answer = vi.fn(async () => {});
  const manageWebsiteAccess = vi.fn();

  const pendingNewSite: Extract<MessageBlock, { kind: "ask" }> = {
    kind: "ask",
    text: "Review before web_fetch",
    approvalReason: "new_website",
    site: "algolia.com",
    status: "pending",
    approvalEffectId: "eff-1",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "always", label: "Always allow algolia.com" },
      { id: "deny", label: "Deny" },
    ],
  };

  try {
    await act(async () =>
      root.render(
        <ChoiceAskCard
          ask={pendingNewSite}
          canAnswer
          onAnswer={answer}
          onManageWebsiteAccess={manageWebsiteAccess}
        />,
      ),
    );
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Manage website access",
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(manageWebsiteAccess).toHaveBeenCalledTimes(1);

    // Hidden when answered
    await act(async () =>
      root.render(
        <ChoiceAskCard
          ask={{ ...pendingNewSite, status: "answered", answer: "allow" }}
          canAnswer={false}
          onAnswer={answer}
          onManageWebsiteAccess={manageWebsiteAccess}
        />,
      ),
    );
    expect(container.textContent).not.toContain("Manage website access");

    // Hidden for cross_chat_history
    await act(async () =>
      root.render(
        <ChoiceAskCard
          ask={{ ...pendingNewSite, approvalReason: "cross_chat_history" }}
          canAnswer
          onAnswer={answer}
          onManageWebsiteAccess={manageWebsiteAccess}
        />,
      ),
    );
    expect(container.textContent).not.toContain("Manage website access");

    await act(async () =>
      root.render(
        <ChoiceAskCard
          ask={{
            ...pendingNewSite,
            approvalReason: undefined,
            backgroundConfirmation: true,
            site: undefined,
          }}
          canAnswer
          onAnswer={answer}
          onManageWebsiteAccess={manageWebsiteAccess}
        />,
      ),
    );
    expect(container.textContent).not.toContain("Manage website access");
    expect(container.textContent).toContain("This background action needs your confirmation.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
