import type { ModelCatalogEntry } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { matchesSearchQuery } from "./search.js";

const HALF_YEAR_MS = 180 * 86_400_000;
const PREVIEW_SIZE = 6;
const SEARCH_THRESHOLD = 10;

export function newestModelsFirst<T extends Pick<ModelCatalogEntry, "releaseDate">>(
  entries: readonly T[],
) {
  // ISO calendar days sort lexically. Preserve the provider's ranking for ties.
  return [...entries].sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? ""));
}

/** Presentation only. Never reorder the catalog used to resolve a default or a draft. */
export function modelSettingsList<T extends Pick<ModelCatalogEntry, "id" | "releaseDate">>(
  entries: readonly T[],
  selectedId: string | undefined,
  now = Date.now(),
) {
  const cutoff = new Date(now - HALF_YEAR_MS).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const ordered = newestModelsFirst(entries);
  const recent = ordered.filter(
    ({ releaseDate }) => releaseDate && releaseDate >= cutoff && releaseDate <= today,
  );
  // A catalog with no recent dates still needs a useful first page.
  const large = ordered.length > SEARCH_THRESHOLD;
  const preview = recent.length ? recent : large ? ordered.slice(0, PREVIEW_SIZE) : ordered;
  const selected = selectedId && ordered.find((entry) => entry.id === selectedId);
  let collapsed = preview;
  if (selected && !preview.includes(selected)) {
    collapsed = recent.length ? [...recent, selected] : [...preview.slice(0, -1), selected];
  }
  return {
    ordered,
    collapsed,
    canExpand: collapsed.length < ordered.length,
    searchable: large || preview.length < ordered.length,
  };
}

/** id is the caller's opaque selection key. Only modelId is a public model identifier. */
export type ModelPickerItem = {
  id: string;
  label: string;
  provider?: string;
  modelId?: string;
  releaseDate?: string;
  fixed?: boolean;
  disabled?: boolean;
};

export function catalogPickerItems(
  options: readonly { key: string; label: string; modelId: string; provider: string }[],
  catalog: readonly Pick<ModelCatalogEntry, "id" | "provider" | "releaseDate">[],
): ModelPickerItem[] {
  const key = (provider: string, id: string) =>
    JSON.stringify([canonicalPiProviderId(provider), id]);
  const dates = new Map(catalog.map((row) => [key(row.provider, row.id), row.releaseDate]));
  return options.map(({ key: id, label, modelId, provider }) => ({
    id,
    label,
    provider,
    modelId,
    releaseDate: dates.get(key(provider, modelId)),
  }));
}

export function modelPickerRows<T extends ModelPickerItem>(
  choices: readonly T[],
  selectedId: string | undefined,
  query: string,
  expanded: boolean,
  now = Date.now(),
  source?: (choice: T) => string,
) {
  const fixed = choices.filter((item) => item.fixed);
  const list = modelSettingsList(
    choices.filter((item) => !item.fixed),
    selectedId,
    now,
  );
  const searching = Boolean(query.trim());
  const visible = searching
    ? list.ordered.filter((choice) =>
        matchesSearchQuery(
          query,
          choice.label,
          choice.modelId ?? choice.id,
          choice.provider,
          source?.(choice),
        ),
      )
    : [...fixed, ...(expanded ? list.ordered : list.collapsed)];
  return {
    ...list,
    searchable: list.searchable || searching,
    visible,
    searching,
    firstUndated: visible.find((item) => !item.fixed && !item.releaseDate),
  };
}
