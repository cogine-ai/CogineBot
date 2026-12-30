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

import { FilesApp } from "./FilesApp";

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

describe("FilesApp upload & storage recovery contracts (real fetch boundary, zero internal vi.mock)", () => {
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

  it("finishes uploading remaining queued files in the same scope even if the Files window unmounts mid-upload", async () => {
    const uploadedPaths: string[] = [];
    let releaseFirstUpload!: () => void;
    const firstUploadGate = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });
    let firstStarted!: () => void;
    const startedFirst = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/files") return jsonResp({ entries: [] });
        if (path === "/rpc/computer/uploadFile") {
          const body = await readBodyJson(input, init);
          const filePath = String(body.path ?? "");
          uploadedPaths.push(filePath);
          if (uploadedPaths.length === 1) {
            firstStarted();
            await firstUploadGate;
          }
          return jsonResp({ ok: true });
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<FilesApp botId="chief" canUpload visible />);
    });
    await flush(8);

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const files = [
      new File(["alpha"], "first.txt", { type: "text/plain" }),
      new File(["beta"], "second.txt", { type: "text/plain" }),
    ];
    Object.defineProperty(fileInput!, "files", {
      configurable: true,
      value: files,
    });
    act(() => {
      fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await startedFirst;
    expect(uploadedPaths).toEqual(["first.txt"]);

    // Close / unmount the Files window while the first file is still uploading.
    act(() => root.unmount());
    releaseFirstUpload();
    await flush(12);

    // Remaining queued file in the same scope must still complete uploading.
    expect(uploadedPaths).toEqual(["first.txt", "second.txt"]);
  });

  it("offers target-bound Storage recovery when uploadFile rejects with COMPUTER_STORAGE_FULL", async () => {
    const expectedTarget = "f".repeat(64);
    const diskUsageBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/computer/files") return jsonResp({ entries: [] });
        if (path === "/rpc/computer/uploadFile") {
          return new Response(
            JSON.stringify({
              json: {
                defined: true,
                code: "COMPUTER_STORAGE_FULL",
                status: 507,
                message: "Not enough storage",
                data: {
                  kind: "computer_storage",
                  code: "ENOSPC",
                  botId: "chief",
                  expectedTarget,
                },
              },
            }),
            { status: 507, headers: { "content-type": "application/json" } },
          );
        }
        if (path === "/rpc/computer/diskUsage") {
          const body = await readBodyJson(input, init);
          diskUsageBodies.push(body);
          return jsonResp({
            botId: "chief",
            target: expectedTarget,
            outcome: { status: "not_running" },
          });
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<FilesApp botId="chief" canUpload visible />);
    });
    await flush(8);

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(fileInput, "files", {
      configurable: true,
      value: [new File(["big"], "huge.bin", { type: "application/octet-stream" })],
    });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush(12);

    expect(container.textContent).toContain("Not enough storage to upload this file.");
    const storageBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Storage",
    );
    expect(storageBtn).toBeDefined();
    await act(async () => storageBtn!.click());
    await flush(6);
    const diagnoseBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Diagnose storage",
    )!;
    await act(async () => diagnoseBtn.click());
    await flush(8);
    expect(diskUsageBodies).toHaveLength(1);
    expect(diskUsageBodies[0]).toMatchObject({ botId: "chief", expectedTarget });
  });
});
