import { cn } from "@rakazo/ui-web/lib/utils";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export const settingsGroupRows = "divide-y divide-border";
export const settingsRowStyle =
  "flex min-h-[50px] min-w-0 items-center justify-between gap-3 py-2 text-sm";

export type SettingsSubpage = { title: string; back: () => void; icon?: ReactNode };

export function SettingsGroup({
  title,
  action,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  title?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className={cn("min-w-0", className)} {...props}>
      {title || action ? (
        <div className="mb-1 flex items-center justify-between gap-4">
          {title ? <h3 className="text-sm font-semibold">{title}</h3> : null}
          {action}
        </div>
      ) : null}
      <div className={settingsGroupRows}>{children}</div>
    </section>
  );
}

export function SettingsRow({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return <div className={cn(settingsRowStyle, className)} {...props} />;
}
