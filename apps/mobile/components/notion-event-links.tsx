import type { NativeConfigStatus } from "@rakazo/contracts";
import { NativeSetupStateSchema } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ApiRequestContext } from "../lib/api";
import { captureApiRequestContext, rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { mobileScopeKey, subscribeMobileScope } from "../lib/mobile-scope";
import { SettingsGroup, SettingsRow } from "./settings-group";

export type NotionRequest = {
  requestContext: ApiRequestContext & { isCurrent: () => boolean };
  signal: AbortSignal;
};
type Applications = { configs: NativeConfigStatus[]; options: NotionRequest };

// Only a deployment owner may inspect subscriptions. Recheck on direct navigation too.
export function useNotionApplications() {
  const scope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [origin] = useState(scope);
  const [apps, setApps] = useState<Applications | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (origin !== scope) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const isCurrent = () => !signal.aborted && mobileScopeKey() === origin;
    async function load() {
      const context = await captureApiRequestContext();
      if (!isCurrent()) return;
      const options = { requestContext: { ...context, isCurrent }, signal };
      const data = NativeSetupStateSchema.parse(await rpc("nativeConnectors/status", {}, options));
      if (!isCurrent()) return;
      const configs = data.canConfigure
        ? data.configurations.filter((c) => c.appId === "notion" && c.credentialKind === "oauth")
        : [];
      setApps({ configs, options });
    }
    void load().catch(() => {
      if (isCurrent()) setApps(null);
    });
    return () => controller.abort();
  }, [origin, scope, attempt]);
  function retry() {
    setApps(undefined);
    setAttempt((value) => value + 1);
  }
  return { apps: origin === scope ? apps : undefined, changed: origin !== scope, retry };
}

export function NotionEventLinks({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const router = useRouter();
  const { apps } = useNotionApplications();
  if (!apps?.configs.length) return null;
  return (
    <SettingsGroup label={t("Notion events")}>
      {apps.configs.map((config) => (
        <SettingsRow
          key={config.id}
          title={config.label}
          accessibilityRole="button"
          chevron="right"
          disabled={disabled}
          onPress={() =>
            router.push({ pathname: "/(settings)/notion-events", params: { configId: config.id } })
          }
        />
      ))}
    </SettingsGroup>
  );
}
