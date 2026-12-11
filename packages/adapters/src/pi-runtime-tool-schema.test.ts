import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";
import { selectBuiltinToolsForRun } from "./executor.js";
import { parseConnectorToolArgs } from "./lazy-tool-catalog.js";
import { jsonSchemaParameters, parametersFor } from "./pi-runtime.js";

describe("connector-only history parameters", () => {
  const options = {
    historyRetrievalEnabled: false,
    toolResultHistoryEnabled: true,
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };

  it("requires a stored result reference on the actual Pi parameter wire", () => {
    const tool = selectBuiltinToolsForRun(options).find((entry) => entry.name === "read_history")!;
    const wire = JSON.parse(JSON.stringify(parametersFor(tool)));
    expect(Object.keys(wire.properties).sort()).toEqual(["textOffset", "toolResultId", "viewHash"]);
    expect(wire.required).toEqual(["toolResultId"]);
    expect(wire.additionalProperties).toBe(false);
    expect(parseConnectorToolArgs(wire, { toolResultId: "stored" })).toEqual({
      toolResultId: "stored",
    });
    const continuation = { toolResultId: "stored", textOffset: 200, viewHash: "a".repeat(64) };
    expect(parseConnectorToolArgs(wire, continuation)).toEqual(continuation);
    for (const args of [
      {},
      { messageId: "earlier" },
      { toolResultId: "stored", messageId: "earlier" },
      { toolResultId: "stored", linkedRunId: "linked" },
      { toolResultId: "stored", direction: "older" },
    ]) {
      expect(() => parseConnectorToolArgs(wire, args)).toThrow();
    }
  });

  it("preserves full history parameters when message retrieval is enabled", () => {
    const original = builtinAgentTools.find((entry) => entry.name === "read_history")!;
    const tool = selectBuiltinToolsForRun({ ...options, historyRetrievalEnabled: true }).find(
      (entry) => entry.name === "read_history",
    )!;
    expect(tool).toBe(original);
    const wire = JSON.parse(JSON.stringify(parametersFor(tool)));
    expect(wire.required).toEqual(["source"]);
    expect(
      parseConnectorToolArgs(wire, { source: { messageId: "earlier", direction: "older" } }),
    ).toEqual({ source: { messageId: "earlier", direction: "older" } });
    expect(() =>
      parseConnectorToolArgs(wire, {
        source: { messageId: "earlier", toolResultId: "stored" },
      }),
    ).toThrow();
  });
});

describe("jsonSchemaParameters", () => {
  it("exposes fields from a locally referenced allOf branch", () => {
    const tool = {
      name: "catalog_search",
      description: "Search a named catalog",
      inputSchema: {
        $defs: {
          "Base/filter": {
            type: "object",
            properties: { catalog: { type: "string", minLength: 1 } },
            required: ["catalog"],
          },
        },
        allOf: [
          { $ref: "#/$defs/Base~1filter" },
          { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        ],
      },
    };
    const original = JSON.stringify(tool.inputSchema);
    const wire = JSON.parse(JSON.stringify(parametersFor(tool)));
    expect(wire.properties).toEqual({
      catalog: { type: "string", minLength: 1 },
      query: { type: "string" },
    });
    expect(wire.required).toEqual(["catalog", "query"]);
    expect(wire).not.toHaveProperty("allOf");
    for (const schema of [tool.inputSchema, wire]) {
      expect(parseConnectorToolArgs(schema, { catalog: "books", query: "typescript" })).toEqual({
        catalog: "books",
        query: "typescript",
      });
      expect(() => parseConnectorToolArgs(schema, { query: "typescript" })).toThrow();
    }
    expect(JSON.stringify(tool.inputSchema)).toBe(original);
  });

  it("keeps root allOf fields and intersecting constraints through the Pi wire path", () => {
    const tool = {
      name: "catalog_page",
      description: "Read a bounded catalog page",
      inputSchema: {
        allOf: [
          {
            type: "object",
            properties: { limit: { type: "integer", minimum: 1 } },
            required: ["limit"],
          },
          {
            type: "object",
            properties: { limit: { type: "integer", maximum: 10 } },
          },
        ],
      },
    };
    const original = JSON.stringify(tool.inputSchema);
    const wire = JSON.parse(JSON.stringify(parametersFor(tool)));
    expect(wire).toEqual({
      type: "object",
      properties: {
        limit: {
          allOf: [
            { type: "integer", minimum: 1 },
            { type: "integer", maximum: 10 },
          ],
        },
      },
      required: ["limit"],
    });
    expect(parseConnectorToolArgs(wire, { limit: 5 })).toEqual(
      parseConnectorToolArgs(tool.inputSchema, { limit: 5 }),
    );
    for (const args of [{}, { limit: 0 }, { limit: 11 }, { limit: 1.5 }]) {
      expect(() => parseConnectorToolArgs(tool.inputSchema, args)).toThrow();
      expect(() => parseConnectorToolArgs(wire, args)).toThrow();
    }
    expect(JSON.stringify(tool.inputSchema)).toBe(original);
  });

  it("keeps allOf branch fields alongside root properties and required fields", () => {
    const wire = JSON.parse(
      JSON.stringify(
        parametersFor({
          name: "catalog_search",
          description: "Search a named catalog",
          inputSchema: {
            type: "object",
            properties: { catalog: { type: "string" } },
            required: ["catalog"],
            allOf: [
              {
                type: "object",
                properties: { query: { type: "string", minLength: 1 } },
                required: ["query"],
              },
            ],
          },
        }),
      ),
    );
    expect(wire).toEqual({
      type: "object",
      properties: { catalog: { type: "string" }, query: { type: "string", minLength: 1 } },
      required: ["catalog", "query"],
    });
  });

  it("preserves an allOf alternative before flattening an enclosing root union", () => {
    const wire = JSON.parse(
      JSON.stringify(
        parametersFor({
          name: "catalog_lookup",
          description: "Look up a catalog entry",
          inputSchema: {
            anyOf: [
              {
                allOf: [
                  { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
                  {
                    type: "object",
                    properties: { region: { type: "string" } },
                    required: ["region"],
                  },
                ],
              },
              { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
            ],
          },
        }),
      ),
    );
    expect(wire).toEqual({
      type: "object",
      properties: { id: { type: "string" }, region: { type: "string" }, query: { type: "string" } },
    });
  });

  it("keeps model-facing nullable parameters compatible with connector validation", () => {
    const tool = {
      name: "catalog_lookup",
      description: "Look up catalog entries",
      inputSchema: {
        type: "object",
        properties: { enabled: { type: ["boolean", "null"] } },
        required: ["enabled"],
      },
    };
    const wire = JSON.parse(JSON.stringify(parametersFor(tool)));
    for (const enabled of [true, false, null]) {
      expect(parseConnectorToolArgs(wire, { enabled })).toEqual(
        parseConnectorToolArgs(tool.inputSchema, { enabled }),
      );
    }
    expect(() => parseConnectorToolArgs(wire, { enabled: "false" })).toThrow();
    expect(() => parseConnectorToolArgs(wire, {})).toThrow();
  });

  it("preserves nullable object fields instead of advertising strings", () => {
    const schema = jsonSchemaParameters({
      type: "object",
      properties: {
        filter: {
          type: ["object", "null"],
          properties: { enabled: { type: "boolean" } },
          required: ["enabled"],
          additionalProperties: false,
        },
      },
      required: ["filter"],
    });
    expect(JSON.parse(JSON.stringify(schema))).toEqual({
      type: "object",
      required: ["filter"],
      properties: {
        filter: {
          anyOf: [
            {
              type: "object",
              properties: { enabled: { type: "boolean" } },
              required: ["enabled"],
              additionalProperties: false,
            },
            { type: "null" },
          ],
        },
      },
    });
  });

  it("preserves null branches in anyOf", () => {
    const schema = jsonSchemaParameters({
      type: "object",
      properties: { cursor: { anyOf: [{ type: "string" }, { type: "null" }] } },
    });
    expect(JSON.parse(JSON.stringify(schema)).properties.cursor).toEqual({
      anyOf: [{ type: "string" }, { type: "null" }],
    });
  });

  it("preserves nullable array items and array constraints", () => {
    const schema = jsonSchemaParameters({
      type: "object",
      properties: {
        values: { type: "array", items: { type: ["boolean", "null"] }, minItems: 1 },
      },
    });
    expect(JSON.parse(JSON.stringify(schema)).properties.values).toEqual({
      type: "array",
      minItems: 1,
      items: { anyOf: [{ type: "boolean" }, { type: "null" }] },
    });
  });

  it("keeps a string enum's allowed values, in order, as a plain enum", () => {
    // A literal union serialises as anyOf/const, which some gateways flatten to {} so the
    // model never sees the allowed values; {type: "string", enum} survives them.
    const schema = jsonSchemaParameters({
      type: "object",
      properties: { mode: { type: "string", enum: ["fast", "slow"] } },
      required: ["mode"],
    }) as unknown as { properties: { mode: Record<string, unknown> } };
    const mode = JSON.parse(JSON.stringify(schema.properties.mode));
    expect(mode).toEqual({ type: "string", enum: ["fast", "slow"] });
  });

  it("accepts a nullable enum without throwing", () => {
    expect(() =>
      jsonSchemaParameters({
        type: "object",
        properties: { cursor: { type: ["string", "null"], enum: ["a", "b", null] } },
      }),
    ).not.toThrow();
  });

  it("accepts enums whose members are objects or arrays", () => {
    expect(() =>
      jsonSchemaParameters({
        type: "object",
        properties: { filter: { type: "object", enum: [{ kind: "all" }, ["x"]] } },
      }),
    ).not.toThrow();
  });
});

describe("update_bot parameters", () => {
  it("accepts notifyOnFinish as a boolean", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "update_bot");
    expect(tool).toBeTruthy();
    const schema = JSON.parse(JSON.stringify(parametersFor(tool!))) as Record<string, unknown>;
    expect(parseConnectorToolArgs(schema, { notifyOnFinish: false })).toEqual({
      notifyOnFinish: false,
    });
    expect(parseConnectorToolArgs(schema, { notifyOnFinish: true, name: "Scout" })).toEqual({
      notifyOnFinish: true,
      name: "Scout",
    });
    expect(() => parseConnectorToolArgs(schema, { notifyOnFinish: "false" })).toThrow();
  });

  it("still accepts avatar fields from the calling bot", () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "update_bot");
    expect(tool).toBeTruthy();
    const schema = JSON.parse(JSON.stringify(parametersFor(tool!))) as Record<string, unknown>;
    expect(
      parseConnectorToolArgs(schema, {
        color: "#8B5CF6",
        artifact_id: "art-1",
        use_attached_image: true,
      }),
    ).toEqual({
      color: "#8B5CF6",
      artifact_id: "art-1",
      use_attached_image: true,
    });
  });
});

describe("untyped connector fields", () => {
  // An MCP server may declare a field with no type (`{}`), meaning any JSON value.
  // T3 declares t3_thread_launch modelSelection.options this way and expects an array or
  // object; telling the model it is a string made every launch that set it fail.
  const tool = {
    name: "mcp__t3__t3_thread_launch",
    description: "Create a thread.",
    inputSchema: {
      type: "object",
      properties: {
        modelSelection: {
          type: "object",
          properties: { model: { type: "string" }, options: {} },
          required: ["model"],
        },
      },
    },
  };

  it("does not tell the model an untyped field is a string", () => {
    const wire = JSON.parse(JSON.stringify(parametersFor(tool as never)));
    expect(wire.properties.modelSelection.properties.options.type).toBeUndefined();
  });

  it("accepts an array or object for an untyped field", () => {
    const wire = JSON.parse(JSON.stringify(parametersFor(tool as never)));
    const asArray = {
      modelSelection: { model: "m", options: [{ id: "reasoningEffort", value: "high" }] },
    };
    const asObject = { modelSelection: { model: "m", options: { reasoningEffort: "high" } } };
    expect(parseConnectorToolArgs(wire, asArray)).toEqual(asArray);
    expect(parseConnectorToolArgs(wire, asObject)).toEqual(asObject);
  });
});

describe("model-facing exclusive tool inputs", () => {
  const wire = (name: string) =>
    JSON.parse(
      JSON.stringify(parametersFor(builtinAgentTools.find((tool) => tool.name === name)!)),
    );

  it("uses one history query field for one or several terms", () => {
    const schema = wire("search_history");
    expect(schema.required).toEqual(["queries"]);
    expect(schema.properties).not.toHaveProperty("query");
    expect(parseConnectorToolArgs(schema, { queries: "roadmap" })).toEqual({
      queries: "roadmap",
    });
    expect(parseConnectorToolArgs(schema, { queries: ["roadmap"] })).toEqual({
      queries: ["roadmap"],
    });
  });

  it("keeps each note edit and wake method mutually exclusive after adapter normalization", () => {
    const schema = wire("holding_update");
    expect(schema.properties).not.toHaveProperty("appendNotes");
    expect(
      parseConnectorToolArgs(schema, {
        id: "held",
        noteEdit: { mode: "append", text: "new" },
        next: { afterMinutes: 5 },
      }),
    ).toEqual({
      id: "held",
      noteEdit: { mode: "append", text: "new" },
      next: { afterMinutes: 5 },
    });
    expect(() =>
      parseConnectorToolArgs(schema, {
        id: "held",
        noteEdit: { mode: "append", text: "new", old: "old" },
      }),
    ).toThrow();
    expect(() =>
      parseConnectorToolArgs(schema, {
        id: "held",
        next: { at: "2027-01-01T00:00:00Z", afterMinutes: 5 },
      }),
    ).toThrow();
  });

  it("exposes an atomic replace-and-append edit after adapter normalization", () => {
    const schema = wire("holding_update");
    const combined = {
      id: "held",
      noteEdit: { mode: "replace_text", old: "draft", text: "sent", appendText: "Next step" },
    };
    expect(parseConnectorToolArgs(schema, combined)).toEqual(combined);
    expect(() =>
      parseConnectorToolArgs(schema, {
        id: "held",
        noteEdit: { mode: "replace_all", text: "sent", appendText: "Next step" },
      }),
    ).toThrow();
  });

  it.each(["schedule_create", "schedule_update"])("keeps timing exclusive for %s", (name) => {
    const schema = wire(name);
    const fields =
      name === "schedule_create" ? { name: "Check", prompt: "Check results" } : { id: "routine" };
    expect(parseConnectorToolArgs(schema, { ...fields, timing: { delayMinutes: 5 } })).toEqual({
      ...fields,
      timing: { delayMinutes: 5 },
    });
    expect(() =>
      parseConnectorToolArgs(schema, {
        ...fields,
        timing: { delayMinutes: 5, cron: "0 12 * * *" },
      }),
    ).toThrow();
  });
});
