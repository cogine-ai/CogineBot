import type { ModelCatalogEntry, ModelCredential, Routine, ThinkingLevel } from "@rakazo/contracts";
import {
  connectedModelChoices,
  credentialForModel,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { glassHeaderOptions } from "../components/glass-title";
import { MenuPicker } from "../components/menu-picker";
import { NativeActionButton } from "../components/native-action-button";
import { RoutineRunHistory } from "../components/routine-run-history";
import type { RoutineTimingPatch } from "../components/routine-timing-editor";
import { RoutineTimingEditor } from "../components/routine-timing-editor";
import type { ApiRequestContext } from "../lib/api";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { MobileScope } from "../lib/mobile-scope";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { native, useMobileTokens } from "../lib/native";
import { routineStatusLine } from "../lib/routine";
import { spaceRequestContext } from "../lib/space-request-context";
import { errorText } from "../lib/user-error";

type RoutineScope = MobileScope & {
  generation: number;
  owner: { key: string };
  verifiedSpaceId?: string;
};

export default function RoutineDetail() {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const {
    botId,
    botName,
    routineId,
    origin,
    memberGrant,
    readOnly: readOnlyParam,
  } = useLocalSearchParams<{
    botId?: string;
    memberGrant?: string;
    botName?: string;
    routineId?: string;
    origin?: string;
    readOnly?: string;
  }>();
  const readOnly = readOnlyParam === "1";
  const scopeKey = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const routeKey = JSON.stringify([botId, routineId, readOnly, scopeKey, memberGrant]);
  const routeOwner = useRef({ key: routeKey });
  if (routeOwner.current.key !== routeKey) routeOwner.current = { key: routeKey };
  const router = useRouter();
  const routeGeneration = useRef(0);
  const scopeRef = useRef<RoutineScope | null>(null);
  const modelRequest = useRef(0);
  const saveRequest = useRef(0);
  // A dispatched save must settle before another route can write.
  const saveInFlight = useRef(false);
  const [routine, setRoutine] = useState<Routine | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsReady, setModelsReady] = useState(false);
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [modelKey, setModelKey] = useState("");
  const [modelRevision, setModelRevision] = useState<number | undefined>();
  const [thinkingLevel, setThinkingLevel] = useState("");
  const [saving, setSaving] = useState(false);
  const modelOptions = connectedModelChoices(credentials, catalog);
  const selectedModel = modelKey ? parseModelOptionKey(modelKey) : null;
  const selectedCredential = credentialForModel(
    credentials,
    selectedModel?.provider,
    selectedModel?.modelId,
    selectedModel?.modelCredentialId,
  );
  const selectedEntry = catalog.find(
    (entry) => entry.provider === selectedModel?.provider && entry.id === selectedModel?.modelId,
  );
  const thinkingOptions = (
    selectedCredential?.thinkingLevels ??
    selectedEntry?.thinkingLevels ??
    []
  ).filter((level) => level !== "off");

  function current(scope: RoutineScope): boolean {
    return (
      scopeRef.current === scope &&
      scope.owner === routeOwner.current &&
      scope.generation === routeGeneration.current &&
      isMobileScopeCurrent(scope)
    );
  }

  async function loadModels(scope: RoutineScope, initialContext?: ApiRequestContext) {
    if (readOnly || !current(scope)) return;
    const request = ++modelRequest.current;
    const eligible = () => current(scope) && request === modelRequest.current;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const requestContext =
        initialContext ?? (await spaceRequestContext(scope, eligible, scope.verifiedSpaceId));
      if (!eligible()) return;
      const [nextCatalog, nextCredentials] = await Promise.all([
        rpc<ModelCatalogEntry[]>("models/list", {}, { requestContext }),
        rpc<ModelCredential[]>("models/credentials", {}, { requestContext }),
      ]);
      if (!eligible()) return;
      setCatalog(nextCatalog);
      setCredentials(nextCredentials);
      setModelsReady(true);
    } catch (loadError) {
      if (eligible()) setModelsError(errorText(loadError, t("Could not load models")));
    } finally {
      if (eligible()) setModelsLoading(false);
    }
  }

  useEffect(() => {
    const scope: RoutineScope = {
      ...captureMobileScope(),
      generation: ++routeGeneration.current,
      owner: routeOwner.current,
    };
    scopeRef.current = scope;
    setRoutine(null);
    setError(null);
    setCredentials([]);
    setCatalog([]);
    setModelsReady(false);
    setModelsError(null);
    setModelsLoading(!readOnly);
    setModelKey("");
    setModelRevision(undefined);
    setThinkingLevel("");
    if (!botId || !routineId) {
      setError(t("Routine link is incomplete"));
      setLoading(false);
    } else {
      setLoading(true);
      void (async () => {
        const requestContext = await spaceRequestContext(scope, () => current(scope));
        if (!current(scope)) return;
        if (!readOnly && !memberGrant) void loadModels(scope, requestContext);
        const routines = await rpc<Routine[]>(
          "routines/list",
          { botId, ...(memberGrant && { memberGrant }) },
          { requestContext },
        );
        if (!current(scope)) return;
        const match = routines.find((item) => item.id === routineId && item.botId === botId);
        if (match) {
          scope.verifiedSpaceId = requestContext.headers["x-rakazo-space-id"];
          setRoutine(match);
          setModelKey(
            match.modelProvider && match.modelId
              ? modelOptionKey(match.modelProvider, match.modelId, match.modelCredentialId)
              : "",
          );
          setThinkingLevel(match.thinkingLevel ?? "");
        } else setError(t("This routine no longer exists"));
      })()
        .catch((loadError) => {
          if (current(scope)) setError(errorText(loadError, t("Could not load routine")));
        })
        .finally(() => {
          if (current(scope)) setLoading(false);
        });
    }
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [botId, routineId, readOnly, scopeKey, memberGrant]);

  const shownScope = scopeRef.current;
  async function saveRoutine(
    patch:
      | RoutineTimingPatch
      | {
          modelProvider: string | null;
          modelId: string | null;
          modelCredentialId: string | null;
          thinkingLevel: ThinkingLevel | null;
          expectedRevision?: number;
        },
  ): Promise<boolean> {
    const scope = shownScope;
    if (!scope || !current(scope) || !routine || readOnly || saveInFlight.current) return false;
    const request = ++saveRequest.current;
    const eligible = () => current(scope) && request === saveRequest.current;
    saveInFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const requestContext = await spaceRequestContext(scope, eligible, scope.verifiedSpaceId);
      if (!eligible()) return false;
      const saved = await rpc<Routine>(
        "routines/update",
        {
          routineId: routine.id,
          ...(memberGrant && { memberGrant }),
          ...patch,
        },
        { requestContext },
      );
      if (!eligible()) return false;
      setRoutine(saved);
      return true;
    } catch (err) {
      if (eligible()) setError(errorText(err, t("Could not save")));
      return false;
    } finally {
      saveInFlight.current = false;
      if (scopeRef.current) setSaving(false);
    }
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: tokens.background }}
      contentContainerStyle={{ padding: 24, gap: 18 }}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Stack.Screen options={glassHeaderOptions(routine?.name ?? t("Routine"))} />
      {loading ? <ActivityIndicator color={tokens.mutedForeground} /> : null}
      {error ? <Text style={{ color: tokens.destructive, fontSize: 15 }}>{error}</Text> : null}
      {routine ? (
        <>
          <View
            style={{
              borderRadius: 16,
              backgroundColor: native.fill,
              padding: 18,
            }}
          >
            <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>
              {routineStatusLine(routine)}
            </Text>
          </View>
          <RoutineTimingEditor
            key={routeKey}
            routine={routine}
            readOnly={readOnly}
            saving={saving}
            onSave={saveRoutine}
          />
          <View style={{ gap: 8 }}>
            <Text
              style={{ color: tokens.mutedForeground, fontSize: 13, textTransform: "uppercase" }}
            >
              {t("Prompt")}
            </Text>
            <Text
              selectable
              style={{
                color: tokens.foreground,
                fontSize: 15,
                lineHeight: 23,
                borderRadius: 16,
                backgroundColor: native.fill,
                padding: 18,
              }}
            >
              {routine.prompt}
            </Text>
          </View>
          {!readOnly && !memberGrant && modelsLoading ? (
            <ActivityIndicator color={tokens.mutedForeground} />
          ) : null}
          {!readOnly && !memberGrant && modelsError ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: tokens.destructive, fontSize: 15 }}>{modelsError}</Text>
              <NativeActionButton
                label={t("Retry")}
                disabled={modelsLoading}
                onPress={() => {
                  if (shownScope) void loadModels(shownScope);
                }}
              />
            </View>
          ) : null}
          {!readOnly && !memberGrant && modelsReady && !modelsLoading && !modelsError ? (
            <>
              <View style={{ backgroundColor: native.fill, borderRadius: 16 }}>
                <MenuPicker
                  label={t("Model")}
                  value={modelKey}
                  choices={[
                    { key: "", label: t("Bot model") },
                    ...(modelKey && !modelOptions.some((entry) => entry.key === modelKey)
                      ? [{ key: modelKey, label: selectedModel?.modelId ?? modelKey }]
                      : []),
                    ...modelOptions.map((entry) => ({ key: entry.key, label: entry.label })),
                  ]}
                  onChange={(key) => {
                    if (!shownScope || !current(shownScope) || saving) return;
                    setModelKey(key);
                    setModelRevision(
                      modelOptions.find((entry) => entry.key === key)?.connectionRevision,
                    );
                    setThinkingLevel("");
                  }}
                />
                {thinkingOptions.length ? (
                  <MenuPicker
                    label={t("Thinking")}
                    value={thinkingLevel}
                    choices={[
                      { key: "", label: t("Default") },
                      ...thinkingOptions.map((level) => ({
                        key: level,
                        label: thinkingLevelLabel(level, t),
                      })),
                    ]}
                    onChange={(level) => {
                      if (!shownScope || !current(shownScope) || saving) return;
                      setThinkingLevel(level);
                      setModelRevision(modelRevision ?? selectedCredential?.connectionRevision);
                    }}
                    divider
                  />
                ) : null}
              </View>
              <NativeActionButton
                label={saving ? t("Saving…") : t("Save model")}
                disabled={
                  saving ||
                  ((selectedModel?.provider ?? null) === routine.modelProvider &&
                    (selectedModel?.modelId ?? null) === routine.modelId &&
                    (selectedModel?.modelCredentialId ?? null) ===
                      (routine.modelCredentialId ?? null) &&
                    (thinkingLevel || null) === routine.thinkingLevel)
                }
                onPress={() => {
                  if (!modelsReady || modelsLoading || modelsError) return;
                  void saveRoutine({
                    modelProvider: selectedModel?.provider ?? null,
                    modelId: selectedModel?.modelId ?? null,
                    modelCredentialId: selectedModel?.modelCredentialId ?? null,
                    thinkingLevel: (thinkingLevel || null) as ThinkingLevel | null,
                    expectedRevision: selectedModel ? modelRevision : undefined,
                  });
                }}
              />
            </>
          ) : null}
          {!readOnly && shownScope?.verifiedSpaceId && routineId ? (
            <RoutineRunHistory
              memberGrant={memberGrant}
              key={routeKey}
              routineId={routineId}
              owner={shownScope}
              spaceId={shownScope.verifiedSpaceId}
              isCurrent={() => current(shownScope)}
            />
          ) : null}
          {origin !== "profile" && !readOnly ? (
            <NativeActionButton
              label={t("Open conversation")}
              onPress={() => {
                if (!shownScope || !current(shownScope)) return;
                router.push({
                  pathname: "/thread",
                  params: { botId: botId ?? "", name: botName ?? t("Bot") },
                });
              }}
            />
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}
