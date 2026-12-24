import type { ReactNode } from "react";

export function MessageHoverMetadata({
  side,
  pinned = false,
  children,
}: {
  side: "start" | "end";
  pinned?: boolean;
  compact?: boolean;
  children: ReactNode;
}) {
  // Desktop chats place actions beside the message with no background pill; only ultra-narrow
  // (<480px) panes float below out-of-flow, while touch devices keep controls in-flow below.
  const reveal = pinned
    ? "pointer-events-auto opacity-100"
    : "pointer-events-auto opacity-100 [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/message:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-hover/message:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:focus-within:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:focus-within:opacity-100";

  const ultraNarrowDesktop =
    "@max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:top-full @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:bottom-auto @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:pt-1";
  const ultraNarrowDesktopSide =
    side === "end"
      ? "@max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:start-0 @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:end-auto @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:ms-0"
      : "@max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:end-0 @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:start-auto @max-[479px]/chat:[@media(hover:hover)_and_(pointer:fine)]:me-0";

  return (
    <div
      data-testid="message-hover-rail"
      className={`absolute bottom-0 z-10 flex items-center transition-opacity ${reveal} ${
        side === "end" ? "start-full ms-1" : "end-full me-1"
      } ${ultraNarrowDesktop} ${ultraNarrowDesktopSide} [@media(hover:none)]:static [@media(hover:none)]:mt-1 [@media(hover:none)]:w-full ${
        side === "end"
          ? "[@media(hover:none)]:ms-0 [@media(hover:none)]:justify-start"
          : "[@media(hover:none)]:me-0 [@media(hover:none)]:justify-end"
      }`}
    >
      {children}
    </div>
  );
}
