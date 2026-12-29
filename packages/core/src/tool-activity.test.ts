import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { isToolActivityBlock, toolStepStatus } from "./tool-activity.js";

describe("tool activity", () => {
  it.each<MessageBlock>([
    { kind: "steps", steps: [{ label: "Browser", count: 1 }] },
    { kind: "progress", text: "Using browser", activity: true },
    { kind: "progress", text: "Using brex: list_expenses", activity: true },
  ])("recognizes $kind activity", (block) => {
    expect(isToolActivityBlock(block)).toBe(true);
  });

  it("keeps assistant narration separate from tool activity", () => {
    expect(isToolActivityBlock({ kind: "progress", text: "I’m checking that now." })).toBe(false);
    expect(isToolActivityBlock({ kind: "progress", text: "Using browser" })).toBe(false);
    expect(
      isToolActivityBlock({
        kind: "progress",
        text: "Let me check",
        pendingToolNames: ["browser"],
      }),
    ).toBe(false);
    expect(
      isToolActivityBlock({ kind: "progress", text: "Using the search results, I found it." }),
    ).toBe(false);
    expect(
      isToolActivityBlock({
        kind: "progress",
        text: "Using the search results, I found…",
      }),
    ).toBe(false);
    expect(
      isToolActivityBlock({
        kind: "progress",
        text: "Using these notes, here is a summary.",
      }),
    ).toBe(false);
    expect(isToolActivityBlock({ kind: "text", text: "Done." })).toBe(false);
  });
});

describe("toolStepStatus", () => {
  const step = { label: "Read file", count: 2 };

  it("only marks the current unfinished step as working", () => {
    expect(toolStepStatus(step, true)).toBe("working");
    expect(toolStepStatus(step, false)).toBe("unknown");
    const partial = { ...step, outcomes: { failed: 1 } };
    expect(toolStepStatus(partial, true)).toBe("working");
    expect(toolStepStatus(partial, false)).toBe("failed");
    expect(toolStepStatus({ ...step, outcomes: { succeeded: 1 } }, false)).toBe("unknown");
  });

  it("keeps completed, failed and stopped outcomes on the current row", () => {
    expect(toolStepStatus({ ...step, outcomes: { succeeded: 2 } }, true)).toBe("succeeded");
    expect(toolStepStatus({ ...step, outcomes: { succeeded: 1, stopped: 1 } }, true)).toBe(
      "stopped",
    );
    expect(toolStepStatus({ ...step, outcomes: { failed: 1, stopped: 1 } }, true)).toBe("failed");
  });
});
