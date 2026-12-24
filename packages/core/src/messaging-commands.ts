/**
 * Owner text commands, parsed only in the owner's verified 1:1 conversation.
 * Everything that is not an exact command is a normal message to the bot.
 */
export type MessagingCommand = "approve" | "decline" | "leave" | "cancel";

export function parseMessagingCommand(text: string): MessagingCommand | null {
  const trimmed = text.trim();
  if (trimmed === "取消") return "cancel";
  const normalized = trimmed.toUpperCase();
  if (normalized === "YES") return "approve";
  if (normalized === "NO") return "decline";
  if (normalized === "LEAVE") return "leave";
  if (normalized === "CANCEL") return "cancel";
  return null;
}
