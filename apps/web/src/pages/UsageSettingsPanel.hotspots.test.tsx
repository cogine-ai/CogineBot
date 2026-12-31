// @vitest-environment jsdom
import type { UsageRecordsPage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? String(values[index - 1]) : ""}${part}`,
          "",
        );
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
  };
});

import { UsageSettingsPanel } from "./UsageSettingsPanel";

function rpcJson(data: unknown): Response {
  return new Response(JSON.stringify({ json: data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("UsageSettingsPanel bot hotspots", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the 7-day bot hotspot breakdown, warns on concentrated usage, and keeps hotspots across pagination", async () => {
    let call = 0;
    const firstPage: UsageRecordsPage = {
      records: [
        {
          id: "u1",
          provider: "opencode-go",
          model: "gpt-6-luna",
          createdAt: "2026-12-31T01:00:00.000Z",
          totalTokens: 120_000,
        },
      ],
      nextCursor: { createdAt: "2026-12-31T01:00:00.000Z", id: "u1" },
      hotspots: {
        windowDays: 7,
        totalTokens: 500_000,
        bots: [
          {
            botId: "b1",
            botName: "Market Sentinel",
            totalTokens: 350_000,
            modelCalls: 30,
            share: 0.7,
          },
          {
            botId: "b2",
            botName: "Chief",
            totalTokens: 150_000,
            modelCalls: 20,
            share: 0.3,
          },
        ],
      },
    };
    const secondPage: UsageRecordsPage = {
      records: [
        {
          id: "u2",
          provider: "deepseek",
          model: "deepseek-chat",
          createdAt: "2026-12-30T23:00:00.000Z",
          totalTokens: 40_000,
        },
      ],
      nextCursor: null,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/usage/records")) {
        call += 1;
        return rpcJson(call === 1 ? firstPage : secondPage);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const panelRef = createRef<HTMLDivElement>();
    await act(async () => {
      root.render(<UsageSettingsPanel timezone="UTC" panelRef={panelRef} />);
    });
    await act(async () => {});

    const card = container.querySelector('[data-testid="usage-hotspots"]');
    expect(card).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="usage-hotspot-row"]')).toHaveLength(2);
    expect(card?.textContent).toContain("Market Sentinel");
    expect(card?.textContent).toContain("70%");

    const warning = container.querySelector('[data-testid="usage-hotspot-warning"]');
    expect(warning?.textContent).toContain("Market Sentinel");
    expect(warning?.textContent).toContain("70%");

    // Loading earlier records must preserve the initial 7-day hotspots card.
    const loadEarlier = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load earlier"),
    );
    expect(loadEarlier).toBeDefined();
    await act(async () => {
      loadEarlier?.click();
    });
    await act(async () => {});

    expect(container.querySelector('[data-testid="usage-hotspots"]')).not.toBeNull();
    expect(container.textContent).toContain("deepseek-chat");
  });
});
