import { expect, it } from "vitest";
import { mobilePickerItems } from "../components/model-picker-state";

it("preserves an unavailable saved model as a disabled row without changing the available choices", () => {
  const models = [
    { id: "", label: "Bot model", fixed: true },
    { id: "available", label: "Current" },
  ];
  const value = JSON.stringify(["vendor", "retired", "connection"]);
  const props = { models, value, displayValue: "Retired" };
  expect(mobilePickerItems(props)).toEqual([
    { id: value, label: "Retired", fixed: true, disabled: true },
    ...models,
  ]);
  expect(mobilePickerItems({ ...props, value: "available" })).toBe(models);
  expect(
    mobilePickerItems({ ...props, models: [], value: "", displayValue: "Add connected model" }),
  ).toEqual([]);
  expect(mobilePickerItems({ ...props, displayValue: undefined })).toBe(models);
});
