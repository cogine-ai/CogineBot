import { useLingui } from "@lingui/react/macro";
import { cn } from "@rakazo/ui-web";
import { Pin } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

type ConversationRowProps = Omit<ComponentPropsWithoutRef<"button">, "children"> & {
  avatar: ReactNode;
  name: string;
  preview: string;
  previewWarning?: boolean;
  compact: boolean;
  selected: boolean;
  unread: boolean;
  approvalPending?: boolean;
  pinned?: boolean;
  bot?: boolean;
};

/** Bot and group conversations share the same navigation presentation. */
export function ConversationRow({
  avatar,
  name,
  preview,
  previewWarning,
  compact,
  selected,
  unread,
  approvalPending,
  pinned,
  bot,
  className,
  ...buttonProps
}: ConversationRowProps) {
  const { t } = useLingui();
  const attention = approvalPending ? "approval" : unread ? "unread" : null;
  const attentionDot = attention ? (
    <span
      data-conversation-attention={attention}
      data-roster-unread={approvalPending ? undefined : ""}
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        compact && "absolute end-0 top-0 ring-2 ring-sidebar",
        approvalPending ? "bg-warning" : "bg-link",
      )}
    />
  ) : null;
  return (
    <button
      type="button"
      {...buttonProps}
      aria-label={
        approvalPending ? t`${name} (approval pending)` : unread ? t`${name} (unread)` : name
      }
      aria-current={selected ? "page" : undefined}
      title={compact ? name : undefined}
      data-sidebar-compact={compact ? "true" : "false"}
      className={cn(
        "flex h-14 w-full items-center rounded-md text-start transition-colors",
        compact ? "justify-center" : "gap-2.5 px-2.5",
        selected ? "bg-sidebar-accent" : "hover:bg-sidebar-hover",
        className,
      )}
    >
      <span className="relative flex size-9 shrink-0 items-center justify-center">
        {avatar}
        {compact ? attentionDot : null}
      </span>
      {!compact ? (
        <>
          <span className="min-w-0 flex-1">
            <span
              data-roster-bot-name={bot ? "" : undefined}
              dir="auto"
              className="block truncate text-sm font-medium text-sidebar-foreground"
            >
              {name}
            </span>
            <span
              data-roster-preview
              dir="auto"
              className={cn(
                "block truncate text-[13px] text-fg2",
                previewWarning && "text-warning",
              )}
            >
              {previewWarning ? (
                <span
                  aria-hidden="true"
                  className="me-1.5 inline-block size-1.5 rounded-full bg-warning align-middle"
                />
              ) : null}
              {preview || "\u00a0"}
            </span>
          </span>
          {pinned ? (
            <Pin aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          {attentionDot}
        </>
      ) : null}
    </button>
  );
}
