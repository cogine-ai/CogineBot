import { HOLDING_TRIGGER, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { partitionRuntimeTools } from "./pi-agent-tools.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

it("offers work pool tools to Bots in the configured Space across triggers", () => {
  const options = {
    graphicalToolsAllowed: false,
    groupId: null,
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };
  const names = (trigger: string, enabled: boolean) =>
    selectBuiltinToolsForRun({
      ...options,
      trigger,
      workPoolEnabled: enabled,
    })
      .map(({ name }) => name)
      .filter(isWorkPoolTool);
  const expectedTools = [
    "work_pool_list",
    "work_pool_read",
    "work_pool_comment",
    "work_pool_submit_verdict",
  ];
  expect(names("user", false)).toEqual([]);
  expect(names(WORK_POOL_TRIGGER, false)).toEqual([]);
  expect(names("user", true)).toEqual(expectedTools);
  expect(names("follow_up", true)).toEqual(expectedTools);
  expect(names(HOLDING_TRIGGER, true)).toEqual(expectedTools);
  expect(names("cloud_agent", true)).toEqual(expectedTools);
  expect(names("bot_message", true)).toEqual(expectedTools);
  expect(names(WORK_POOL_TRIGGER, true)).toEqual(expectedTools);
  expect(
    selectBuiltinToolsForRun({
      ...options,
      messagingChannelRun: true,
      trigger: "messaging",
      workPoolEnabled: true,
    })
      .map(({ name }) => name)
      .filter(isWorkPoolTool),
  ).toEqual([]);
  const { listed } = partitionRuntimeTools(
    selectBuiltinToolsForRun({
      ...options,
      trigger: HOLDING_TRIGGER,
      workPoolEnabled: true,
    }),
  );
  expect(listed.map(({ name }) => name)).toContain("work_pool_list");
  expect(listed.map(({ name }) => name)).toContain("work_pool_comment");
  expect(listed.map(({ name }) => name)).not.toContain("work_pool_move");
});
