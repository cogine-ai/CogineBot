import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { findSubagent, selectSubagent, subagentPreview } from "./subagent-details.js";

const block = {
  kind: "subagent",
  agentId: "east",
  name: "East",
  task: "Check orders",
  status: "running",
  progress: "Looking",
} as const;
const live: ThreadMessage = {
  id: "subagent:east",
  threadId: "sales",
  seq: 3,
  role: "bot",
  runId: "report",
  blocks: [block],
  createdAt: "2026-01-01T00:00:00Z",
};
const final = { ...block, status: "completed", result: "Checked" } as const;
const saved = { ...live, id: "message", blocks: [final] };

it("follows only this live helper through progress and its persisted result", () => {
  const target = selectSubagent(live, block);
  expect(findSubagent([live], target)).toBe(block);
  const update = { ...block, progress: "Still working" };
  expect(findSubagent([{ ...live, blocks: [update] }], target)).toBe(update);
  expect(findSubagent([live, saved], target)).toBe(final);
  expect(findSubagent([saved], target)).toBe(final);
  expect(findSubagent([{ ...saved, runId: "different" }], target)).toBeUndefined();
  expect(findSubagent([{ ...saved, threadId: "different" }], target)).toBeUndefined();
  expect(
    findSubagent([{ ...saved, blocks: [{ ...final, agentId: "west" }] }], target),
  ).toBeUndefined();
  expect(findSubagent([], target)).toBeUndefined();
});

it("keeps an old card pinned to its exact message even if the same agent id is reused", () => {
  const legacy = { ...saved, runId: undefined };
  const target = selectSubagent(legacy, final);
  expect(findSubagent([legacy], target)).toBe(final);
  expect(findSubagent([{ ...legacy, id: "another" }], target)).toBeUndefined();
  expect(findSubagent([live], selectSubagent(saved, final))).toBeUndefined();
  expect(
    findSubagent([legacy], selectSubagent({ ...live, runId: undefined }, block)),
  ).toBeUndefined();
});

it("shows one paragraph of the latest subtask update without the table that follows", () => {
  const block = {
    kind: "subagent",
    agentId: "east",
    name: "East",
    task: "**Count** orders",
    status: "running",
  } as const;
  expect(subagentPreview(block)).toBe("Count orders");
  const live = { ...block, progress: "Checking *refunds*" };
  expect(subagentPreview(live)).toBe("Checking refunds");
  expect(
    subagentPreview({
      ...live,
      status: "completed",
      result: "\n**142 orders**\r\n\r\n|City|Orders|\n|---|---|\n|West|90|",
    }),
  ).toBe("142 orders");
});
