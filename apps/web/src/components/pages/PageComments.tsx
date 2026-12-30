import { useLingui } from "@lingui/react/macro";
import { usePageComments } from "@rakazo/chat-ui/page-comments";
import type { PageCommentTarget } from "@rakazo/contracts";
import { Button, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@rakazo/ui-web";
import { Check, MessageSquareText, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { usePages } from "../../lib/pages";

export function PageComments({
  pageId,
  version,
  compact,
}: PageCommentTarget & { compact: boolean }) {
  const { t } = useLingui();
  const { session } = usePages()!;
  const [open, setOpen] = useState(false);
  useEffect(
    () =>
      session.subscribeSaved((target) => {
        if (target.pageId === pageId && target.version === version) setOpen(true);
      }),
    [session, pageId, version],
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={t`Saved annotations`}
        title={t`Saved annotations`}
        className={`grid place-items-center rounded-full border border-foreground/[0.06] text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-foreground/[0.06] ${compact ? "size-11" : "size-9"}`}
      >
        <MessageSquareText className={compact ? "size-5" : "size-[18px]"} strokeWidth={1.8} />
      </PopoverTrigger>
      {open && <CommentList pageId={pageId} version={version} />}
    </Popover>
  );
}

function CommentList({ pageId, version }: PageCommentTarget) {
  const { t } = useLingui();
  const { store } = usePages()!;
  const api = store.client.pages;
  const { items, busy, failed, run, reload } = usePageComments(() =>
    api.comments({ pageId, version }),
  );
  return (
    <PopoverContent align="start" className="w-80 max-w-[calc(100vw-1rem)] gap-0 rounded-2xl p-0">
      <PopoverTitle className="flex items-center gap-2 px-4 py-3 text-sm font-medium">
        {t`Saved annotations`} <span className="text-xs text-muted-foreground">v{version}</span>
      </PopoverTitle>
      <div
        className="rk-scroll max-h-[min(54dvh,28rem)] divide-y divide-border overflow-y-auto border-t"
        aria-busy={busy}
      >
        {items?.map(({ id, section, text, comment, resolved }) => (
          <article key={id} className="space-y-2 px-4 py-3 text-sm [overflow-wrap:anywhere]">
            <blockquote className="border-l-2 border-border pl-2 text-xs text-muted-foreground">
              {section && <span className="mb-0.5 block font-medium">{section}</span>}
              {text}
            </blockquote>
            <p
              className={
                resolved
                  ? "whitespace-pre-wrap text-muted-foreground line-through"
                  : "whitespace-pre-wrap"
              }
            >
              {comment}
            </p>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                className="h-7 rounded-full text-xs"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    api.setCommentResolved({ pageId, version, id, resolved: !resolved }),
                  )
                }
              >
                {resolved ? <RotateCcw /> : <Check />}
                {resolved ? t`Reopen` : t`Resolve`}
              </Button>
            </div>
          </article>
        ))}
        {items?.length === 0 && (
          <p className="p-4 text-sm text-muted-foreground">{t`No saved annotations`}</p>
        )}
        {!items && busy && <p className="p-4 text-sm text-muted-foreground">{t`Loading…`}</p>}
      </div>
      {failed && (
        <div
          role="alert"
          className="flex items-center justify-between border-t px-4 py-2 text-sm text-destructive"
        >
          {items ? t`Could not save` : t`Could not load`}
          <Button variant="ghost" size="sm" onClick={() => void reload()}>{t`Retry`}</Button>
        </div>
      )}
    </PopoverContent>
  );
}
