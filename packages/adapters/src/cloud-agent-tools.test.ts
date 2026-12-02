import { toolRequiresApproval } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";
import { validCloudAgentArgs } from "./cloud-agent-tools.js";
import {
  allowsCodingDispatch,
  CLOUD_AGENT_TOOL_NAMES,
  CODING_EXECUTION_TOOL_NAMES,
  selectCloudAgentTools,
} from "./cloud-agent-tools-select.js";

describe("cloud agent tool boundary", () => {
  it("keeps ordinary peer requests on their existing reply path", () => {
    expect(allowsCodingDispatch("bot_message", false)).toBe(false);
    expect(allowsCodingDispatch("bot_message", true)).toBe(true);
    expect(allowsCodingDispatch("user", false)).toBe(true);
  });
  it("hides every cloud tool when no provider is authorized", () => {
    expect(
      selectCloudAgentTools(builtinAgentTools, false).some((tool) =>
        CLOUD_AGENT_TOOL_NAMES.has(tool.name),
      ),
    ).toBe(false);
    expect(selectCloudAgentTools(builtinAgentTools, true)).toEqual(
      builtinAgentTools.filter((tool) => !CODING_EXECUTION_TOOL_NAMES.has(tool.name)),
    );
  });
  it("offers only the bounded execution tools when the coding connection is selected", () => {
    const coding = selectCloudAgentTools(builtinAgentTools, false, true);
    expect(
      coding.filter((tool) => CODING_EXECUTION_TOOL_NAMES.has(tool.name)).map(({ name }) => name),
    ).toEqual(["execution_targets", "execution_launch", "execution_result"]);
    expect(coding.some((tool) => CLOUD_AGENT_TOOL_NAMES.has(tool.name))).toBe(false);
  });
  it("classifies every mutation as consequential", () => {
    for (const name of ["cloud_agent_launch", "cloud_agent_reply", "cloud_agent_cancel"])
      expect(toolRequiresApproval(name, false)).toBe(true);
    expect(toolRequiresApproval("cloud_agent_status", false)).toBe(false);
  });
  it("rejects raw environment variables and malformed arguments before effect persistence", () => {
    for (const args of [
      { prompt: "Task", environment: { TOKEN: "fake-secret" } },
      { prompt: "" },
      { prompt: "Task", openPr: "false" },
      { prompt: "Task", images: [{ url: "http://example.test/image.png" }] },
      { prompt: "Task", images: [{ url: "https://user:password@example.test/image.png" }] },
    ]) {
      expect(validCloudAgentArgs("cloud_agent_launch", args)).toBe(false);
    }
    expect(validCloudAgentArgs("cloud_agent_launch", { prompt: "Task", openPr: false })).toBe(true);
    expect(validCloudAgentArgs("cloud_agent_reply", { id: "agent", prompt: "Tests" })).toBe(true);
    expect(validCloudAgentArgs("cloud_agent_cancel", { id: "" })).toBe(false);
  });
});
