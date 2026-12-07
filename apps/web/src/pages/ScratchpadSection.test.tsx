// @vitest-environment jsdom

import type { ScratchpadItem } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.fn<() => Promise<ScratchpadItem[]>>();
const createMock = vi.fn();
const updateMock = vi.fn();
const removeMock = vi.fn();

vi.mock("../lib/rpc", () => ({
  rpc: {
    scratchpad: {
      list: (...args: unknown[]) => listMock(...(args as [])),
      create: (...args: unknown[]) => createMock(...args),
      update: (...args: unknown[]) => updateMock(...args),
      remove: (...args: unknown[]) => removeMock(...args),
    },
  },
}));

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`,
          "",
        );
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"input"> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      {...props}
    />
  ),
}));

import { ScratchpadSection } from "./ScratchpadSection";

describe("ScratchpadSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    listMock.mockReset();
    createMock.mockReset();
    updateMock.mockReset();
    removeMock.mockReset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders active holdings with stuck/next/wakeNote, standing row, and collapsed closed items", async () => {
    const now = new Date();
    const nextWake = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 15, 30);
    const standingWake = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0);
    const items: ScratchpadItem[] = [
      {
        id: "h-open",
        botId: "bot-1",
        title: "Verify deploy",
        status: "open",
        notes: "",
        kind: "held",
        attentionAt: now.toISOString(),
        nextWakeAt: nextWake.toISOString(),
        wakeNote: "Check staging health endpoint",
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
      {
        id: "h-standing",
        botId: "bot-1",
        title: "Standing",
        status: "open",
        notes: "",
        kind: "standing",
        nextWakeAt: standingWake.toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
      {
        id: "h-done",
        botId: "bot-1",
        title: "Handed off billing fix",
        status: "done",
        notes: "",
        kind: "held",
        closedOutcome: "handed_off",
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    ];
    listMock.mockResolvedValue(items);
    const counts: number[] = [];

    await act(async () => {
      root.render(
        <ScratchpadSection botId="bot-1" onCountChange={(count) => counts.push(count)} />,
      );
      await Promise.resolve();
    });

    // Count excludes standing and done items.
    expect(counts.at(-1)).toBe(1);
    expect(container.textContent).toContain("Verify deploy");
    expect(container.textContent).toContain("Stuck");
    expect(container.textContent).toContain("Next 15:30");
    expect(container.textContent).toContain("Check staging health endpoint");

    // Standing row is visible without delete/complete controls.
    const standingRow = container.querySelector('[data-testid="bot-holding-standing"]');
    expect(standingRow).not.toBeNull();
    expect(standingRow?.textContent).toContain("Standing");
    expect(standingRow?.textContent).toContain("Next look 18:00");
    expect(standingRow?.querySelector("button")).toBeNull();
    expect(standingRow?.querySelector('input[type="checkbox"]')).toBeNull();

    // Closed items are collapsed by default and reveal closedOutcome when expanded.
    expect(container.textContent).not.toContain("Handed off billing fix");
    const toggle = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Closed (1)"),
    );
    expect(toggle).toBeDefined();

    await act(async () => {
      toggle?.click();
    });

    expect(container.textContent).toContain("Handed off billing fix");
    expect(container.textContent).toContain("handed_off");
  });
});
