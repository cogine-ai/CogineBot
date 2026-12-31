import type { ModelCatalogEntry, ModelCredential, Routine, ThinkingLevel } from "@rakazo/contracts";
import { isRoutineFailurePaused } from "@rakazo/core";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, ScrollView, Text, View } from "react-native";
import { glassHeaderOptions } from "../components/glass-title";
import { NativeActionButton } from "../components/native-action-button";
import {
  RoutineModelFields,
  routineModelChoice,
  routineModelPatch,
} from "../components/routine-model-fields";
import { RoutineRunHistory } from "../components/routine-run-history";
import type { RoutineTimingPatch } from "../components/routine-timing-editor";
import { RoutineTimingEditor } from "../components/routine-timing-editor";
import { SettingsGroup, SettingsRow } from "../components/settings-group";
import { trailingHeaderOptions } from "../components/sheet-header";
import type { ApiRequestContext } from "../lib/api";
import { rpc } from "../lib/api";
import { newClientNonce } from "../lib/client-nonce";
import { useI18n } from "../lib/i18n";
import type { MobileScope } from "../lib/mobile-scope";
import {
  captureMobileScope,
  isMobileScopeCurrent,
  mobileScopeKey,
  subscribeMobileScope,
} from "../lib/mobile-scope";
import { native, useMobileTokens } from "../lib/native";
import { routineStatusLine } from "../lib/routine";
import { spaceRequestContext } from "../lib/space-request-context";
import { errorText, memberAccessDenied } from "../lib/user-error";

type RoutineScope = MobileScope & {
  generation: number;
  owner: { key: string; spaceId?: string; testNonce?: string };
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
  const routeOwner = useRef<RoutineScope["owner"]>({ key: routeKey });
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
  const [model, setModel] = useState(() => routineModelChoice());
  const [pendingWrite, setPendingWrite] = useState<"model" | "action" | null>(null);
  const saving = pendingWrite !== null;
  const modelPatch = routineModelPatch(model);
  const changedModel =
    routine &&
    (modelPatch.modelProvider !== routine.modelProvider ||
      modelPatch.modelId !== routine.modelId ||
      modelPatch.modelCredentialId !== (routine.modelCredentialId ?? null) ||
      modelPatch.thinkingLevel !== routine.thinkingLevel);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const editing = useRef<RoutineScope | null>(null);
  const [timingScope, setTimingScope] = useState<RoutineScope | null>(null);

  useFocusEffect(
    useCallback(() => {
      const previous = editing.current;
      editing.current = null;
      if (previous && previous === scopeRef.current && isMobileScopeCurrent(previous)) {
        setRefreshVersion((n) => n + 1);
      }
    }, []),
  );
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
        initialContext ?? (await spaceRequestContext(scope, eligible, scope.owner.spaceId));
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
    setModel(routineModelChoice());
    if (!botId || !routineId) {
      setError(t("Routine link is incomplete"));
      setLoading(false);
    } else {
      setLoading(true);
      void (async () => {
        const requestContext = await spaceRequestContext(
          scope,
          () => current(scope),
          scope.owner.spaceId,
        );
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
          scope.owner.spaceId = requestContext.headers["x-rakazo-space-id"];
          setRoutine(match);
          setModel(routineModelChoice(match));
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
  }, [botId, routineId, readOnly, scopeKey, memberGrant, refreshVersion]);

  const shownScope = scopeRef.current;
  function clearPrivateRoutine(error: unknown) {
    if (!shownScope || !current(shownScope)) return;
    // Invalidate pending saves before dropping the details and their history.
    scopeRef.current = null;
    setRoutine(null);
    setPendingWrite(null);
    setError(errorText(error, t("This routine no longer exists")));
  }

  async function saveRoutine(
    patch:
      | "testRun"
      | "remove"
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
    setPendingWrite(typeof patch === "object" && "modelProvider" in patch ? "model" : "action");
    setError(null);
    try {
      const context = await spaceRequestContext(scope, eligible, scope.owner.spaceId);
      if (!eligible()) return false;
      const requestContext = { ...context, isCurrent: eligible };
      if (patch === "remove") {
        const removed = await rpc<{ ok: true }>(
          "routines/remove",
          { routineId: routine.id, ...(memberGrant && { memberGrant }) },
          { requestContext },
        );
        if (!removed?.ok) throw new Error(t("Could not save"));
        if (eligible()) router.back();
        return true;
      }
      if (patch === "testRun") {
        // Keep the nonce across a detail refresh if the previous response was lost.
        scope.owner.testNonce ??= newClientNonce();
        const receipt = await rpc<{ runId: string }>(
          "routines/testRun",
          {
            routineId: routine.id,
            ...(memberGrant && { memberGrant }),
            clientNonce: scope.owner.testNonce,
          },
          { requestContext },
        );
        if (!receipt?.runId) throw new Error(t("Could not save"));
        if (eligible()) {
          scope.owner.testNonce = undefined;
          setHistoryVersion((n) => n + 1);
          Alert.alert(t("Run queued"));
        }
        return true;
      }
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
      if (saved?.id !== routine.id || saved.botId !== routine.botId)
        throw new Error(t("Could not save"));
      setRoutine(saved);
      return true;
    } catch (err) {
      if (eligible()) {
        if (memberGrant && memberAccessDenied(err)) clearPrivateRoutine(err);
        else setError(errorText(err, t("Could not save")));
      }
      return false;
    } finally {
      saveInFlight.current = false;
      if (scopeRef.current) setPendingWrite(null);
    }
  }

  function edit() {
    if (
      !shownScope?.owner.spaceId ||
      timingScope === shownScope ||
      !current(shownScope) ||
      !routine ||
      readOnly ||
      saveInFlight.current
    )
      return;
    editing.current = shownScope;
    router.push({
      pathname: "/routine-edit",
      params: {
        botId: routine.botId,
        routineId: routine.id,
        spaceId: shownScope.owner.spaceId,
        ...(memberGrant && { memberGrant }),
      },
    });
  }

  function confirm(action: "testRun" | "remove") {
    if (!routine || readOnly || !shownScope || !current(shownScope) || saveInFlight.current) return;
    const removing = action === "remove";
    Alert.alert(removing ? t("Delete routine?") : t("Run now?"), routine.name, [
      { text: t("Cancel"), style: "cancel" },
      {
        text: removing ? t("Delete") : t("Run now"),
        style: removing ? "destructive" : "default",
        onPress: () => void saveRoutine(action),
      },
    ]);
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      contentContainerStyle={{ padding: 16, gap: 18 }}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Stack.Screen
        options={{
          ...glassHeaderOptions(routine?.name ?? t("Routine")),
          ...(!readOnly && routine
            ? trailingHeaderOptions(t("Edit"), edit, saving || timingScope === shownScope)
            : {}),
        }}
      />
      {loading ? <ActivityIndicator color={tokens.mutedForeground} /> : null}
      {error ? <Text style={{ color: tokens.destructive, fontSize: 15 }}>{error}</Text> : null}
      {routine ? (
        <>
          <Text
            style={{
              color: isRoutineFailurePaused(routine) ? tokens.warning : native.secondaryLabel,
              fontSize: 15,
              paddingHorizontal: 16,
            }}
          >
            {routineStatusLine(routine)}
          </Text>
          {isRoutineFailurePaused(routine) ? (
            <Text
              style={{
                color: tokens.warning,
                fontSize: 14,
                lineHeight: 20,
                paddingHorizontal: 16,
              }}
            >
              {t(
                "Paused automatically after repeated failures. Check Run history or model settings, then turn Active back on to resume.",
              )}
            </Text>
          ) : null}
          <RoutineTimingEditor
            key={routeKey}
            routine={routine}
            readOnly={readOnly}
            saving={saving}
            onSave={saveRoutine}
            onEditingChange={(active) => {
              if (shownScope && current(shownScope)) setTimingScope(active ? shownScope : null);
            }}
          />
          <SettingsGroup label={t("Instructions")}>
            <Text
              selectable
              style={{
                color: tokens.foreground,
                fontSize: 15,
                lineHeight: 23,
                borderRadius: 16,
                backgroundColor: native.groupedCell,
                padding: 16,
              }}
            >
              {routine.prompt}
            </Text>
          </SettingsGroup>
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
              <RoutineModelFields
                credentials={credentials}
                catalog={catalog}
                value={model}
                disabled={saving}
                onChange={(choice) => {
                  if (shownScope && current(shownScope) && !saveInFlight.current) setModel(choice);
                }}
              />
              {changedModel || pendingWrite === "model" ? (
                <NativeActionButton
                  label={saving ? t("Saving…") : t("Save model")}
                  disabled={saving}
                  onPress={() => {
                    if (modelsReady && !modelsLoading && !modelsError) void saveRoutine(modelPatch);
                  }}
                />
              ) : null}
            </>
          ) : null}
          {!readOnly && shownScope?.owner.spaceId && routineId ? (
            <RoutineRunHistory
              memberGrant={memberGrant}
              onAccessDenied={memberGrant ? clearPrivateRoutine : undefined}
              key={JSON.stringify([routeKey, historyVersion])}
              routineId={routineId}
              owner={shownScope}
              spaceId={shownScope.owner.spaceId}
              isCurrent={() => current(shownScope)}
            />
          ) : null}
          {!readOnly ? (
            <SettingsGroup>
              <SettingsRow
                accessibilityRole="button"
                title={t("Run now")}
                disabled={saving}
                onPress={() => confirm("testRun")}
              />
              <SettingsRow
                accessibilityRole="button"
                title={t("Delete routine")}
                destructive
                disabled={saving}
                onPress={() => confirm("remove")}
              />
            </SettingsGroup>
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
