import { useLingui } from "@lingui/react/macro";
import type { ReplyPreview, ThreadMessage } from "@rakazo/contracts";
import { formatTimeSeparator, isPeerReceiptBlocks, replyLabel } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { MessagesSquare, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { useArtifactImage } from "../../lib/use-artifact-image";

function ReplyThumbnail({
  attachment,
  target,
  lazy = false,
}: {
  lazy?: boolean;
  attachment: NonNullable<ReplyPreview["attachment"]>;
  target: ArtifactTarget;
}) {
  const [visible, setVisible] = useState(!lazy);
  const container = useRef<HTMLSpanElement>(null);
  const src = useArtifactImage(target, attachment.artifactId, visible);
  useEffect(() => {
    if (!lazy) return;
    const element = container.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "320px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [lazy]);
  return (
    <span
      ref={container}
      aria-hidden="true"
      className="size-8 shrink-0 overflow-hidden rounded-md bg-muted"
    >
      {src ? (
        <img
          src={src}
          alt=""
          className="size-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      ) : null}
    </span>
  );
}

export function TimeSeparator({
  createdAt,
  locale,
  className,
}: {
  createdAt: string;
  locale: string;
  className?: string;
}) {
  const { t } = useLingui();
  return (
    <h3
      data-testid="time-separator"
      className={cn(
        "select-none text-center text-xs font-normal text-muted-foreground",
        className ?? "my-3",
      )}
    >
      {formatTimeSeparator(createdAt, locale, { today: t`Today`, yesterday: t`Yesterday` })}
    </h3>
  );
}

export function ComposerReplyPreview({
  active = true,
  author,
  text,
  quote,
  attachment,
  target,
  onDismiss,
}: {
  active?: boolean;
  author: string;
  text: string;
  quote?: string | null;
  attachment?: ReplyPreview["attachment"];
  target?: ArtifactTarget;
  onDismiss: () => void;
}) {
  const { t } = useLingui();
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onDismiss]);
  return (
    <div
      data-testid="reply-chip"
      className="mb-2 flex min-h-6 items-center gap-2 px-1.5 text-[13px] text-fg2"
    >
      {attachment?.kind === "image" && target ? (
        <ReplyThumbnail attachment={attachment} target={target} />
      ) : null}
      <span className="min-w-0 flex-1 truncate" dir="auto" title={text}>
        {quote || attachment ? (
          <>
            <span className="font-medium">{author}</span>:{" "}
            {replyLabel(quote, text, attachment, { photo: t`Photo`, attachment: t`Attachment` })}
          </>
        ) : (
          <>
            {t`Replying to ${author}`}
            <span className="sr-only">
              {" "}
              {replyLabel(null, text, undefined, { photo: t`Photo`, attachment: t`Attachment` })}
            </span>
          </>
        )}
      </span>
      <button
        type="button"
        aria-label={t`Cancel reply`}
        onClick={onDismiss}
        className="shrink-0 text-muted-foreground hover:text-foreground"
      >
        <X size={13} strokeWidth={2} />
      </button>
    </div>
  );
}

export function ReplyLine({
  message,
  fallbackText,
  target,
  author,
  onJump,
  onOpenReplyChain,
  className = "mb-1",
}: {
  message: ThreadMessage;
  className?: string;
  fallbackText?: string;
  target?: ArtifactTarget;
  author: string;
  onJump?: (id: string) => void;
  onOpenReplyChain?: (id: string) => void;
}) {
  const { t } = useLingui();
  // Peer receipts use internal reply links for routing; their bodies belong in the peer view.
  if (isPeerReceiptBlocks(message.blocks)) return null;
  const block = message.blocks[0];
  if (message.role === "user" && block?.kind === "text" && block.subagentReply)
    return (
      <div
        data-testid="subagent-reply"
        className={cn("max-w-full truncate text-xs text-muted-foreground", className)}
        dir="auto"
      >
        ↪ {block.subagentReply.name}
      </div>
    );
  if (!message.replyToMessageId && message.replyQuote == null) return null;
  const unavailable = message.replyPreview === null || !message.replyToMessageId;
  if (unavailable)
    return (
      <div
        data-testid="reply-parent-preview"
        className={cn("truncate text-xs text-muted-foreground", className)}
      >{t`Original message unavailable`}</div>
    );
  const attachment = message.replyPreview?.attachment;
  const text = replyLabel(
    message.replyQuote,
    message.replyPreview?.text || (attachment ? undefined : fallbackText),
    attachment,
    { photo: t`Photo`, attachment: t`Attachment` },
  );
  const excerpt = text.replace(/\s+/gu, " ").slice(0, 120);
  return (
    <div className={cn("flex max-w-full items-center gap-1", className)}>
      <button
        type="button"
        data-testid="reply-parent-preview"
        disabled={!onJump}
        aria-label={t`Jump to replied message: ${excerpt}`}
        onClick={() => {
          if (message.replyToMessageId) onJump?.(message.replyToMessageId);
        }}
        className="flex min-w-0 items-center gap-1 text-start text-xs text-muted-foreground hover:text-foreground"
        dir="auto"
      >
        <span aria-hidden="true">↩ </span>
        {attachment?.kind === "image" && target ? (
          <ReplyThumbnail attachment={attachment} target={target} lazy />
        ) : null}
        <span className="min-w-0 truncate">
          {author}: {text}
        </span>
      </button>
      {onOpenReplyChain ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t`View replies`}
          title={t`View replies`}
          className="shrink-0 rounded-full text-muted-foreground"
          onClick={() => onOpenReplyChain(message.id)}
        >
          <MessagesSquare aria-hidden="true" className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}
