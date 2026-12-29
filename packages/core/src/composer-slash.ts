import { USAGE_COMMAND } from "./usage-check.js";

export const SLASH_ACTIONS = [
  { id: "check-usage" as const, label: "Usage and performance" },
  { id: "chat-settings" as const, label: "Chat Settings" },
  { id: "settings-general" as const, label: "Settings: General" },
  { id: "settings-usage" as const, label: "Settings: Usage" },
] as const;

export type SlashActionId = (typeof SLASH_ACTIONS)[number]["id"];

export function matchingSlashActions(
  query: string,
  allowUsageCheck: boolean,
  localize: (action: (typeof SLASH_ACTIONS)[number]) => string,
) {
  const term = query.trim().toLowerCase();
  return SLASH_ACTIONS.flatMap((action) => {
    const check = action.id === "check-usage";
    if (check && !allowUsageCheck) return [];
    const title = localize(action);
    const label = check ? `${USAGE_COMMAND} ${title}` : title;
    return !term || action.label.toLowerCase().includes(term) || label.toLowerCase().includes(term)
      ? [{ id: action.id, label }]
      : [];
  });
}

/** Serialize composer chips + draft into the prompt text sent to the agent. */
export function serializeComposerPrompt(
  draft: string,
  skill: { name: string } | null,
  mentions: Array<{ name: string }>,
): string {
  const body = draft.replace(/^\s+/, "");
  const mentionPrefix = mentions.map((member) => `@${member.name}`).join(" ");
  const afterSkill = [mentionPrefix, body].filter((part) => part.trim().length > 0).join(" ");
  if (!skill) return afterSkill.trimEnd();
  return afterSkill.trim().length > 0 ? `/${skill.name}\n${afterSkill}` : `/${skill.name}`;
}

export function truncateSlashDescription(value: string, max = 72): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}
