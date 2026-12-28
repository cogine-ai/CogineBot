import { expect, it } from "vitest";
import { catalogPickerItems, modelPickerRows, modelSettingsList } from "./model-recency.js";

const now = Date.parse("2026-12-31T23:59:59Z");

it("includes day 180, keeps equal-date order and preserves an older selection", () => {
  const entries = [
    { id: "unknown" },
    { id: "day181", releaseDate: "2026-07-03" },
    { id: "day180", releaseDate: "2026-07-04" },
    { id: "first", releaseDate: "2026-12-31" },
    { id: "second", releaseDate: "2026-12-31" },
    { id: "saved", releaseDate: "2024-01-01" },
  ];
  const list = modelSettingsList(entries, "saved", now);
  expect(list.collapsed.map((x) => x.id)).toEqual(["first", "second", "day180", "saved"]);
  expect(list.ordered.map((x) => x.id)).toEqual([
    "first",
    "second",
    "day180",
    "day181",
    "saved",
    "unknown",
  ]);
  expect(list.canExpand).toBe(true);
  expect(entries[0]?.id).toBe("unknown");
});

it("does not lose an undated selection in a large undated catalog", () => {
  const entries = Array.from({ length: 14 }, (_, i) => ({ id: String(i) }));
  const list = modelSettingsList(entries, "13", now);
  expect(list.collapsed).toHaveLength(6);
  expect(list.collapsed).toContain(entries[13]);
  expect(list.ordered).toEqual(entries);
  expect(list.searchable).toBe(true);
  expect(modelSettingsList(entries.slice(0, 3), undefined, now).canExpand).toBe(false);
});

it("keeps full search available even when every model is recent", () => {
  const entries = Array.from({ length: 14 }, (_, i) => ({
    id: String(i),
    releaseDate: "2026-12-01",
  }));
  expect(modelSettingsList(entries, "3", now)).toMatchObject({
    collapsed: entries,
    searchable: true,
    canExpand: false,
  });
});

it("preserves connection identities, special choices and exact provider boundaries while searching", () => {
  const options = catalogPickerItems(
    [
      { provider: "openai", modelId: "same", key: "personal", label: "Personal" },
      { provider: "openai", modelId: "same", key: "team", label: "Team" },
      { provider: "openai-compatible", modelId: "same", key: "custom", label: "Custom" },
      { provider: "local", modelId: "same", key: "local", label: "Local" },
    ],
    [{ provider: "openai", id: "same", releaseDate: "2026-12-20" }],
  );
  const choices = [{ id: "", label: "Default", fixed: true }, ...options];
  expect(modelPickerRows(choices, "custom", "", false, now).visible.map((row) => row.id)).toEqual([
    "",
    "personal",
    "team",
    "custom",
  ]);
  expect(
    modelPickerRows(choices, "custom", "same", false, now).visible.map((row) => row.id),
  ).toEqual(["personal", "team", "custom", "local"]);
  expect(
    modelPickerRows(choices, "custom", "LOCAL", false, now).visible[0]?.releaseDate,
  ).toBeUndefined();
  expect(modelPickerRows(choices, "", "personal", false, now).visible).toEqual([options[0]]);
  expect(modelPickerRows(choices, "", "", true, now).visible).toEqual(choices);
});

it("keeps the query editable when a refreshed catalog shrinks", () => {
  const rows = modelPickerRows([{ id: "a", label: "A" }], "a", "missing", false, now);
  expect(rows.searchable).toBe(true);
  expect(rows.visible).toEqual([]);
});
