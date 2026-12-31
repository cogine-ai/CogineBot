// @vitest-environment jsdom
import type { ComputerStatus } from "@rakazo/contracts";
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

import { ComputerWorkspace } from "./ComputerWorkspace";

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

describe("ComputerWorkspace dock & save-failure recovery (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/files") return jsonResp({ entries: [] });
        return jsonResp({});
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("resets read-only Files state when reopening Files from the dock after viewing save-failure files", async () => {
    const computer: ComputerStatus = {
      botId: "chief",
      mode: "dedicated",
      kind: "docker",
      state: "running",
      workspaceSaveFailure: "disk_space",
      controlHolder: "user",
      controlBotId: "chief",
      takeoverRequested: false,
      screenAvailable: true,
      screenWidth: 1280,
      screenHeight: 720,
      homeRevision: "rev-1",
      busyBotName: null,
      canUpdate: false,
      terminalAvailable: true,
    };

    act(() => {
      root.render(
        <ComputerWorkspace botId="chief" computer={computer} hasControl controlReady={false} dock>
          <div>screen</div>
        </ComputerWorkspace>,
      );
    });
    await flush(6);

    // Open Files via the save-failure warning: it opens read-only (no upload input).
    const viewFilesBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "View files",
    );
    expect(viewFilesBtn).toBeDefined();
    await act(async () => viewFilesBtn!.click());
    await flush(8);
    expect(container.querySelector('input[type="file"]')).toBeNull();

    // Toggle Files off and back on from the dock: upload capability must be restored.
    const filesDockBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Files"]')!;
    await act(async () => filesDockBtn().click());
    await flush(4);
    await act(async () => filesDockBtn().click());
    await flush(8);
    expect(container.querySelector('input[type="file"]')).not.toBeNull();
  });
});
