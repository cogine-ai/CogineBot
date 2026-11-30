import { parseBotAvatarValue } from "@rakazo/contracts";
import { DEFAULT_GROK_BOT_COLOR, resolvePersonaColorDef } from "@rakazo/core";
import type { CSSProperties } from "react";

export function botAccentStyle(identity: string, avatar: string): CSSProperties {
  const parsed = parseBotAvatarValue(avatar);
  const color = resolvePersonaColorDef(
    identity,
    parsed.kind === "image"
      ? DEFAULT_GROK_BOT_COLOR
      : parsed.kind === "other"
        ? parsed.raw || DEFAULT_GROK_BOT_COLOR
        : parsed.color,
  );
  const white = color.id === "white";
  return {
    "--bot": white ? "var(--primary)" : color.hex,
    "--bot-foreground": white ? "var(--primary-foreground)" : color.eyeColor,
    "--bot-dark": white ? "var(--foreground)" : color.dark,
    "--bot-light": white ? "var(--foreground)" : color.light,
  } as CSSProperties;
}

export const botSwitchClass =
  "data-[size=default]:h-[26px] data-[size=default]:w-11 data-checked:bg-bot [&_[data-slot=switch-thumb]]:size-5 [&_[data-slot=switch-thumb]]:bg-card [&_[data-slot=switch-thumb]]:shadow-sm [&_[data-slot=switch-thumb]]:data-checked:translate-x-5 [&_[data-slot=switch-thumb]]:data-unchecked:translate-x-0.5";
