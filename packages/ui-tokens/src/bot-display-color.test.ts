import { describe, expect, it } from "vitest";
import { botDisplayColor, GAZE_BOT_COLORS } from "./index.js";

describe("bot display colors", () => {
  it("matches the approved preset fills and dark-theme names", () => {
    expect(GAZE_BOT_COLORS.map((hex) => botDisplayColor(hex))).toEqual([
      "#C87426",
      "#4691D7",
      "#9678D4",
      "#1CA194",
      "#C56B8F",
      "#838E97",
      "#E05A53",
      "#AC8700",
    ]);
    expect(GAZE_BOT_COLORS.map((hex) => botDisplayColor(hex, "dark-name"))).toEqual([
      "#EA934A",
      "#66B0F8",
      "#B597F6",
      "#4AC1B3",
      "#E789AE",
      "#A2ACB6",
      "#FF7A70",
      "#CBA639",
    ]);
  });

  it("supports short custom hex, keeps grey neutral, and preserves white", () => {
    expect(botDisplayColor("#0af")).toBe("#0094EC");
    expect(botDisplayColor("#0af", "dark-name")).toBe("#00B5FF");
    expect(botDisplayColor("#777")).toBe("#8C8C8C");
    expect(botDisplayColor("#fff")).toBe("#fff");
    expect(botDisplayColor("#FFFFFF", "dark-name")).toBe("#FFFFFF");
  });
});
