// @vitest-environment jsdom
import type { ComputerUpdate } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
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

import { computerUpdates } from "../lib/computer-updates";
import { ComputerUpdateProgress } from "./ComputerUpdateProgress";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function makeUpdate(overrides: Partial<ComputerUpdate> = {}): ComputerUpdate {
  return {
    id: "upd-1",
    botId: "chief",
    name: "Chief",
    mode: "dedicated",
    action: "update",
    status: "running",
    stage: "saving",
    canReleaseReservation: false,
    ...overrides,
  };
}

describe("ComputerUpdateProgress (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    computerUpdates.open(null);
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("hides destructive Recover computer while status is interrupted and shows it only on failed status", async () => {
    let updates: ComputerUpdate[] = [
      makeUpdate({
        id: "upd-int",
        status: "interrupted",
        canReleaseReservation: true,
      }),
    ];
    let startedRecover = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/updates") return jsonResp(updates);
        if (path === "/rpc/computer/releaseInterrupted") {
          updates = [
            makeUpdate({
              id: "upd-int",
              status: "failed",
              canReleaseReservation: false,
            }),
          ];
          return jsonResp({ ok: true });
        }
        if (path === "/rpc/computer/recover") {
          startedRecover = true;
          return jsonResp(makeUpdate({ id: "upd-rec", action: "recover", status: "running" }));
        }
        return jsonResp({});
      }),
    );

    const onCompleted = vi.fn();
    act(() => {
      root.render(<ComputerUpdateProgress onCompleted={onCompleted} />);
    });
    await flush(10);

    // Open the interrupted update dialog from the banner.
    const bannerBtn = container.querySelector("button");
    expect(bannerBtn).not.toBeNull();
    await act(async () => bannerBtn!.click());
    await flush(6);

    const dialog = document.querySelector('[data-testid="computer-update-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(
      "Recovery is unavailable until the previous operation has stopped.",
    );
    expect(dialog!.textContent).toContain("Release computer");
    expect(dialog!.textContent).not.toContain("Recover computer");

    // Releasing the interrupted reservation transitions the update to failed,
    // which must now expose Recover computer and Dismiss.
    await act(async () => {
      await computerUpdates.releaseInterrupted("upd-int");
    });
    await flush(8);

    const updatedDialog = document.querySelector('[data-testid="computer-update-dialog"]');
    expect(updatedDialog!.textContent).toContain("Recover computer");
    expect(updatedDialog!.textContent).toContain("Dismiss");
    const recoverBtn = [...updatedDialog!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Recover computer",
    );
    expect(recoverBtn).toBeDefined();
    await act(async () => recoverBtn!.click());
    await flush(6);
    expect(startedRecover).toBe(true);
  });
});
