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
  const white = color.id === "white" || color.hex.toLowerCase() === "#fff";
  return {
    "--bot": white ? "var(--primary)" : color.hex,
    "--bot-foreground": white ? "var(--primary-foreground)" : color.eyeColor,
    "--bot-dark": white ? "var(--foreground)" : color.dark,
    "--bot-light": white ? "var(--foreground)" : color.light,
  } as CSSProperties;
}

export const botSwitchClass =
  "duration-200 data-[size=default]:h-[26px] data-[size=default]:w-11 data-checked:bg-bot dark:data-unchecked:bg-input [&_[data-slot=switch-thumb]]:size-5 [&_[data-slot=switch-thumb]]:shadow-sm data-checked:[&_[data-slot=switch-thumb]]:bg-bot-switch-thumb-on data-unchecked:[&_[data-slot=switch-thumb]]:bg-card [&_[data-slot=switch-thumb]]:data-checked:translate-x-5 [&_[data-slot=switch-thumb]]:data-unchecked:translate-x-0.5";

export const botFieldFocusClass =
  "duration-200 focus-visible:border-bot focus-visible:ring-3 focus-visible:ring-bot-ring aria-invalid:border-destructive aria-invalid:ring-0 dark:aria-invalid:border-destructive dark:aria-invalid:ring-0";

export const botCardFieldClass = `bg-card text-foreground dark:bg-card ${botFieldFocusClass}`;
