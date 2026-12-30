// @vitest-environment jsdom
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

import { ComputerStorageButton } from "./ComputerStorage";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readBodyJson(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const raw =
    input instanceof Request ? await input.clone().text() : init?.body ? String(init.body) : "{}";
  const parsed = JSON.parse(raw || "{}") as { json?: Record<string, unknown> };
  return parsed.json ?? (parsed as Record<string, unknown>);
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("ComputerStorageButton (real fetch boundary, zero internal vi.mock)", () => {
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
    vi.unstubAllGlobals();
  });

  it("passes expectedTarget on diskUsage diagnostics and surfaces computer-changed notice without diagnosing before click", async () => {
    const oldTarget = "a".repeat(64);
    const newTarget = "b".repeat(64);
    const diskUsageBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/diskUsage") {
          const body = await readBodyJson(input, init);
          diskUsageBodies.push(body);
          return jsonResp({
            botId: "chief",
            target: newTarget,
            outcome: { status: "changed" },
          });
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<ComputerStorageButton botId="chief" expectedTarget={oldTarget} />);
    });
    await flush(6);
    expect(diskUsageBodies).toHaveLength(0);

    // Open the Storage dialog; diagnostics must still wait for explicit click.
    const trigger = container.querySelector("button");
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    await flush(6);
    expect(diskUsageBodies).toHaveLength(0);

    const diagnoseBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Diagnose storage",
    );
    expect(diagnoseBtn).toBeDefined();
    await act(async () => diagnoseBtn!.click());
    await flush(8);

    expect(diskUsageBodies).toHaveLength(1);
    expect(diskUsageBodies[0]).toMatchObject({
      botId: "chief",
      expectedTarget: oldTarget,
    });
    expect(document.body.textContent).toContain(
      "Computer changed. Open Storage from the Files toolbar.",
    );
  });

  it("submits only selected file versions and retries manual confirmation after a transient failure", async () => {
    const target = "c".repeat(64);
    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const planId = "11111111-1111-4111-8111-111111111111";
    const planBodies: Array<Record<string, unknown>> = [];
    let confirmCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/diskUsage") {
          return jsonResp({
            botId: "chief",
            target,
            outcome: {
              status: "available",
              data: {
                volume: { totalBytes: 10_000_000, availableBytes: 500_000, availableInodes: 100 },
                partial: false,
                candidates: [
                  {
                    path: "big-dump.bin",
                    logicalBytes: 4_000_000,
                    cleanup: { version: revA, modifiedAtMs: 1_700_000_000_000 },
                  },
                  {
                    path: "keep-me.bin",
                    logicalBytes: 2_000_000,
                    cleanup: { version: revB, modifiedAtMs: 1_700_000_000_000 },
                  },
                ],
              },
            },
          });
        }
        if (path === "/rpc/computer/planCleanup") {
          const body = await readBodyJson(input, init);
          planBodies.push(body);
          return jsonResp({
            id: planId,
            botId: "chief",
            revision: 1,
            expiresAt: "2026-10-18T00:00:00.000Z",
            status: "awaiting_confirmation",
            selected: [
              {
                path: "big-dump.bin",
                logicalBytes: 4_000_000,
                version: revA,
                modifiedAtMs: 1_700_000_000_000,
              },
            ],
          });
        }
        if (path === "/rpc/computer/confirmCleanup") {
          confirmCalls += 1;
          if (confirmCalls === 1) {
            return new Response(
              JSON.stringify({
                json: {
                  defined: false,
                  code: "INTERNAL_SERVER_ERROR",
                  status: 500,
                  message: "retry",
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return jsonResp({
            id: planId,
            botId: "chief",
            revision: 2,
            expiresAt: "2026-10-18T00:00:00.000Z",
            status: "reviewed",
            selected: [
              {
                path: "big-dump.bin",
                logicalBytes: 4_000_000,
                version: revA,
                modifiedAtMs: 1_700_000_000_000,
              },
            ],
          });
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<ComputerStorageButton botId="chief" expectedTarget={target} />);
    });
    await flush(6);

    await act(async () => container.querySelector("button")!.click());
    await flush(6);
    const diagnoseBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Diagnose storage",
    )!;
    await act(async () => diagnoseBtn.click());
    await flush(8);

    const checkbox = document.querySelector<HTMLElement>('[aria-label="big-dump.bin"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox!.click());
    await flush(4);

    const reviewBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Review selection",
    )!;
    await act(async () => reviewBtn.click());
    await flush(8);
    expect(planBodies).toHaveLength(1);
    expect(JSON.stringify(planBodies[0])).toContain("big-dump.bin");
    expect(JSON.stringify(planBodies[0])).not.toContain("keep-me.bin");

    // First confirm fails transiently; retrying confirms cleanly.
    const confirmBtn = () =>
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Confirm selection",
      )!;
    await act(async () => confirmBtn().click());
    await flush(8);
    expect(document.body.textContent).toContain("Could not update the selection.");

    await act(async () => confirmBtn().click());
    await flush(8);
    expect(confirmCalls).toBe(2);
    expect(document.body.textContent).toContain("Selection saved.");
  });
});
