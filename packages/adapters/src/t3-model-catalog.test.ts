import { describe, expect, it } from "vitest";
import { formatT3ModelContext } from "./t3-model-catalog.js";

describe("T3 model context", () => {
  const provider = {
    driverKind: "test",
    providerInstanceId: "test:instance",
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
    const providers = [
      provider,
      { ...provider, providerInstanceId: "test:disabled", canRunChildTask: false },
    ];
    expect(formatT3ModelContext({ providers }, "medium")).toBe(
      "T3 launches from this Bot have no inherited model. Projects without a default require an explicit model selection. T3 models by provider instance: test:instance: model-one[reasoningEffort=low/high], model-two[effort=medium/high], model-default. The platform default thinking effort is medium; choose the model and effort by how hard and risky the task is.",
    );
  });

  it("omits the line when no usable catalog is available", () => {
    expect(formatT3ModelContext(undefined, "high")).toBeUndefined();
    expect(
      formatT3ModelContext({ providers: [{ ...provider, models: [] }] }, "high"),
    ).toBeUndefined();
  });
});
