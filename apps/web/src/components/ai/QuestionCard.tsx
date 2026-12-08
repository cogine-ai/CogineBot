import { Trans } from "@lingui/react/macro";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Check, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { ConversationCardStatus } from "./ConversationCard";

export const questionBodyClass = "w-full min-w-0 wrap-anywhere text-[15px] leading-relaxed";

export function QuestionCardHeader({ answered, waiting }: { answered: boolean; waiting: boolean }) {
  return (
    <div data-question-header="" className="flex min-h-8 items-center justify-between gap-3">
      <Sparkles aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      {answered ? (
        <ConversationCardStatus tone="success">
          <span className="inline-flex items-center gap-1">
            <Check aria-hidden className="size-3.5 shrink-0" />
            <Trans>Answered</Trans>
          </span>
        </ConversationCardStatus>
      ) : waiting ? (
        <ConversationCardStatus tone="pending">
          <Trans>Waiting…</Trans>
        </ConversationCardStatus>
      ) : null}
    </div>
  );
}

export function QuestionOption({
  children,
  letter,
  custom,
  selected,
  disabled,
  expanded,
  onSelect,
}: {
  children: ReactNode;
  letter?: string;
  custom?: boolean;
  selected?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  onSelect?: () => void;
}) {
  const className = cn(
    "flex min-h-11 w-full min-w-0 items-center gap-2.5 px-0.5 py-1 text-start text-sm",
    selected ? "font-semibold" : (custom || selected === false) && "text-muted-foreground",
  );
  const content = (
    <>
      <span aria-hidden className="w-4 shrink-0 text-xs font-semibold text-muted-foreground">
        {letter}
      </span>
      <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
        {children}
      </span>
      {selected ? <Check aria-hidden className="size-4 shrink-0" /> : null}
    </>
  );
  return onSelect ? (
    <button
      type="button"
      className={cn(className, "enabled:cursor-pointer enabled:hover:bg-accent")}
      disabled={disabled}
      aria-expanded={expanded}
      onClick={onSelect}
    >
      {content}
    </button>
  ) : (
    <div className={className} data-selected={selected || undefined}>
      {content}
    </div>
  );
}
