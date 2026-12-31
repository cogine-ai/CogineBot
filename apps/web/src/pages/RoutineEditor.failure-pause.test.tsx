// @vitest-environment jsdom

import type { Routine } from "@rakazo/contracts";
import { isRoutineFailurePaused } from "@rakazo/core";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
  }),
}));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index ? values[index - 1] : ""}${part}`, ""),
}));

import { RoutineListRow, routineTriggerSummary } from "./RoutineEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function baseRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "rtn-1",
    botId: "bot-1",
    name: "Morning check",
    prompt: "Check status",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    active: false,
    notify: true,
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    lastRunAt: "2026-12-31T00:44:00.000Z",
    nextRunAt: null,
    failurePausedAt: null,
    createdAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
});

function mount(node: ReactNode): HTMLDivElement {
  const div = document.createElement("div");
  document.body.appendChild(div);
  const root = createRoot(div);
  act(() => {
    root.render(node);
  });
  mountedRoot = root;
  mountedContainer = div;
  return div;
}

describe("failure-paused routine visibility", () => {
  it("distinguishes failure-paused routines from active or manually paused routines across transitions", () => {
    expect(
      isRoutineFailurePaused(
        baseRoutine({
          active: false,
          lastRunAt: "2026-12-31T00:44:00.000Z",
          failurePausedAt: "2026-12-31T00:44:10.000Z",
        }),
      ),
    ).toBe(true);

    // Resumed routine keeps failurePausedAt as streak boundary but is active.
    expect(
      isRoutineFailurePaused(
        baseRoutine({
          active: true,
          lastRunAt: "2026-12-31T00:44:00.000Z",
          failurePausedAt: "2026-12-31T00:44:10.000Z",
        }),
      ),
    ).toBe(false);

    // Resumed, ran later successfully, then manually paused -> normal Paused.
    expect(
      isRoutineFailurePaused(
        baseRoutine({
          active: false,
          lastRunAt: "2026-12-31T02:00:00.000Z",
          failurePausedAt: "2026-12-31T00:44:10.000Z",
        }),
      ),
    ).toBe(false);

    // Resumed, then manually paused again BEFORE the next scheduled run -> normal Paused
    // because failurePaused tracks the current pause reason independently from failurePausedAt.
    expect(
      isRoutineFailurePaused(
        baseRoutine({
          active: false,
          failurePaused: false,
          lastRunAt: "2026-12-31T00:44:00.000Z",
          failurePausedAt: "2026-12-31T00:44:10.000Z",
        }),
      ),
    ).toBe(false);

    // Manually paused routine with no failurePausedAt -> normal Paused.
    expect(isRoutineFailurePaused(baseRoutine({ active: false, failurePausedAt: null }))).toBe(
      false,
    );
  });

  it("renders a warning summary for failure-paused routines and muted Paused for manual pauses", () => {
    const failed = baseRoutine({
      active: false,
      failurePausedAt: "2026-12-31T00:44:10.000Z",
    });
    const manual = baseRoutine({
      id: "rtn-2",
      name: "Manual pause",
      active: false,
      failurePausedAt: null,
    });

    expect(routineTriggerSummary(failed)).toBe("Paused after failures");
    expect(routineTriggerSummary(manual)).toBe("Paused");

    const host = mount(
      <div>
        <RoutineListRow routine={failed} running={false} onOpen={vi.fn()} onStop={vi.fn()} />
        <RoutineListRow routine={manual} running={false} onOpen={vi.fn()} onStop={vi.fn()} />
      </div>,
    );

    const spans = Array.from(host.querySelectorAll("span"));
    const failureSpan = spans.find((el) => el.textContent === "Paused after failures");
    const manualSpan = spans.find((el) => el.textContent === "Paused");
    expect(failureSpan?.className).toContain("text-warning");
    expect(manualSpan?.className).not.toContain("text-warning");
  });
});
