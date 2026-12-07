import { Trans, useLingui } from "@lingui/react/macro";
import type { ScratchpadItem } from "@rakazo/contracts";
import { Button, Checkbox, Input } from "@rakazo/ui-web";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { formatHoldingNextTime } from "../lib/holding-summary";
import { rpc } from "../lib/rpc";

export function ScratchpadSection({
  botId,
  onCountChange,
  onMutate,
}: {
  botId: string;
  onCountChange?: (count: number) => void;
  onMutate?: () => void;
}) {
  const { t } = useLingui();
  const [items, setItems] = useState<ScratchpadItem[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const listGeneration = useRef(0);

  const { activeItems, standingItem, closedItems } = useMemo(() => {
    let standing: ScratchpadItem | null = null;
    const active: ScratchpadItem[] = [];
    const closed: ScratchpadItem[] = [];
    for (const item of items) {
      if (item.kind === "standing") {
        standing = item;
      } else if (item.status === "done") {
        closed.push(item);
      } else {
        active.push(item);
      }
    }
    return { activeItems: active, standingItem: standing, closedItems: closed };
  }, [items]);

  useEffect(() => {
    onCountChange?.(activeItems.length);
  }, [activeItems.length, onCountChange]);

  async function refresh() {
    const generation = ++listGeneration.current;
    const list = await rpc.scratchpad.list({ botId, includeDone: true });
    if (generation !== listGeneration.current) return;
    setItems(list);
  }

  useEffect(() => {
    const generation = ++listGeneration.current;
    setShowClosed(false);
    void rpc.scratchpad
      .list({ botId, includeDone: true })
      .then((list) => {
        if (generation !== listGeneration.current) return;
        setItems(list);
      })
      .catch(() => {
        if (generation !== listGeneration.current) return;
        setItems([]);
      });
    return () => {
      listGeneration.current += 1;
    };
  }, [botId]);

  async function addItem() {
    const title = draft.trim();
    if (!title || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await rpc.scratchpad.create({ botId, title });
      setDraft("");
      setItems((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      onMutate?.();
      try {
        await refresh();
      } catch {
        setError(t`Saved, but list refresh failed`);
      }
    } catch {
      setError(t`Could not add`);
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(item: ScratchpadItem, status: ScratchpadItem["status"]) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.scratchpad.update({ itemId: item.id, status });
      setItems((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      onMutate?.();
      try {
        await refresh();
      } catch {
        setError(t`Saved, but list refresh failed`);
      }
    } catch {
      setError(t`Could not update`);
    } finally {
      setBusy(false);
    }
  }

  async function removeItem(item: ScratchpadItem) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.scratchpad.remove({ itemId: item.id });
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      onMutate?.();
      try {
        await refresh();
      } catch {
        setError(t`Removed, but list refresh failed`);
      }
    } catch {
      setError(t`Could not remove`);
    } finally {
      setBusy(false);
    }
  }

  const standingNextTime = formatHoldingNextTime(standingItem?.nextWakeAt);

  return (
    <div data-testid="bot-scratchpad">
      {activeItems.length === 0 ? (
        <div className="py-1 text-[13.5px] text-muted-foreground/80">
          <Trans>None yet</Trans>
        </div>
      ) : (
        activeItems.map((item) => {
          const nextTime = formatHoldingNextTime(item.nextWakeAt);
          return (
            <div
              key={item.id}
              className="flex w-full items-start gap-2 rounded-xl px-2.5 py-2.5 hover:bg-accent"
            >
              <Checkbox
                aria-label={item.status === "done" ? t`Reopen` : t`Complete`}
                checked={item.status === "done"}
                disabled={busy}
                onCheckedChange={(checked) => void setStatus(item, checked ? "done" : "open")}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-start text-[14.5px] text-foreground" dir="auto">
                    {item.title}
                  </span>
                  {item.attentionAt ? (
                    <span className="text-[12px] font-medium text-destructive">
                      <Trans>Stuck</Trans>
                    </span>
                  ) : null}
                  {nextTime ? (
                    <span className="text-[12px] text-muted-foreground">
                      <Trans>Next {nextTime}</Trans>
                    </span>
                  ) : null}
                </div>
                {item.wakeNote ? (
                  <div className="mt-0.5 text-[12px] text-muted-foreground" dir="auto">
                    {item.wakeNote}
                  </div>
                ) : null}
                {item.notes ? (
                  <div className="mt-0.5 text-[12.5px] text-muted-foreground/80" dir="auto">
                    {item.notes}
                  </div>
                ) : null}
              </div>
              <span className="shrink-0 text-[12px] text-muted-foreground/80">{item.status}</span>
              {item.status === "open" ? (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={t`Park`}
                  disabled={busy}
                  onClick={() => void setStatus(item, "parked")}
                  className="shrink-0 text-muted-foreground/70"
                >
                  <Trans>Park</Trans>
                </Button>
              ) : item.status === "parked" ? (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={t`Reopen`}
                  disabled={busy}
                  onClick={() => void setStatus(item, "open")}
                  className="shrink-0 text-muted-foreground/70"
                >
                  <Trans>Open</Trans>
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Remove`}
                disabled={busy}
                onClick={() => void removeItem(item)}
                className="shrink-0 text-muted-foreground/70"
              >
                <X />
              </Button>
            </div>
          );
        })
      )}
      {standingItem ? (
        <div
          data-testid="bot-holding-standing"
          className="mt-1 flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-[12.5px] text-muted-foreground"
        >
          <span>
            <Trans>Standing</Trans>
          </span>
          {standingNextTime ? (
            <span>
              <Trans>Next look {standingNextTime}</Trans>
            </span>
          ) : null}
        </div>
      ) : null}
      {closedItems.length > 0 ? (
        <div className="mt-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={showClosed}
            onClick={() => setShowClosed((open) => !open)}
            className="gap-1 px-2 text-muted-foreground"
          >
            {showClosed ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Trans>Closed ({closedItems.length})</Trans>
          </Button>
          {showClosed ? (
            <div className="mt-1 space-y-0.5">
              {closedItems.map((item) => (
                <div
                  key={item.id}
                  className="flex w-full items-start gap-2 rounded-xl px-2.5 py-2 hover:bg-accent"
                >
                  <Checkbox
                    aria-label={t`Reopen`}
                    checked
                    disabled={busy}
                    onCheckedChange={() => void setStatus(item, "open")}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div
                      className="text-start text-[13.5px] text-muted-foreground/80 line-through"
                      dir="auto"
                    >
                      {item.title}
                    </div>
                  </div>
                  {item.closedOutcome ? (
                    <span className="shrink-0 text-[12px] text-muted-foreground/80">
                      {item.closedOutcome}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <form
        className="mt-2 flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void addItem();
        }}
      >
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t`Add item`}
          aria-label={t`New open-work item`}
          maxLength={200}
          className="min-w-0 flex-1"
        />
        <Button
          variant="secondary"
          className="rounded-full"
          disabled={busy || !draft.trim()}
          onClick={() => void addItem()}
        >
          <Trans>Add</Trans>
        </Button>
      </form>
      {error ? <div className="mt-2 text-[13px] text-destructive">{error}</div> : null}
    </div>
  );
}
