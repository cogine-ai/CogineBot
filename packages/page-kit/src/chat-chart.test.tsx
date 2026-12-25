// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./runtime.js";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 312, 220),
  );
  document.body.innerHTML = '<div id="root"></div>';
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("draws a touch-sized plot with its legend without compiling a page", async () => {
  const caption = "<b>north</b>";
  const marks = [{ type: "barY", options: { x: "x", y: "y", fill: "series" } }];
  await act(async () => {
    window.RakazoPage!.mountChart({
      theme: "dark",
      lang: "en",
      errorTitle: "Chart unavailable",
      spec: { marks },
      data: [
        { x: "A", y: "34", series: caption },
        { x: "B", y: 18, series: "south" },
      ],
    });
  });
  const svg = document.querySelector("#root svg");
  expect(svg?.getAttribute("width")).toBe("312");
  expect(svg?.getAttribute("height")).toBe("220");
  expect(document.documentElement.dataset.theme).toBe("dark");
  const legend = document.querySelector<HTMLElement>(".rk-legend-list")!;
  expect(legend.textContent).toContain(caption);
  expect(legend.style.maxHeight).toBe("35%");
  expect(legend.style.overflowY).toBe("auto");
  expect(document.querySelector("#root b")).toBeNull();
  expect(document.querySelector("#root a")).toBeNull();
  expect(document.querySelector("#root script")).toBeNull();
});

it("keeps per-mark data and transforms when the shared dataset is empty", async () => {
  await act(async () => {
    window.RakazoPage!.mountChart({
      theme: "light",
      lang: "en",
      errorTitle: "Chart unavailable",
      data: [],
      spec: {
        marks: [
          {
            type: "barY",
            data: ["city,count", "East,42", "East,2", "West,5"],
            transform: { name: "groupX", outputs: { y: "sum" } },
            options: { x: "city", y: "count" },
          },
          { type: "ruleY", data: [0] },
        ],
      },
    });
  });
  expect(document.querySelectorAll('svg [aria-label="bar"] rect')).toHaveLength(2);
  expect(document.querySelector("svg")?.textContent).toContain("East");
});

it("leaves room between narrow axis labels without dropping bars", async () => {
  vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: SVGElement,
  ) {
    const index = ["Morning", "Afternoon", "Evening"].indexOf(this.textContent ?? "");
    return index < 0 ? new DOMRect() : new DOMRect(12 + index * 40, 190, 55, 12);
  });
  await act(async () => {
    window.RakazoPage!.mountChart({
      theme: "light",
      lang: "en",
      errorTitle: "Chart unavailable",
      spec: {
        x: { domain: ["Morning", "Afternoon", "Evening"] },
        marks: [{ type: "barY", options: { x: "period", y: "count" } }],
      },
      data: ["period,count", "Morning,22", "Afternoon,28", "Evening,10"],
    });
  });
  const ticks = Array.from(
    document.querySelectorAll<SVGTextElement>('[aria-label="x-axis tick label"] text'),
  );
  expect(
    ticks.filter((tick) => tick.style.opacity !== "0").map((tick) => tick.textContent),
  ).toEqual(["Morning", "Evening"]);
  expect(document.querySelectorAll('svg [aria-label="bar"] rect')).toHaveLength(3);
});

it.each([
  { marks: [{ type: "barY", options: { x: "x", y: "y" } }] },
  { marks: [{ type: "unknown" }] },
  { marks: [] },
])("shows the host fallback for unusable chart input %#", async (spec) => {
  await act(async () => {
    window.RakazoPage!.mountChart({
      theme: "light",
      lang: "en",
      errorTitle: "Chart unavailable",
      spec,
      data: [],
    });
  });
  expect(document.querySelector("#root")?.textContent).toContain("Chart unavailable");
  expect(document.querySelector("svg")).toBeNull();
});
