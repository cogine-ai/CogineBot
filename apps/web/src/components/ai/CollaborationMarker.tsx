import type { GroupAvatarMember } from "@rakazo/ui-web";
import { BotAvatar, cn, GroupAvatar } from "@rakazo/ui-web";
import { ChevronRight, Lock } from "lucide-react";
import type { MouseEventHandler } from "react";
import { LoadingState } from "./primitives";

/** Lightweight peer event shown without exposing the exchanged message body. */
export function CollaborationMarker({
  ariaLabel,
  color,
  identity,
  label,
  peerName,
  status,
  confidential = false,
  confidentialLabel = "Private",
  selected = false,
  onClick,
}: {
  ariaLabel: string;
  color: string;
  identity: string;
  label: string;
  peerName: string;
  status?: string;
  confidential?: boolean;
  confidentialLabel?: string;
  selected?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const fullAriaLabel = [ariaLabel, confidential ? confidentialLabel : undefined, status]
    .filter(Boolean)
    .join(". ");
  return (
    <div className="flex justify-start ps-8">
      <button
        type="button"
        data-testid="peer-receipt-chip"
        aria-label={fullAriaLabel}
        aria-expanded={selected}
        onClick={onClick}
        className={cn(
          "flex min-h-8 w-fit max-w-full items-center gap-1.5 rounded-lg px-2.5 text-start text-xs text-muted-foreground transition-colors hover:bg-muted",
          selected && "bg-muted",
        )}
      >
        <span className="shrink-0 whitespace-nowrap">{label}</span>
        <BotAvatar color={color} identity={identity} size={16} />
        <span dir="auto" className="truncate font-medium text-foreground">
          {peerName}
        </span>
        {confidential ? (
          <span
            data-testid="peer-confidential-badge"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
          >
            <Lock size={10} strokeWidth={1.75} aria-hidden="true" />
            <span>{confidentialLabel}</span>
          </span>
        ) : null}
        {status ? <span className="truncate">· {status}</span> : null}
        <ChevronRight
          size={12}
          strokeWidth={1.5}
          className="shrink-0 rtl:rotate-180"
          aria-hidden="true"
        />
      </button>
    </div>
  );
}

export function ActiveBotGlyph({
  bots,
  label,
  narrationStatus,
  testId,
  wrapNarration = false,
}: {
  bots: GroupAvatarMember[];
  label: string;
  narrationStatus?: string;
  testId?: string;
  wrapNarration?: boolean;
}) {
  const avatar = <GroupAvatar members={bots} size={28} />;
  return (
    <div className="flex min-h-10 items-center px-1">
      {narrationStatus ? (
        <div role="status" data-testid={testId} className="flex min-w-0 items-center gap-2.5">
          {avatar}
          <span
            dir="auto"
            className={`min-w-0 text-[15px] text-muted-foreground ${wrapNarration ? "break-words" : "truncate"}`}
          >
            {narrationStatus}
          </span>
        </div>
      ) : (
        <LoadingState indicator={avatar} label={label} />
      )}
    </div>
  );
}
