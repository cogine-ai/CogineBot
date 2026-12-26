import type { BillingStatus, Me } from "@rakazo/contracts";
import { BillingStatusSchema } from "@rakazo/contracts";
import { billingDate } from "@rakazo/core";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Linking, Text } from "react-native";
import { SettingsGroup, SettingsRow } from "../../components/settings-group";
import { WorkScreen } from "../../components/work-screen";
import { useAppActive } from "../../lib/app-active";
import { billingLink, formatBillingPrice } from "../../lib/billing";
import { t, useI18n } from "../../lib/i18n";
import { native } from "../../lib/native";
import { useSpaceSettingsKey } from "../../lib/space-settings";
import type { WorkRequest } from "../../lib/use-work-resource";
import { useWorkResource } from "../../lib/use-work-resource";

export default function Billing() {
  const params = useLocalSearchParams<{ spaceId?: string }>();
  const spaceId = typeof params.spaceId === "string" ? params.spaceId : undefined;
  const key = useSpaceSettingsKey(spaceId);
  const [origin] = useState(key);
  const focused = useIsFocused();
  const active = useAppActive();
  const refresh = useRef(false);
  const { t } = useI18n();
  const read = useCallback(
    async (call: WorkRequest) => {
      const me = await call<Me>("me");
      if (!me.billingEnabled || me.isDeploymentOwner || me.spaceId !== spaceId)
        return { status: null };
      const input = refresh.current ? { refresh: true } : {};
      refresh.current = true;
      try {
        const status = BillingStatusSchema.parse(await call("billing/status", input));
        return { status };
      } catch {
        throw new Error(t("Could not refresh billing"));
      }
    },
    [spaceId, t],
  );
  if (!spaceId || key !== origin)
    return (
      <Text style={{ color: native.secondaryLabel, padding: 16 }}>
        {t("This page isn't available")}
      </Text>
    );
  // Remount on return from the portal. Discard the previous rights and any late portal URL.
  return focused && active ? <Subscription read={read} /> : null;
}

async function portal(call: WorkRequest) {
  try {
    const result = await call<{ url: string }>("billing/portal");
    const link = billingLink(result.url);
    if (link) return link;
  } catch {
    // Failed provider responses may contain a session URL.
  }
  throw new Error(t("Could not open billing"));
}

function Subscription({
  read,
}: {
  read: (call: WorkRequest) => Promise<{ status: BillingStatus | null }>;
}) {
  const { t, locale } = useI18n();
  const state = useWorkResource(read);
  const [failed, setFailed] = useState(false);
  const status = state.data?.status;
  const price = status?.price ? formatBillingPrice(status.price, locale, t) : null;
  const date = status && billingDate(status);
  const day = date && new Date(date.at);
  const dateLabel =
    date?.kind === "trial" ? t("Trial ends") : date?.kind === "ends" ? t("Ends") : t("Renews");
  const labels = {
    active: t("Subscribed"),
    trialing: t("Trial"),
    past_due: t("Past due"),
    canceled: t("Cancelled"),
    incomplete: t("Inactive"),
    none: t("Inactive"),
  };
  return (
    <WorkScreen state={state}>
      {status ? (
        <SettingsGroup>
          <SettingsRow title={t("Status")} value={labels[status.state]} />
          {price ? <SettingsRow title={t("Price")} value={price} /> : null}
          {status.seats > 1 ? (
            <SettingsRow title={t("Seats")} value={status.seats.toLocaleString(locale)} />
          ) : null}
          {day && Number.isFinite(day.getTime()) ? (
            <SettingsRow
              title={dateLabel}
              value={day.toLocaleDateString(locale, {
                year: "numeric",
                month: "short",
                day: "numeric",
              })}
            />
          ) : null}
        </SettingsGroup>
      ) : (
        <Text style={{ color: native.secondaryLabel }}>{t("This page isn't available")}</Text>
      )}
      {status?.canManage && status.hasCustomer ? (
        <SettingsGroup>
          <SettingsRow
            title={t("Manage billing")}
            accessibilityRole="button"
            disabled={state.busy || state.loading || state.refreshing}
            onPress={() => {
              setFailed(false);
              void state.mutate(portal, (url) => {
                void Linking.openURL(url).catch(() => setFailed(true));
              });
            }}
          />
          {failed ? (
            <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
              {t("Could not open billing")}
            </Text>
          ) : null}
        </SettingsGroup>
      ) : null}
    </WorkScreen>
  );
}
