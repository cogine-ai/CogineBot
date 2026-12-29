import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import type { SubagentBlock, SubagentSelection, SubagentStopTarget } from "@rakazo/core";
import { selectSubagent, subagentPreview, subagentStopTarget } from "@rakazo/core";
import { Button, cn } from "@rakazo/ui-web";
import { ChevronRight, GitBranch, Reply, Square, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useOpenPage } from "../../lib/pages";
export type SubagentDetails = {
  active?: SubagentBlock;
  stop: (target: SubagentStopTarget) => Promise<void>;
  inline: boolean;
  trackTrigger: (button: HTMLButtonElement | null) => void;
  toggle: (target: SubagentSelection | null) => void;
};

function Status({ status }: Pick<SubagentBlock, "status">) {
  const { t } = useLingui();
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          status === "running"
            ? "bg-warning motion-safe:animate-pulse"
            : status === "failed"
              ? "bg-destructive"
              : status === "stopped"
                ? "bg-muted-foreground"
                : "bg-success",
        )}
      />
      {status === "running"
        ? t`Running`
        : status === "failed"
          ? t`Failed`
          : status === "stopped"
            ? t`Stopped`
            : t`Completed`}
    </span>
  );
}

function SubagentBody({ block }: { block: SubagentBlock }) {
  const openPage = useOpenPage();
  const output = block.result || block.progress;
  return (
    <div className="flex min-w-0 flex-col gap-5 text-[14.5px] leading-relaxed text-foreground">
      {block.task && (
        <div
          dir="auto"
          className="max-w-[94%] self-end whitespace-pre-wrap wrap-anywhere rounded-[18px] rounded-ee-md bg-chat-user px-4 py-2.5"
        >
          {block.task}
        </div>
      )}
      {output && (
        <div className="min-w-0 wrap-anywhere" dir="auto">
          <ChatMarkdown onOpenPage={openPage} streaming={block.status === "running"}>
            {output}
          </ChatMarkdown>
        </div>
      )}
    </div>
  );
}

export function SubagentCard({
  block,
  message,
  details,
  readOnly,
  onReply,
  className,
}: {
  block: SubagentBlock;
  message: ThreadMessage;
  details?: SubagentDetails;
  readOnly?: boolean;
  onReply?: (message: ThreadMessage) => void;
  className?: string;
}) {
  const { t } = useLingui();
  const [localOpen, setLocalOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopTarget = !readOnly && details && subagentStopTarget(message);
  const open = details ? details.active === block : localOpen;
  const inline = !details || details.inline;
  const preview = open && inline ? "" : subagentPreview(block);
  const descriptionId = useId();
  const title = `${t`Details`} · ${block.name}`;
  return (
    <div
      data-testid="subagent-card"
      className={cn(
        "@container w-[380px] max-w-full overflow-hidden rounded-2xl border border-border bg-card transition-colors",
        className,
        open && "border-foreground/25",
      )}
    >
      <div className="flex items-center">
        <button
          type="button"
          aria-label={title}
          aria-describedby={preview ? descriptionId : undefined}
          aria-expanded={open}
          ref={open ? details?.trackTrigger : undefined}
          className="group flex min-w-0 flex-1 items-center gap-2 rounded-2xl px-3.5 py-3 text-start transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onClick={() =>
            details
              ? details.toggle(open ? null : selectSubagent(message, block))
              : setLocalOpen(!open)
          }
        >
          {!onReply && (
            <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-muted text-muted-foreground">
              <GitBranch aria-hidden className="size-4" />
            </span>
          )}
          <span className="grid min-w-0 flex-1 gap-1">
            <span className="flex items-center gap-2.5">
              <span dir="auto" className="min-w-0 truncate text-sm font-medium">
                {block.name}
              </span>
              <Status status={block.status} />
            </span>
            {preview && (
              <span
                id={descriptionId}
                dir="auto"
                className="truncate text-[13px] text-muted-foreground"
              >
                {block.task && (block.result || block.progress) && block.task !== preview && (
                  <span className="sr-only">{block.task} </span>
                )}
                {preview}
              </span>
            )}
          </span>
          <ChevronRight
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground",
              open && inline ? "rotate-90" : "rtl:rotate-180",
            )}
          />
        </button>
        {stopTarget && details && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="me-1.5 shrink-0 rounded-full shadow-none [@media(hover:none)]:h-11"
            aria-label={`${t`Stop`} · ${block.name}`}
            title={t`Stop`}
            disabled={stopping}
            onClick={async () => {
              setStopping(true);
              try {
                await details.stop(stopTarget);
              } finally {
                setStopping(false);
              }
            }}
          >
            <Square aria-hidden className="size-3 fill-current" />
            <span className="hidden @min-[350px]:inline">
              <Trans>Stop</Trans>
            </span>
          </Button>
        )}
        {onReply && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="me-3 shrink-0 rounded-full shadow-none [@media(hover:none)]:h-11"
            aria-label={`${t`Reply`} · ${block.name}`}
            onClick={() => onReply(message)}
          >
            <Reply aria-hidden />
            <span className="hidden @min-[290px]:inline">
              <Trans>Reply</Trans>
            </span>
          </Button>
        )}
      </div>
      {open && inline && (
        <div className="border-t border-border p-4">
          <SubagentBody block={block} />
        </div>
      )}
    </div>
  );
}

export function SubagentPanel({ block, onClose }: { block: SubagentBlock; onClose: () => void }) {
  const { t } = useLingui();
  const title = useId();
  useEffect(() => {
    function close(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-labelledby={title}
      data-testid="subagent-panel"
    >
      <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border px-4">
        <GitBranch aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h2 id={title} className="truncate text-[15px] font-semibold" dir="auto">
          {block.name}
        </h2>
        <Status status={block.status} />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title={t`Close panel`}
          aria-label={t`Close panel`}
          className="ms-auto shrink-0 rounded-full"
          onClick={onClose}
        >
          <X aria-hidden className="size-4" />
        </Button>
      </header>
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <SubagentBody block={block} />
      </div>
    </section>
  );
}
