// @vitest-environment jsdom
import { validateUpdateRequest } from "@rakazo/core";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SoftwareUpdateSection } from "./SoftwareUpdateSection";

const updater = vi.hoisted(() => ({ status: vi.fn(), check: vi.fn(), apply: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { updater } }));
vi.mock("./ai/primitives", () => ({
  SuccessPop: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", () => ({
  Button: ({ children, onClick, disabled }: ComponentProps<"button">) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
const source = { repoUrl: "https://example.test/team/fork", branch: "release/mobile" };
const installed = {
  supported: true,
  installKind: "sidecar",
  running: false,
  dirty: false,
  source: { ...source, official: false },
  imageTag: "old",
  commit: "before",
  lastRun: null,
};
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  updater.status.mockResolvedValue(installed);
  updater.check.mockImplementation(async (input) => {
    if ("error" in validateUpdateRequest(input)) throw new Error("Missing source");
    return { status: "available" };
  });
  updater.apply.mockResolvedValue({ ok: true });
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(<SoftwareUpdateSection isDeploymentOwner />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
async function press(label: string) {
  const item = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item?.click());
}
it("sends the deployment source to both updater operations", async () => {
  await press("Check for updates");
  expect(updater.check).toHaveBeenCalledWith(source);
  await press("Update");
  expect(updater.apply).toHaveBeenCalledWith(source);
  expect(container.textContent).toContain("Updated");
});
it("discards the check when the deployment changes before apply", async () => {
  await press("Check for updates");
  updater.status.mockResolvedValue({ ...installed, source: { ...source, branch: "other" } });
  await press("Update");
  expect(updater.apply).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Update available");
});
