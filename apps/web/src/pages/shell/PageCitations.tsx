import { useLingui } from "@lingui/react/macro";
import type { PageCitation } from "@rakazo/core";
import { addPageCitation, citationKey } from "@rakazo/core";
import { Button, cn, Textarea } from "@rakazo/ui-web";
import { Check, ChevronDown, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { PageSession } from "../../lib/pages";

export function PageCitations({
  session,
  items,
  onChange,
}: {
  session?: PageSession;
  items: PageCitation[];
  onChange: (items: PageCitation[]) => void;
}) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState<string>();
  const [full, setFull] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const active = items.find((entry) => citationKey(entry) === expanded);
  const add = useEffectEvent((entry: PageCitation) => {
    const next = addPageCitation(items, entry);
    setFull(!next);
    if (!next) return;
    if (next.items !== items) onChange(next.items);
    setExpanded(citationKey(entry));
    if (next.items[next.index] === active) input.current?.focus();
  });
  useEffect(() => session?.subscribeCitations((entry) => add(entry)), [session]);
  useEffect(() => {
    if (expanded) input.current?.focus();
  }, [expanded]);
  if (!items.length) return null;
  return (
    <div className="mb-1.5 overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-sm">
      <div className="rk-scroll max-h-[22dvh] divide-y divide-border overflow-y-auto">
        {items.map((item, index) => {
          const key = citationKey(item);
          const editing = item === active;
          return (
            <div key={key} className="px-3 py-1.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  aria-expanded={editing}
                  onClick={() => setExpanded(editing ? undefined : key)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1 text-left text-[13px] focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "grid size-5 shrink-0 place-items-center rounded-full text-xs font-medium",
                      editing
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block text-muted-foreground",
                        editing ? "line-clamp-2" : "truncate",
                      )}
                      title={item.text}
                    >
                      {item.text}
                    </span>
                    {!editing && item.comment.trim() ? (
                      <span className="block truncate font-medium">{item.comment}</span>
                    ) : null}
                  </span>
                  {editing ? (
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : null}
                </button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-full text-muted-foreground"
                  aria-label={t`Remove annotation`}
                  onClick={() => {
                    setFull(false);
                    if (editing) setExpanded(undefined);
                    onChange(items.filter((entry) => entry !== item));
                  }}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
              {editing ? (
                <div className="ml-7 flex items-end gap-1 pb-1">
                  <Textarea
                    key={key}
                    ref={input}
                    rows={1}
                    maxLength={800}
                    className="min-h-9 max-h-24 resize-none rounded-xl bg-muted/60 text-sm shadow-none"
                    aria-label={t`Add a comment`}
                    placeholder={t`Add a comment`}
                    value={item.comment}
                    onChange={(event) =>
                      onChange(
                        items.map((entry) =>
                          entry === item ? { ...entry, comment: event.target.value } : entry,
                        ),
                      )
                    }
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Escape" || (event.key === "Enter" && !event.shiftKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                        setExpanded(undefined);
                      }
                    }}
                  />
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 rounded-full"
                    aria-label={t`Done`}
                    onClick={() => setExpanded(undefined)}
                  >
                    <Check className="size-4" />
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {full && items.length === 8 ? (
        <div
          role="status"
          className="px-4 pb-2 text-xs text-muted-foreground"
        >{t`Up to 8 passages per message.`}</div>
      ) : null}
    </div>
  );
}
