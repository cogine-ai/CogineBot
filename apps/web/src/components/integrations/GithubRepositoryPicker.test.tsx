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

import { GithubRepositoryPicker } from "./GithubRepositoryPicker";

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

describe("GithubRepositoryPicker (real fetch boundary, zero internal vi.mock)", () => {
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

  it("preserves a revoked working repository selection as Unavailable instead of silently falling back to All authorized repositories", async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/nativeConnectors/githubRepositories") {
          return jsonResp({
            selectedId: 999,
            contentsReadable: true,
            manageUrl: "https://github.com/settings/installations/1",
            repositories: [
              { id: 101, fullName: "acme/web", defaultBranch: "main" },
              { id: 202, fullName: "acme/api", defaultBranch: "main" },
            ],
          });
        }
        if (path === "/rpc/nativeConnectors/selectGithubRepository") {
          const body = await readBodyJson(input, init);
          savedBodies.push(body);
          return jsonResp({
            selectedId: body.repositoryId,
            contentsReadable: true,
            manageUrl: "https://github.com/settings/installations/1",
            repositories: [
              { id: 101, fullName: "acme/web", defaultBranch: "main" },
              { id: 202, fullName: "acme/api", defaultBranch: "main" },
            ],
          });
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<GithubRepositoryPicker connectionId="conn-gh-1" />);
    });
    await flush(10);

    expect(container.textContent).toContain("The selected repository is no longer accessible.");
    const select = container.querySelector<HTMLSelectElement>("select");
    expect(select).not.toBeNull();
    // Must stay bound to the unavailable repository id "999", NOT silently fall back to "" (All).
    expect(select!.value).toBe("999");
    expect(
      [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save"),
    ).toBeUndefined();

    // Explicitly selecting a valid repository exposes Save and persists the explicit choice.
    act(() => {
      select!.value = "202";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush(4);
    const saveBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Save",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => saveBtn!.click());
    await flush(8);
    expect(savedBodies).toEqual([{ connectionId: "conn-gh-1", repositoryId: 202 }]);
  });
});
