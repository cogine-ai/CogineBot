/** Only the official Slack install endpoint may receive a workspace authorization. */
export function slackWorkspaceAuthorizationUrl(value: string): string {
  const url = new URL(value);
  if (
    url.origin !== "https://slack.com" ||
    url.pathname !== "/oauth/v2/authorize" ||
    url.username ||
    url.password
  )
    throw new Error("Invalid Slack authorization URL");
  return url.href;
}

const PROVIDER_NAMES: Record<string, string> = {
  sendblue: "iMessage",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  lark: "Feishu",
  photon: "iMessage (Photon)",
};

/** User-facing name of a messaging provider (falls back to the raw id). */
export function messagingProviderName(provider: string): string {
  // Extra named Telegram bots mount as "telegram-<name>".
  const telegramBot = /^telegram-(.+)$/.exec(provider)?.[1];
  if (telegramBot) return `Telegram (${telegramBot})`;
  // Extra named Photon projects mount as "photon-<name>".
  const photonProject = /^photon-(.+)$/.exec(provider)?.[1];
  if (photonProject) return `iMessage (${photonProject})`;
  return PROVIDER_NAMES[provider] ?? provider;
}
