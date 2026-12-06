import { useLingui } from "@lingui/react/macro";
import { Button, DialogTitle } from "@rakazo/ui-web";
import { ChevronLeft } from "lucide-react";
import type { ReactNode } from "react";

export function ModelSettingsTitle({
  title,
  back,
  backLabel,
  icon,
}: {
  title: string;
  back?: () => void;
  backLabel?: string;
  icon?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className="flex min-h-9 min-w-0 items-center gap-1">
      {back ? (
        <Button
          variant="ghost"
          size="icon-sm"
          className="-ms-1.5 size-7 shrink-0 text-muted-foreground"
          aria-label={backLabel ?? t`Back to models`}
          onClick={back}
        >
          <ChevronLeft className="size-[18px] rtl:rotate-180" />
        </Button>
      ) : null}
      {icon}
      <DialogTitle
        className={`min-w-0 wrap-anywhere font-medium text-foreground ${back ? "text-lg" : "text-2xl"}`}
      >
        {title}
      </DialogTitle>
    </div>
  );
}
