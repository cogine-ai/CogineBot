import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelPickerItem } from "@rakazo/core";
import { modelPickerRows } from "@rakazo/core";
import { Button, Input, Popover, PopoverContent, PopoverTrigger, Spinner } from "@rakazo/ui-web";
import { Check, ChevronDown, Search } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment, useRef, useState } from "react";
import {
  modelSettingsCard,
  modelSettingsGroupLabel,
  modelSettingsRow,
} from "./model-settings-layout";

export function ModelListSearch({
  label,
  value,
  onChange,
  autoFocus,
  onKeyDown,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
}) {
  return (
    <div className="sticky top-0 z-10 border-b border-border bg-popover pb-3 pt-4">
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-3 top-3 size-4 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          onKeyDown={onKeyDown}
          autoFocus={autoFocus}
          aria-label={label}
          placeholder={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-10 rounded-[11px] ps-9"
        />
      </div>
    </div>
  );
}

export function ModelChoiceList<T extends ModelPickerItem>({
  choices,
  selectedId,
  source,
  hideUnknownDate,
  disabled,
  savingId,
  resetScroll,
  onSelect,
  compact,
  children,
}: {
  choices: T[];
  selectedId?: string;
  source?: (choice: T) => string;
  hideUnknownDate?: boolean;
  disabled: boolean;
  savingId?: string | null;
  resetScroll: () => void;
  onSelect: (choice: T) => void;
  compact?: boolean;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const {
    ordered,
    canExpand,
    searchable: canSearch,
    visible,
    searching,
    firstUndated,
  } = modelPickerRows(choices, selectedId, query, expanded, Date.now(), source);
  const searchable = compact || Boolean(source) || canSearch;
  const queryField = useRef<HTMLDivElement>(null);
  function navigate(event: React.KeyboardEvent<HTMLInputElement | HTMLButtonElement>) {
    if (
      event.nativeEvent.isComposing ||
      !["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)
    )
      return;
    if (!queryField.current) return;
    const rows = [
      ...queryField.current.querySelectorAll<HTMLButtonElement>("button[aria-pressed]:enabled"),
    ];
    const index =
      event.currentTarget instanceof HTMLButtonElement ? rows.indexOf(event.currentTarget) : -1;
    if (!rows.length || (index === -1 && !(event.target instanceof HTMLInputElement))) return;
    if (event.key === "Enter") {
      if (index === -1 && searching) {
        event.preventDefault();
        rows[0]?.click();
      }
      return;
    }
    if (index === -1 && (event.key === "Home" || event.key === "End")) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && index === 0) {
      queryField.current?.querySelector("input")?.focus();
      return;
    }
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : event.key === "ArrowDown"
            ? (index + 1) % rows.length
            : index < 0
              ? rows.length - 1
              : index - 1;
    rows[next]?.focus();
  }
  return (
    <div ref={queryField}>
      {!compact ? (
        <h2 id="provider-models-heading" className={`pt-2 ${modelSettingsGroupLabel}`}>
          <Trans>Models</Trans>
          {searchable ? (
            <span className="ms-2 text-[13px] font-normal text-muted-foreground">
              {ordered.length}
            </span>
          ) : null}
        </h2>
      ) : null}
      {searchable ? (
        <ModelListSearch
          onKeyDown={navigate}
          autoFocus={compact || Boolean(source)}
          label={t`Search ${ordered.length} models`}
          value={query}
          onChange={(value) => {
            setQuery(value);
            resetScroll();
          }}
        />
      ) : null}
      <section
        aria-labelledby={compact ? undefined : "provider-models-heading"}
        className={`${modelSettingsCard} ${compact ? "" : "mb-6"} ${searchable ? "mt-2" : ""}`}
      >
        {visible.map((choice) => {
          const current = choice.id === selectedId;
          const id = choice.modelId ?? choice.id;
          return (
            <Fragment key={choice.id}>
              {!hideUnknownDate && choice === firstUndated ? (
                <p className="px-1 py-2 text-xs text-muted-foreground">
                  <Trans>Release date unknown</Trans>
                </p>
              ) : null}
              <button
                type="button"
                onKeyDown={navigate}
                aria-pressed={current}
                data-model-id={choice.fixed ? undefined : id}
                value={choice.id}
                className={`${modelSettingsRow} scroll-mt-20 hover:bg-accent/50 focus-visible:bg-accent ${compact ? "rounded-md px-2" : "text-[15px]"} ${current ? "font-semibold" : ""}`}
                disabled={disabled || choice.disabled}
                onClick={() => onSelect(choice)}
              >
                <span className="min-w-0 wrap-anywhere">
                  <span data-model-label="">{choice.label}</span>
                  {!choice.fixed && (source || (searchable && id !== choice.label)) ? (
                    <span className="block text-[12.5px] font-normal text-muted-foreground">
                      {[source?.(choice), id !== choice.label && id].filter(Boolean).join(" · ")}
                    </span>
                  ) : null}
                </span>
                {choice.releaseDate ? (
                  <time
                    dateTime={choice.releaseDate}
                    className="ms-auto shrink-0 text-xs font-normal tabular-nums text-muted-foreground"
                  >
                    {choice.releaseDate}
                  </time>
                ) : null}
                {savingId === choice.id ? (
                  <Spinner className="size-4 shrink-0" />
                ) : current ? (
                  <Check className="size-[18px] shrink-0" aria-hidden="true" />
                ) : compact ? (
                  <span className="size-[18px] shrink-0" aria-hidden="true" />
                ) : null}
              </button>
            </Fragment>
          );
        })}
        {!visible.length ? (
          <p className="py-4 text-[13px] text-muted-foreground">
            <Trans>No matching models</Trans>
          </p>
        ) : null}
        {canExpand && !searching ? (
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            aria-expanded={expanded}
            onClick={() => {
              if (expanded) resetScroll();
              setExpanded(!expanded);
            }}
          >
            {expanded ? <Trans>Show less</Trans> : <Trans>Show more</Trans>}
          </Button>
        ) : null}
        {children}
      </section>
    </div>
  );
}

export function ModelPicker({
  label,
  models,
  value,
  disabled,
  onChange,
  placeholder,
  className,
  ...trigger
}: {
  id?: string;
  className?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  placeholder?: string;
  label: string;
  models: ModelPickerItem[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const selected = models.find((model) => model.id === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button type="button" variant="outline" />}
        {...trigger}
        className={`min-w-0 max-w-full shrink gap-1 px-2 sm:gap-2 ${className ?? "sm:max-w-72"}`}
        aria-label={label}
        aria-description={selected?.label ?? placeholder ?? value}
        value={value}
        disabled={disabled}
      >
        <span className="truncate">{selected?.label ?? placeholder ?? value}</span>
        <ChevronDown aria-hidden="true" className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={label}
        className="w-96 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl p-0"
      >
        <div
          ref={scroll}
          className="rk-scroll max-h-[min(26rem,var(--available-height))] overflow-y-auto overscroll-contain px-3 pb-2"
        >
          <ModelChoiceList
            compact
            choices={models}
            selectedId={value}
            disabled={disabled}
            resetScroll={() => {
              if (scroll.current) scroll.current.scrollTop = 0;
            }}
            onSelect={(choice) => {
              setOpen(false);
              if (!disabled && !choice.disabled && choice.id !== value) onChange(choice.id);
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
