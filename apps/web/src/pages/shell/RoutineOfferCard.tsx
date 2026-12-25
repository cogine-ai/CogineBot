import { useLingui } from "@lingui/react/macro";
import type { RoutineOfferDraft } from "@rakazo/contracts";
import type { CronPreset } from "@rakazo/core";
import { routineOfferPreset } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { CalendarClock, X } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../lib/rpc";

export type AddRoutine = (
  name: string,
  prompt: string,
  offer?: { messageId: string; schedule: CronPreset },
) => void;

export function RoutineOfferCard({
  botId,
  messageId,
  offer,
  onAddRoutine,
  onRefresh,
}: {
  botId: string;
  messageId: string;
  offer: RoutineOfferDraft;
  onAddRoutine: AddRoutine;
  onRefresh: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [status, setStatus] = useState<"idle" | "busy" | "dismissed" | "error">("idle");
  if (status === "dismissed") return null;
  const frequency =
    offer.frequency === "weekly"
      ? t`Every Monday`
      : offer.frequency === "weekdays"
        ? t`Weekdays`
        : t`Every day`;
  async function dismiss() {
    setStatus("busy");
    try {
      await rpc.routines.dismissOffer({ botId, messageId });
      setStatus("dismissed");
    } catch {
      setStatus("error");
      await onRefresh().catch(() => undefined);
    }
  }
  return (
    <div
      data-testid="routine-offer"
      className="flex w-[420px] max-w-full flex-wrap items-center gap-x-2 gap-y-2 rounded-2xl border border-sidebar-border bg-card px-3.5 py-3"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-muted text-muted-foreground">
        <CalendarClock aria-hidden className="size-4" />
      </span>
      <div className="min-w-24 flex-1 ps-1">
        <div className="truncate text-sm font-medium" dir="auto" title={offer.name}>
          {offer.name}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {frequency} <bdi className="tabular-nums">{offer.time}</bdi>
        </div>
      </div>
      <div className="ms-auto flex items-center gap-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="rounded-full shadow-none [@media(hover:none)]:min-h-10"
          disabled={status === "busy"}
          onClick={() =>
            onAddRoutine(offer.name, offer.prompt, {
              messageId,
              schedule: routineOfferPreset(offer),
            })
          }
        >
          {t`Set up routine`}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={status === "busy"}
          className="rounded-full text-muted-foreground [@media(hover:none)]:size-10"
          onClick={dismiss}
          aria-label={t`Dismiss`}
          title={t`Dismiss`}
        >
          <X aria-hidden className="size-4" />
        </Button>
      </div>
      {status === "error" && (
        <p
          className="w-full text-xs text-destructive"
          role="alert"
        >{t`Something went wrong. Try again.`}</p>
      )}
    </div>
  );
}
