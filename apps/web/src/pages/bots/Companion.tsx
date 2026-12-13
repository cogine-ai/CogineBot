import { avatarIdentitySeed } from "@rakazo/core";
import { BotAvatar } from "@rakazo/ui-web";
import { memo } from "react";

const props = ["cup", "plant", "books", "penpot", "lamp"];

export const Companion = memo(function Companion({
  id,
  color,
  waiting,
  right,
  showProp,
}: {
  id: string;
  color: string;
  waiting: boolean;
  right: boolean;
  showProp: boolean;
}) {
  const seed = avatarIdentitySeed(id);
  return (
    <div aria-hidden="true" className={right ? "wb-companion wb-right" : "wb-companion"}>
      {showProp && (
        <svg className="wb-prop" viewBox="-35 -70 70 70">
          <use href={`#wb-${props[seed % props.length]}`} />
        </svg>
      )}
      <div className="wb-character" style={{ animationDelay: `-${(seed % 43) / 10}s` }}>
        <BotAvatar identity={id} color={color} size={72} />
        {waiting && (
          <svg className="absolute top-0 -right-2 size-5" viewBox="0 0 20 20" fill="none">
            <path
              d="M8 11l7-7M11 17l7-1M2 8l2-6"
              stroke="var(--wb-white)"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </svg>
        )}
      </div>
    </div>
  );
});
