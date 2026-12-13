import { parseBotAvatarValue } from "@rakazo/contracts";
import { resolveGazeAvatar } from "@rakazo/core";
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
  const avatar = parseBotAvatarValue(color);
  const face = resolveGazeAvatar(id, avatar.kind === "shape" ? avatar.shapeIndex : undefined);
  const glasses = face.seed % 4 === 0;
  return (
    <div aria-hidden="true" className={right ? "wb-companion wb-right" : "wb-companion"}>
      {showProp && (
        <svg className="wb-prop" viewBox="-35 -70 70 70">
          <use href={`#wb-${props[face.seed % props.length]}`} />
        </svg>
      )}
      <div className="wb-character" style={{ animationDelay: `-${(face.seed % 43) / 10}s` }}>
        {avatar.kind === "image" ? (
          <BotAvatar identity={id} color={color} size={60} />
        ) : (
          <svg viewBox="0 0 100 100" stroke="var(--wb-ink)" strokeWidth="2.8" strokeLinecap="round">
            <path d={face.shapePath} fill="var(--wb-color)" />
            <path d={face.shapePath} fill="url(#wb-gloss)" stroke="none" />
            <g transform={face.eyeTransform}>
              <g fill="var(--wb-coral)" stroke="none" opacity=".75">
                <ellipse cx="13" cy="10" rx="5" ry="3" />
                <ellipse cx="47" cy="10" rx="5" ry="3" />
              </g>
              <g className="wb-eyes" fill="var(--wb-ink)" stroke="none">
                {face.eyesKey === "happy" && !waiting ? (
                  <path
                    d="M12 2q6 -12 12 0M36 2q6 -12 12 0"
                    stroke="var(--wb-ink)"
                    strokeWidth="4"
                    fill="none"
                  />
                ) : (
                  [18, 42].map((x) => (
                    <g key={x}>
                      <ellipse cx={x} rx="5.3" ry="8" />
                      <circle cx={x - 1} cy="-3" r="2" fill="var(--wb-white)" />
                    </g>
                  ))
                )}
              </g>
              {glasses && (
                <g fill="none" strokeWidth="2">
                  <circle cx="18" r="10.5" />
                  <circle cx="42" r="10.5" />
                  <path d="M28 0q2 -4 4 0" />
                </g>
              )}
              {waiting ? (
                <ellipse cx="30" cy="14" rx="2" ry="3" fill="var(--wb-ink)" />
              ) : (
                <path d="M25 12q5 7 10 0" fill="none" />
              )}
            </g>
            {waiting ? (
              <path
                d="M91 21l7 -8M94 30l8 -1M83 13l3 -9"
                stroke="var(--wb-white)"
                strokeWidth="4"
              />
            ) : (
              face.seed % 4 === 1 && (
                <g fill="var(--wb-lemon)">
                  <path d="M13 48C11 -5 89 -5 87 48" strokeWidth="6" fill="none" />
                  <rect x="7" y="38" width="14" height="25" rx="7" />
                  <rect x="79" y="38" width="14" height="25" rx="7" />
                </g>
              )
            )}
          </svg>
        )}
      </div>
      <span className="wb-hands" />
    </div>
  );
});
