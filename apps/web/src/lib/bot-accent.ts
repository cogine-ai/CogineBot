import { parseBotAvatarValue } from "@rakazo/contracts";
import { DEFAULT_GROK_BOT_COLOR, resolvePersonaColorDef } from "@rakazo/core";
import { botDisplayColor, isWhiteBotColor } from "@rakazo/ui-tokens";
import type { CSSProperties } from "react";

function avatarColorDef(identity: string, parsed: ReturnType<typeof parseBotAvatarValue>) {
  return resolvePersonaColorDef(
    identity,
    parsed.kind === "image"
      ? DEFAULT_GROK_BOT_COLOR
      : parsed.kind === "other"
        ? parsed.raw || DEFAULT_GROK_BOT_COLOR
        : parsed.color,
  );
}

export function botAccentStyle(identity: string, avatar: string): CSSProperties {
  const color = avatarColorDef(identity, parseBotAvatarValue(avatar));
  const white = isWhiteBotColor(color.hex);
  return {
    "--bot": white ? "var(--primary)" : color.hex,
    "--bot-foreground": white ? "var(--primary-foreground)" : color.eyeColor,
    "--bot-dark": white ? "var(--foreground)" : color.dark,
    "--bot-light": white ? "var(--foreground)" : color.light,
  } as CSSProperties;
}

export function botThreadAccentStyle(identity: string, avatar: string): CSSProperties | undefined {
  const parsed = parseBotAvatarValue(avatar);
  if (parsed.kind === "image") return undefined;
  const { hex } = avatarColorDef(identity, parsed);
  if (isWhiteBotColor(hex)) return undefined;
  return {
    "--bot": botDisplayColor(hex),
    "--bot-thread-name-dark": botDisplayColor(hex, "dark-name"),
  } as CSSProperties;
}

export const botSwitchClass =
  "duration-200 data-[size=default]:h-[26px] data-[size=default]:w-11 data-checked:bg-bot dark:data-unchecked:bg-input [&_[data-slot=switch-thumb]]:size-5 [&_[data-slot=switch-thumb]]:shadow-sm data-checked:[&_[data-slot=switch-thumb]]:bg-bot-switch-thumb-on data-unchecked:[&_[data-slot=switch-thumb]]:bg-card [&_[data-slot=switch-thumb]]:data-checked:translate-x-5 [&_[data-slot=switch-thumb]]:data-unchecked:translate-x-0.5";

export const botFieldFocusClass =
  "duration-200 focus-visible:border-bot focus-visible:ring-3 focus-visible:ring-bot-ring aria-invalid:border-destructive aria-invalid:ring-0 dark:aria-invalid:border-destructive dark:aria-invalid:ring-0";

export const botCardFieldClass = `bg-card text-foreground dark:bg-card ${botFieldFocusClass}`;
