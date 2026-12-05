import { cn } from "@rakazo/ui-web";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export function ConversationCard({
  wide,
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & { wide?: boolean }) {
  return (
    <div
      {...props}
      className={cn(
        "flex min-w-0 max-w-full flex-col gap-3 rounded-[14px] border border-border bg-card p-4 text-card-foreground",
        wide ? "w-full" : "w-[440px]",
        className,
      )}
    />
  );
}

export function ConversationCardHeader({
  icon,
  title,
  subtitle,
  trailing,
}: {
  icon: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-3">
      <span aria-hidden className="grid h-8 w-5 shrink-0 place-items-center text-muted-foreground">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14.5px] font-medium" dir="auto">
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
