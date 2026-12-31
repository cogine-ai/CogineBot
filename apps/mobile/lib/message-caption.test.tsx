// @vitest-environment jsdom

import { lightTokens } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageCaption } from "../components/message-caption";
import { CollapsibleBotCaption, MessageTextCard } from "../components/thread/MessageTextCard";
import type { MobileMessage } from "./api";
import { activateUiLocale } from "./i18n";

const linking = vi.hoisted(() => ({
  canOpenURL: vi.fn(async () => true),
  openURL: vi.fn(async () => undefined),
  openPage: vi.fn(),
}));

vi.mock("./use-open-page", () => ({ useOpenPrivatePage: () => linking.openPage }));
vi.mock("./appearance", () => ({ mobileTokens: () => lightTokens }));
vi.mock("./native", () => ({ useResolvedAppearance: () => "light" }));

vi.mock("./api", () => ({
  blockText: ({ blocks }: MobileMessage) =>
    blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("\n"),
}));

vi.mock("react-native", () => {
  function View({
    children,
    testID,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    style?: unknown;
  }) {
    const flat = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return createElement("div", { "data-testid": testID, style: flat }, children);
  }
  function Pressable({
    children,
    testID,
    accessibilityRole,
    accessibilityState,
    onPress,
    style,
  }: {
    children?: ReactNode;
    testID?: string;
    accessibilityRole?: string;
    accessibilityState?: { expanded?: boolean };
    onPress?: (event: { stopPropagation?: () => void }) => void;
    style?: unknown;
  }) {
    const flat = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return createElement(
      "div",
      {
        "data-testid": testID,
        role: accessibilityRole,
        "aria-expanded": accessibilityState?.expanded,
        onClick: onPress ? () => onPress({ stopPropagation: () => undefined }) : undefined,
        style: flat,
      },
      children,
    );
  }
  function Text(props: {
    children?: ReactNode;
    style?: unknown;
    accessibilityRole?: string;
    onPress?: () => void;
  }) {
    const style = Array.isArray(props.style) ? Object.assign({}, ...props.style) : props.style;
    return createElement(
      "span",
      { style, role: props.accessibilityRole, onClick: props.onPress },
      props.children,
    );
  }
  return {
    View,
    Text,
    ScrollView: View,
    Pressable,
    TextInput: Text,
    Image: () => createElement("img"),
    Animated: { View, createAnimatedComponent: (component: unknown) => component },
    StyleSheet: {
      create: <T,>(styles: T) => styles,
      flatten: (styles: unknown) => (Array.isArray(styles) ? Object.assign({}, ...styles) : styles),
      hairlineWidth: 1,
    },
    Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
    Linking: linking,
    Alert: {
      alert: (
        _title: string,
        _message: string,
        buttons: Array<{ text: string; onPress?: () => void }>,
      ) => buttons.find((button) => button.text === "Open")?.onPress?.(),
    },
    I18nManager: { isRTL: false },
  };
});

describe("message captions", () => {
  let root: Root;
  let container: HTMLDivElement;
  const caption = "**important** https://example.test/docs";

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    activateUiLocale("en");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function render(role: "bot" | "user", streaming = false) {
    act(() => {
      root.render(
        <MessageCaption
          role={role}
          text={caption}
          tokens={lightTokens}
          colorScheme="light"
          streaming={streaming}
        />,
      );
    });
  }

  it("formats bot Markdown through ChatMarkdown", () => {
    render("bot");

    // A bare address shows as host and path, joined to its site icon and isolated.
    expect(container.textContent).toBe("important \u2060\u2068example.test/docs\u2069");
    expect(container.querySelector('[style*="font-weight: 700"]')?.textContent).toBe("important");
    expect(container.textContent).not.toContain("**");
  });

  it("shows a structured owner notice before the Bot message body", () => {
    const message: MobileMessage = {
      id: "notice",
      role: "bot",
      blocks: [{ kind: "text", ownerNotice: "stuck", text: "An input is missing." }],
    };
    act(() => {
      root.render(<MessageTextCard message={message} actionProps={{}} />);
    });
    expect(container.querySelector("span")?.textContent).toBe("Stuck");
    expect(container.textContent).toContain("An input is missing.");
  });

  it("keeps a text-only decision notice distinct from computer takeover", () => {
    const message: MobileMessage = {
      id: "decision-only",
      role: "bot",
      blocks: [{ kind: "text", ownerNotice: "decide", text: "Choose the launch date." }],
    };
    act(() => root.render(<MessageTextCard message={message} actionProps={{}} />));
    expect(container.querySelector("span")?.textContent).toBe("Needs you");
    act(() => {
      activateUiLocale("zh-CN");
    });
    expect(container.querySelector("span")?.textContent).toBe("等你决定");
    expect(container.textContent).not.toContain("需要你接管");
    expect(container.textContent).toContain("Choose the launch date.");
  });

  it("keeps user Markdown literal through LinkifiedText and links explicit URLs", async () => {
    render("user");

    expect(container.textContent).toBe("**important** \u2060\u2068example.test/docs\u2069");
    expect(container.querySelector('[style*="font-weight: 700"]')).toBeNull();
    const link = container.querySelector<HTMLElement>('[role="link"]');
    expect(link?.textContent).toBe("\u2060\u2068example.test/docs\u2069");

    await act(async () => link?.click());

    expect(linking.openURL).toHaveBeenCalledWith("https://example.test/docs");
  });
  it("only opens a canonical Page reference and keeps the author's syntax literal", async () => {
    const role = "user";
    act(() => {
      root.render(
        <MessageCaption
          role={role}
          text={"[Plan](page:page-1)\nKeep [Manual](page:page-2)."}
          pageContext={{ title: "Plan", pageId: "page-1" }}
          tokens={lightTokens}
          colorScheme="light"
          streaming={false}
        />,
      );
    });

    const links = [...container.querySelectorAll<HTMLElement>('[role="link"]')];
    expect(links).toHaveLength(1);
    expect(container.textContent).toContain("[Manual](page:page-2)");
    await act(async () => links[0]?.click());
    expect(linking.openPage).toHaveBeenCalledWith("page-1");
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("collapses long historical bot messages and toggles expand/collapse", () => {
    const longText = "Long bot analysis paragraph. ".repeat(80);
    const message: MobileMessage = {
      id: "hist-bot",
      role: "bot",
      blocks: [{ kind: "text", text: longText }],
    };
    act(() => {
      root.render(
        <MessageTextCard message={message} actionProps={{}} isLatestBotMessage={false} />,
      );
    });
    const toggle = container.querySelector<HTMLElement>('[data-testid="toggle-long-bot-message"]');
    expect(toggle?.textContent).toBe("Show full message");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");

    act(() => toggle?.click());
    expect(toggle?.textContent).toBe("Show less");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      root.render(<MessageTextCard message={message} actionProps={{}} isLatestBotMessage={true} />);
    });
    expect(container.querySelector('[data-testid="toggle-long-bot-message"]')).toBeNull();

    const botRole = "bot" as const;
    act(() => {
      root.render(
        <CollapsibleBotCaption
          role={botRole}
          text={longText}
          isStreaming={false}
          isLatestBotMessage={false}
        />,
      );
    });
    expect(
      container.querySelector<HTMLElement>('[data-testid="toggle-long-bot-message"]')?.textContent,
    ).toBe("Show full message");
  });
});
