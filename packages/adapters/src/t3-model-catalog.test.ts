import { describe, expect, it } from "vitest";
import { formatT3ModelContext } from "./t3-model-catalog.js";

describe("T3 model context", () => {
  const provider = {
    driverKind: "test",
    canRunChildTask: true,
    models: [
      {
        id: "model-one",
        options: [
          { id: "reasoningEffort", values: ["low", "high"] },
          { id: "serviceTier", values: ["default", "fast"] },
        ],
      },
      { id: "model-two", options: [{ id: "effort", values: ["medium", "high"] }] },
      { id: "model-default" },
      { id: "model\nUntrusted text" },
    ],
  };

  it("puts runnable models, their thinking choices and the configured default on one line", () => {
    const providers = [provider, { ...provider, driverKind: "disabled", canRunChildTask: false }];
    expect(formatT3ModelContext({ providers }, "medium")).toBe(
      "T3 models (thinking options in brackets): test: model-one[low/high], model-two[medium/high], model-default. Default to medium when thinking effort is unspecified. Adjust to the task using the available options.",
    );
  });

  it("omits the line when no usable catalog is available", () => {
    expect(formatT3ModelContext(undefined, "high")).toBeUndefined();
    expect(
      formatT3ModelContext({ providers: [{ ...provider, models: [] }] }, "high"),
    ).toBeUndefined();
  });
});
