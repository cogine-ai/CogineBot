import { Trans, useLingui } from "@lingui/react/macro";
import { filterModelCatalog } from "@rakazo/core";
import { Check, ChevronDown, ChevronsUpDown, Plus, Search } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ModelCatalogEntry } from "../lib/model-auth";

export function ModelPicker({
  options,
  label,
  fallback,
  onAdd,
  pickingProvider = false,
  value,
  disabled,
  onChange,
}: {
  options: ModelCatalogEntry[];
  label?: string;
  fallback?: string;
  onAdd?: () => void;
  pickingProvider?: boolean;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const selected = options.find((option) => option.id === value);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const filteredOptions = useMemo(() => filterModelCatalog(options, query), [options, query]);
  const groups = useMemo(() => {
    const grouped = new Map<string, ModelCatalogEntry[]>();
    for (const option of filteredOptions) {
      const key = pickingProvider ? "" : (option.providerName ?? option.provider);
      const list = grouped.get(key);
      if (list) list.push(option);
      else grouped.set(key, [option]);
    }
    return [...grouped].map(([name, entries]) => ({ name, entries }));
  }, [filteredOptions, pickingProvider]);
  const groupRanges = useMemo(() => {
    let index = 0;
    return groups.map((group) => {
      const start = index;
      index += group.entries.length;
      return { name: group.name, start, entries: group.entries };
    });
  }, [groups]);

  const displayed = useMemo(() => groups.flatMap((group) => group.entries), [groups]);
  const selectedIndex = Math.max(
    0,
    displayed.findIndex((option) => option.id === value),
  );
  useEffect(() => {
    setHighlightedIndex(selectedIndex);
  }, [selectedIndex]);
  useEffect(() => {
    setOpen(false);
  }, [value]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    searchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutside(event: Event) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("focusin", closeOnOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("focusin", closeOnOutside);
    };
  }, [open]);

  function choose(index: number) {
    const option = displayed[index];
    if (!option) return;
    onChange(option.id);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function moveHighlight(index: number) {
    const count = filteredOptions.length;
    if (count === 0) return;
    const next = ((index % count) + count) % count;
    setHighlightedIndex(next);
    const option = optionRefs.current[next];
    option?.scrollIntoView({ block: "nearest" });
    // Keep typing focus on the search field; only follow highlight when an option
    // already has focus (e.g. after Tab / prior option key nav).
    if (document.activeElement !== searchRef.current) {
      option?.focus();
    }
  }

  function activeOptionIndex() {
    return highlightedIndex >= 0 && highlightedIndex < filteredOptions.length
      ? highlightedIndex
      : 0;
  }

  function optionDomId(index: number) {
    return `${listboxId}-option-${index}`;
  }

  const activeDescendantId =
    filteredOptions.length > 0 ? optionDomId(activeOptionIndex()) : undefined;

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(activeOptionIndex() + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(activeOptionIndex() - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      choose(activeOptionIndex());
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(true);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      setHighlightedIndex(Math.max(0, filteredOptions.length - 1));
    }
  }

  function onOptionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveHighlight(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveHighlight(filteredOptions.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(index);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  return (
    <div ref={rootRef} className={onAdd ? "relative w-full sm:w-[260px]" : "relative"}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-label={label ?? t`Model`}
        aria-controls={listboxId}
        aria-expanded={open && !disabled}
        aria-haspopup="listbox"
        className="flex h-10 w-full items-center justify-between rounded-xl border border-input bg-card px-3.5 text-start text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
        onClick={() => setOpen((current) => !current)}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="min-w-0 truncate">
          {selected?.label ?? fallback}
          {onAdd && value && selected?.providerName ? (
            <span className="ms-2 text-[13px] text-muted-foreground">{selected?.providerName}</span>
          ) : null}
        </span>
        <span className="ml-3 shrink-0 text-muted-foreground" aria-hidden="true">
          {pickingProvider ? (
            <ChevronDown size={16} strokeWidth={1.6} />
          ) : (
            <ChevronsUpDown size={16} strokeWidth={1.8} />
          )}
        </span>
      </button>
      {open && !disabled ? (
        <div
          className={`absolute end-0 top-full z-20 mt-2 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg ${onAdd ? "w-full sm:w-[380px]" : "w-full"}`}
        >
          <div className="relative border-b border-border p-2">
            <Search
              className="pointer-events-none absolute start-5 top-5 size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              value={query}
              role="combobox"
              aria-label={pickingProvider ? t`Search providers` : t`Search models`}
              aria-controls={listboxId}
              aria-expanded={open}
              aria-autocomplete="list"
              aria-activedescendant={activeDescendantId}
              placeholder={pickingProvider ? t`Search providers` : t`Search models`}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlightedIndex(0);
              }}
              onKeyDown={onSearchKeyDown}
              className="h-10 w-full rounded-lg border border-input bg-card ps-9 pe-3 text-[13.5px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring"
            />
          </div>
          <div
            id={listboxId}
            role="listbox"
            aria-label={pickingProvider ? t`Provider options` : t`Model options`}
            className="rk-scroll max-h-64 overflow-y-auto py-1"
          >
            {groupRanges.map((group) => (
              <fieldset key={group.name} aria-label={group.name || undefined}>
                {groupRanges.length > 1 ? (
                  <p className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
                    {group.name}
                  </p>
                ) : null}
                {group.entries.map((option, groupIndex) => {
                  const index = group.start + groupIndex;
                  return (
                    <ModelOption
                      key={`${option.provider}:${option.id}`}
                      option={option}
                      pickingProvider={pickingProvider}
                      optionDomId={optionDomId(index)}
                      index={index}
                      value={value}
                      highlighted={highlightedIndex === index}
                      optionRefs={optionRefs}
                      choose={choose}
                      onOptionKeyDown={onOptionKeyDown}
                    />
                  );
                })}
              </fieldset>
            ))}
            {filteredOptions.length === 0 ? (
              <p className="px-3 py-2 text-[13px] text-muted-foreground">
                {pickingProvider ? (
                  <Trans>No matching providers</Trans>
                ) : (
                  <Trans>No matching models</Trans>
                )}
              </p>
            ) : null}
          </div>
          {onAdd ? (
            <button
              type="button"
              className="flex w-full items-center gap-2 border-t border-border px-3 py-2.5 text-start text-sm hover:bg-accent"
              onClick={() => {
                setOpen(false);
                onAdd();
              }}
            >
              <Plus className="size-4" />
              <Trans>Add provider</Trans>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ModelOption({
  option,
  pickingProvider,
  optionDomId,
  index,
  value,
  highlighted,
  optionRefs,
  choose,
  onOptionKeyDown,
}: {
  option: ModelCatalogEntry;
  pickingProvider: boolean;
  optionDomId: string;
  index: number;
  value: string;
  highlighted: boolean;
  optionRefs: RefObject<Array<HTMLButtonElement | null>>;
  choose: (index: number) => void;
  onOptionKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
}) {
  const { t } = useLingui();
  return (
    <button
      id={optionDomId}
      ref={(element) => {
        optionRefs.current[index] = element;
      }}
      type="button"
      role="option"
      aria-selected={option.id === value}
      tabIndex={highlighted ? 0 : -1}
      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-start text-[13.5px] text-foreground outline-none hover:bg-accent focus-visible:bg-accent ${
        highlighted ? "bg-accent" : ""
      }`}
      onClick={() => choose(index)}
      onKeyDown={(event) => onOptionKeyDown(event, index)}
    >
      <span className="min-w-0 truncate">{option.label}</span>
      <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground">
        {!pickingProvider && option.billing.toLowerCase().includes("free") ? t`Free` : null}
        {option.id === value ? (
          <Check size={14} strokeWidth={2} className="text-foreground" aria-hidden="true" />
        ) : null}
      </span>
    </button>
  );
}
