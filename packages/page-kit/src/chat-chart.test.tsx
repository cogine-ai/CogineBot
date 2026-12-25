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
  expect(document.querySelector(".rk-legend-list")?.textContent).toContain(caption);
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
