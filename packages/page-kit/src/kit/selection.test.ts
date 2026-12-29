// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { installPageSelection } from "./selection.js";

it("waits for a completed selection in the Page, ignores editable content, and only offers the selected text on click", () => {
  document.body.innerHTML =
    '<main><section><div class="rk-section-head"><h2 class="rk-heading">Traffic</h2></div><p>Search traffic</p><div contenteditable>Draft</div></section></main>';
  const host = document.querySelector("main")!;
  const report = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  installPageSelection(host, "Annotate");
  const button = document.querySelector("button")!;
  const range = document.createRange();
  const selection = window.getSelection()!;
  range.getBoundingClientRect = () => new DOMRect(0, 50, 90, 20);
  function select(element: Element) {
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }
  select(host.querySelector("[contenteditable]")!);
  expect(button.hidden).toBe(true);
  document.dispatchEvent(new Event("pointerdown"));
  select(host.querySelector("p")!);
  expect(button.hidden).toBe(true);
  document.dispatchEvent(new Event("pointerup"));
  expect(button.hidden).toBe(false);
  expect(report).not.toHaveBeenCalled();
  button.click();
  expect(report).toHaveBeenCalledExactlyOnceWith(
    { type: "rakazo-page:cite", text: "Search traffic", section: "Traffic" },
    "*",
  );
  expect(button.hidden).toBe(true);
  expect(selection.rangeCount).toBe(0);
  report.mockRestore();
});
