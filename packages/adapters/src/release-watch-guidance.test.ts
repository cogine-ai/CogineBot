import { describe, expect, it } from "vitest";
import { compactBuiltinModelInput } from "./builtin-tool-inputs.js";
import { builtinAgentTools } from "./builtin-tools.js";
import { parseConnectorToolArgs } from "./lazy-tool-catalog.js";
import { normalizeOpenAiToolParameters } from "./openai-tool-parameters.js";

describe("release-watch guidance", () => {
  it("tells schedule_create prompts to name plugin tools instead of browsing", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "schedule_create");
    expect(tool).toBeTruthy();
    const properties = tool?.inputSchema.properties as { prompt?: { description?: string } };
    expect(properties.prompt?.description).toContain("GITHUB_LIST_RELEASES");
    expect(properties.prompt?.description).toMatch(/Prefer plugin tools over computer browser/i);
  });

  it("exposes an exclusive timing schema for schedule_create", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "schedule_create")!;
    const schema = normalizeOpenAiToolParameters(tool.inputSchema);
    const { timing } = schema.properties as {
      timing: { anyOf: Array<{ required: string[]; additionalProperties: boolean }> };
    };
    expect(timing.anyOf.map((branch) => branch.required)).toEqual([
      ["cron"],
      ["every", "unit"],
      ["runAt"],
      ["delayMinutes"],
      ["delaySeconds"],
    ]);
    expect(timing.anyOf.every((branch) => branch.additionalProperties === false)).toBe(true);
  });

  it("accepts null or blank timing placeholders and rejects a second real method", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "schedule_create")!;
    const schema = normalizeOpenAiToolParameters(tool.inputSchema);
    const base = { name: "Morning", prompt: "Send the report" };
    const input = compactBuiltinModelInput(tool.name, {
      ...base,
      timing: {
        cron: "0 9 * * *",
        every: null,
        unit: "",
        runAt: "  ",
        delayMinutes: null,
        delaySeconds: "",
      },
    });
    expect(parseConnectorToolArgs(schema, input)).toEqual({
      ...base,
      timing: { cron: "0 9 * * *" },
    });
    expect(() =>
      parseConnectorToolArgs(schema, {
        ...base,
        timing: { cron: "0 9 * * *", delayMinutes: 5 },
      }),
    ).toThrow(/invalid/i);
  });

  it("exposes a read-only task catalog", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "task_catalog");
    expect(tool?.readOnly).toBe(true);
    expect(tool?.description).toMatch(/open work.*delegations/i);
  });
});
