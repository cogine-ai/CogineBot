import { BotAvatar, cn, GroupAvatar, type GroupAvatarMember } from "@rakazo/ui-web";
import { ChevronRight } from "lucide-react";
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
  selected = false,
  onClick,
}: {
  ariaLabel: string;
  color: string;
  identity: string;
  label: string;
  peerName: string;
  status?: string;
  selected?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <div className="flex justify-start ps-8">
      <button
        type="button"
        data-testid="peer-receipt-chip"
        aria-label={status ? `${ariaLabel}. ${status}` : ariaLabel}
        aria-expanded={selected}
        onClick={onClick}
        className={cn(
          "grid min-h-8 w-fit max-w-full content-center gap-0.5 rounded-lg px-2.5 py-1.5 text-start text-xs text-muted-foreground transition-colors hover:bg-muted",
          selected && "bg-muted",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0">{label}</span>
          <BotAvatar color={color} identity={identity} size={16} />
          <span dir="auto" className="truncate font-medium text-foreground">
            {peerName}
          </span>
          <ChevronRight
            size={12}
            strokeWidth={1.5}
            className="shrink-0 rtl:rotate-180"
            aria-hidden="true"
          />
        </span>
        {status ? <span>{status}</span> : null}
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
