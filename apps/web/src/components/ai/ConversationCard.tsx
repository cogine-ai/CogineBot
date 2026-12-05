import { cn } from "@rakazo/ui-web/lib/utils";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export const conversationCardClass =
  "flex min-w-0 max-w-full flex-col gap-3 rounded-[14px] border border-border bg-card p-4 text-card-foreground";

export function ConversationCard({
  wide,
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & { wide?: boolean }) {
  return (
    <div
      {...props}
      data-conversation-card=""
      className={cn(conversationCardClass, wide ? "w-full" : "w-[440px]", className)}
    />
  );
}

export function ConversationCardStatus({
  children,
  tone,
}: {
  children: ReactNode;
  tone: "pending" | "success" | "error" | "neutral";
}) {
  return (
    <span
      className={cn(
        "max-w-[45%] shrink-0 wrap-anywhere text-end text-[13px] font-medium",
        {
          pending: "text-warning",
          success: "text-success",
          error: "text-destructive",
          neutral: "text-muted-foreground",
        }[tone],
      )}
    >
      {children}
    </span>
  );
}

export function ConversationCardHeader({
  icon,
  title,
  subtitle,
  trailing,
  wrapTitle = false,
}: {
  icon: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  wrapTitle?: boolean;
}) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-3">
      <span
        aria-hidden
        className="grid h-8 w-5 shrink-0 place-items-center text-muted-foreground [&_svg]:h-auto [&_svg]:max-w-full"
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div
          className={cn("text-[14.5px] font-medium", wrapTitle ? "wrap-anywhere" : "truncate")}
          dir="auto"
        >
          {title}
        </div>
        {subtitle ? (
          <div className="truncate text-[13px] text-muted-foreground" dir="auto">
            {subtitle}
          </div>
        ) : null}
      </div>
      {trailing}
    </div>
  );
}
