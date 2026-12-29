import type { IntegrationCatalogResult } from "@rakazo/contracts";
import { canonicalConnectionAppId } from "@rakazo/core";

const icons = import.meta.glob<string>("./brand-icons/*.{png,svg}", {
  eager: true,
  import: "default",
  query: "?url",
});

// Discovery results can use a domain as both their title and their surface slug.
const appByDomain = new Map([
  ["airtable.com", "airtable"],
  ["app.asana.com", "asana"],
  ["asana.com", "asana"],
  ["clickup.com", "clickup"],
  ["cloudflare.com", "cloudflare"],
  ["context7.com", "context7"],
  ["deepwiki.com", "deepwiki"],
  ["discord.com", "discord"],
  ["dingtalk.com", "dingtalk"],
  ["drive.google.com", "google-drive"],
  ["dropbox.com", "dropbox"],
  ["feishu.cn", "feishulark"],
  ["figma.com", "figma"],
  ["github.com", "github"],
  ["gitlab.com", "gitlab"],
  ["gmail.com", "gmail"],
  ["hubspot.com", "hubspot"],
  ["larksuite.com", "feishulark"],
  ["linear.app", "linear"],
  ["makenotion.com", "notion"],
  ["notion.com", "notion"],
  ["notion.so", "notion"],
  ["onedrive.live.com", "onedrive"],
  ["sentry.dev", "sentry"],
  ["sentry.io", "sentry"],
  ["slack.com", "slack"],
  ["telegram.org", "telegrambot"],
  ["todoist.com", "todoist"],
  ["trello.com", "trello"],
  ["work.weixin.qq.com", "wecom"],
  ["x.cogine.ai", "coginex"],
]);

export function integrationCatalogIconId(
  result: Pick<IntegrationCatalogResult, "name" | "domain">,
  slug?: string,
): string | null {
  return (
    (slug ? canonicalConnectionAppId(slug) : null) ??
    canonicalConnectionAppId(result.name) ??
    appByDomain.get(result.domain.toLowerCase().replace(/^www\./, "")) ??
    null
  );
}

export function IntegrationAppIcon({ appId, name }: { appId: string | null; name: string }) {
  const src = icons[`./brand-icons/${appId}.svg`] ?? icons[`./brand-icons/${appId}.png`];
  const invertOnDark = appId === "github" || appId === "linear";

  return (
    <span
      aria-hidden="true"
      className={
        appId === "coginex"
          ? "grid size-9 shrink-0 place-items-center rounded-xl bg-primary dark:bg-primary-foreground"
          : src
            ? "grid size-9 shrink-0 place-items-center"
            : "grid size-9 shrink-0 place-items-center rounded-xl bg-accent font-semibold"
      }
    >
      {src ? (
        <img
          src={src}
          alt=""
          className={`size-6 object-contain ${invertOnDark ? "dark:invert" : ""}`}
        />
      ) : (
        Array.from(name.trim())[0]
      )}
    </span>
  );
}
