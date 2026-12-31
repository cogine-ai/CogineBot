import { Trans, useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import { mcpServerStatus } from "@rakazo/core";

export function McpServerStatus({ server }: { server: McpServer }) {
  const { t, i18n } = useLingui();
  const status = mcpServerStatus(server);
  if (!status)
    return (
      <span className="text-xs text-muted-foreground">
        <Trans>Disabled</Trans>
      </span>
    );
  const { health, checkedAt, authorization } = status;
  const count = health?.toolCount;
  const check = [];
  if (status.historical) {
    check.push(t`Last check`);
    if (checkedAt !== null) {
      check.push(
        new Intl.DateTimeFormat(i18n.locale, { dateStyle: "short", timeStyle: "short" }).format(
          checkedAt,
        ),
      );
    }
    check.push(health?.status === "ok" ? t`Reachable` : t`Could not connect`);
    if (health?.status === "ok" && count != null) {
      check.push(count === 1 ? t`1 tool` : t`${count} tools`);
    }
  } else if (health?.status === "unknown") check.push(t`No check recorded`);
  else if (health?.status === "installing") check.push(t`Installing`);

  const auth = {
    none: null,
    credential: t`Credential saved`,
    connected: t`OAuth connected`,
    reconnect: t`OAuth expired`,
    unknown: t`OAuth status unavailable`,
  }[authorization];
  return (
    <>
      {check.length > 0 ? (
        <span
          className={
            health?.status === "error"
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {check.join(" · ")}
        </span>
      ) : null}
      {auth ? (
        <span
          className={
            authorization === "reconnect" ? "text-xs text-warning" : "text-xs text-muted-foreground"
          }
        >
          {auth}
        </span>
      ) : null}
    </>
  );
}
