import type { PageDetail, PageHistory } from "@rakazo/contracts";
import { canOfferPageRoutine } from "@rakazo/contracts";
import { tokensForAppearance } from "@rakazo/ui-tokens";
import { uuid } from "expo-modules-core";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ActivityIndicator, Alert, AppState, Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeActionButton } from "../components/native-action-button";
import { SavedAnnotations, usePageAnnotations } from "../components/pages/page-annotations";
import { PageFrame } from "../components/pages/page-frame";
import { PageLoadFailure } from "../components/pages/page-load-failure";
import { currentApiBase } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { HEADER_CONTROL_SIZE } from "../lib/native-controls";
import { canExportPagePdf, exportPagePdf } from "../lib/page-pdf";
import { pageDocument } from "../lib/page-runtime";
import {
  getLatestPage,
  getPageHistory,
  getPageReplyChat,
  getPageVersion,
  offerPageReply,
  offerPageShareView,
  pageReadFailure,
  pageScopeKey,
  previewPageRoutine,
  restorePageVersion,
  runPageRoutine,
  subscribePageSaves,
  subscribePageScope,
} from "../lib/pages";

type Loaded =
  | { status: "loading"; scope: string }
  | { status: "error"; error: unknown; scope: string }
  | {
      status: "ready";
      page: PageDetail;
      document: string;
      drawKey: symbol;
      chat: Awaited<ReturnType<typeof getPageReplyChat>>;
      scope: string;
    };

/** A private page full screen, with a native close button. */
export default function PageScreen() {
  const { pageId, share } = useLocalSearchParams<{ pageId: string; share?: string }>();
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { t, locale } = useI18n();
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  // Pages paint the web palette's background; the screen around them matches it.
  const pageBackground = tokensForAppearance(theme).background;
  const scope = useSyncExternalStore(subscribePageScope, pageScopeKey, pageScopeKey);
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);
  const pendingSave = useRef(false);
  const [selection, setSelection] = useState<{
    scope: string;
    pageId: string;
    version: number;
    head: PageHistory["head"];
  }>();
  const preview = selection?.scope === scope && selection.pageId === pageId ? selection : undefined;
  const [historyBusy, setHistoryBusy] = useState(false);
  const documentKey = JSON.stringify([scope, pageId, theme, locale, attempt, preview?.version]);
  const [state, setLoaded] = useState<Loaded>({ status: "loading", scope: documentKey });
  const loaded: Loaded =
    state.scope === documentKey ? state : { status: "loading", scope: documentKey };
  const currentPage = useRef<Loaded | null>(null);
  const annotations = usePageAnnotations(JSON.stringify([scope, pageId]));
  const drawnPage = useRef<symbol | null>(null);
  const routineRequest = useRef<symbol | null>(null);
  const [drawn, setDrawn] = useState<symbol | null>(null);
  const pdfView = useRef<View>(null);
  const [printable, setPrintable] = useState<symbol | null>(null);
  const pdfRequest = useRef<symbol | null>(null);
  const [exporting, setExporting] = useState(false);
  const cancelPdfExport = useCallback(() => {
    if (!pdfRequest.current) return;
    pdfRequest.current = null;
    setExporting(false);
  }, []);
  const autoShared = useRef<string | null>(null);
  const openSharing = useCallback(
    (view: Extract<Loaded, { status: "ready" }>) => {
      if (
        drawnPage.current !== view.drawKey ||
        scope !== pageScopeKey() ||
        !navigation.isFocused() ||
        AppState.currentState !== "active"
      )
        return;
      const viewId = uuid.v4();
      offerPageShareView(viewId, view.page);
      router.push({ pathname: "/page-share", params: { pageId: view.page.id, viewId } });
      autoShared.current = view.page.id;
    },
    [navigation, router, scope],
  );
  useEffect(() => {
    if (
      preview ||
      share !== "1" ||
      autoShared.current === pageId ||
      loaded.status !== "ready" ||
      drawn !== loaded.drawKey
    )
      return;
    const tryOpen = () => {
      if (autoShared.current !== pageId) openSharing(loaded);
    };
    tryOpen();
    if (autoShared.current === pageId) return;
    const stopFocus = navigation.addListener("focus", tryOpen);
    const state = AppState.addEventListener("change", tryOpen);
    return () => {
      stopFocus();
      state.remove();
    };
  }, [share, loaded, drawn, pageId, navigation, openSharing, preview]);
  useLayoutEffect(() => {
    currentPage.current = loaded;
    return () => {
      currentPage.current = null;
      cancelPdfExport();
      drawnPage.current = null;
      routineRequest.current = null;
      pendingSave.current = false;
    };
  }, [loaded, cancelPdfExport]);
  // iOS keeps the native glass button as it is; Android's bordered button becomes a card circle.
  const round =
    Platform.OS === "ios" ? undefined : [styles.round, { backgroundColor: tokens.card }];

  useEffect(() => {
    let active = true;
    const previous = currentPage.current;
    if (previous?.status !== "ready" || previous.scope !== documentKey)
      setLoaded({ status: "loading", scope: documentKey });
    if (typeof pageId !== "string" || !pageId) {
      setLoaded({ status: "error", error: { code: "NOT_FOUND" }, scope: documentKey });
      return;
    }
    const apiBase = currentApiBase();
    void (
      preview ? getPageVersion(pageId, preview.version) : getLatestPage(pageId, { refresh: true })
    )
      .then(async (page) => {
        if (!active || scope !== pageScopeKey()) return;
        if (
          previous?.status === "ready" &&
          previous.scope === documentKey &&
          previous.chat &&
          previous.page.version === page.version &&
          previous.page.title === page.title
        )
          return;
        const chatRead = preview ? null : getPageReplyChat(page).catch(() => null);
        const document = await pageDocument(
          apiBase,
          page.code,
          theme,
          t("This page couldn't be shown."),
          { reply: false, lang: locale },
        );
        if (!active || scope !== pageScopeKey()) return;
        setLoaded({
          status: "ready",
          page,
          document,
          drawKey: Symbol(),
          chat: null,
          scope: documentKey,
        });
        const chat = await chatRead;
        if (!chat || !active || scope !== pageScopeKey()) return;
        const interactive = await pageDocument(
          apiBase,
          page.code,
          theme,
          t("This page couldn't be shown."),
          {
            reply: true,
            runRoutine: canOfferPageRoutine(page),
            lang: locale,
            citeLabel: t("Annotate"),
          },
        ).catch(() => null);
        if (!interactive || !active || scope !== pageScopeKey()) return;
        setLoaded((previous) =>
          previous.status === "ready" && previous.scope === documentKey
            ? {
                status: "ready",
                page,
                document: interactive,
                drawKey: Symbol(),
                chat,
                scope: documentKey,
              }
            : previous,
        );
      })
      .catch((error: unknown) => {
        if (active && scope === pageScopeKey())
          setLoaded({ status: "error", error, scope: documentKey });
      });
    return () => {
      active = false;
    };
  }, [pageId, theme, locale, t, attempt, scope, documentKey, revision, preview]);

  useEffect(
    () =>
      subscribePageSaves((botId) => {
        const current = currentPage.current;
        if (
          scope !== pageScopeKey() ||
          current?.status !== "ready" ||
          current.page.botId !== botId ||
          !canOfferPageRoutine(current.page)
        )
          return;
        if (routineRequest.current) pendingSave.current = true;
        else setRevision((n) => n + 1);
      }),
    [scope],
  );

  const currentView = () =>
    loaded.status === "ready" &&
    currentPage.current === loaded &&
    drawnPage.current === loaded.drawKey &&
    scope === pageScopeKey() &&
    navigation.isFocused() &&
    AppState.currentState === "active";

  async function exportPdf() {
    if (
      loaded.status !== "ready" ||
      printable !== loaded.drawKey ||
      preview ||
      !currentView() ||
      pdfRequest.current
    )
      return;
    const request = Symbol();
    pdfRequest.current = request;
    setExporting(true);
    const current = () => pdfRequest.current === request && currentView();
    const cancel = () => {
      if (pdfRequest.current === request) cancelPdfExport();
    };
    const blur = navigation.addListener("blur", cancel);
    const state = AppState.addEventListener("change", (next) => {
      if (next !== "active") cancel();
    });
    try {
      await exportPagePdf(pdfView.current, loaded.page.title, current);
    } catch {
      if (current()) Alert.alert(t("Could not export PDF"));
    } finally {
      blur();
      state.remove();
      cancel();
    }
  }

  async function history(before?: number) {
    if (!currentView() || preview) return;
    setHistoryBusy(true);
    try {
      const { items, head, nextCursor } = await getPageHistory(pageId, before, currentView);
      const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
      const actions = items.map((item) => ({
        text: `v${item.version} · ${date.format(new Date(item.createdAt))} · ${item.title}`,
        onPress: () => setSelection({ scope, pageId, version: item.version, head }),
      }));
      if (nextCursor) actions.push({ text: t("More"), onPress: () => void history(nextCursor) });
      presentMessageActionSheet({
        title: t("Version history"),
        actions,
        cancel: t("Cancel"),
        more: t("More"),
        colorScheme: theme,
        isCurrent: currentView,
      });
    } catch {
      if (currentView()) Alert.alert(t("Could not load version history."));
    } finally {
      setHistoryBusy(false);
    }
  }

  function confirmRestore() {
    if (!preview || !currentView()) return;
    Alert.alert(
      t("Restore this version?"),
      preview.head.sharedByLink
        ? t("Anyone with the link will see this version.")
        : t("The current version will stay in history."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Restore"),
          onPress: async () => {
            if (!currentView()) return;
            setHistoryBusy(true);
            try {
              await restorePageVersion(
                { pageId, version: preview.version, expected: preview.head },
                currentView,
              );
              if (currentView()) setSelection(undefined);
            } catch (error) {
              if (!currentView()) return;
              if ((error as { code?: string })?.code === "CONFLICT") {
                setSelection(undefined);
                Alert.alert(t("The page changed. Reopen version history."));
              } else Alert.alert(t("Could not restore this version. Try again."));
            } finally {
              setHistoryBusy(false);
            }
          },
        },
      ],
    );
  }

  function offerReply(text: string) {
    if (scope !== pageScopeKey() || loaded.status !== "ready" || !loaded.chat) return;
    const { chat, page } = loaded;
    offerPageReply(chat.pathname, chat.threadKey, {
      text: annotations.append(text, page.id),
      page: { id: page.id, title: page.title },
    });
    openChat(chat);
  }

  function openChat(chat: NonNullable<Awaited<ReturnType<typeof getPageReplyChat>>>) {
    const state = navigation.getState();
    const below = state?.routes[state.index - 1];
    const params = below?.params as Record<string, unknown> | undefined;
    if (
      `/${below?.name}` === chat.pathname &&
      params?.[chat.key] === chat.threadKey &&
      params.readOnly !== "1"
    ) {
      router.back();
    } else {
      router.replace({ pathname: chat.pathname, params: { [chat.key]: chat.threadKey } });
    }
  }

  async function offerRoutine(routineId: string) {
    if (loaded.status !== "ready" || !loaded.chat || routineRequest.current) return;
    const { page, chat, drawKey } = loaded;
    const current = () =>
      currentPage.current === loaded &&
      drawnPage.current === drawKey &&
      scope === pageScopeKey() &&
      navigation.isFocused() &&
      AppState.currentState === "active";
    if (!current() || !canOfferPageRoutine(page)) return;
    const request = Symbol();
    routineRequest.current = request;
    const release = () => {
      if (routineRequest.current !== request) return;
      routineRequest.current = null;
      if (pendingSave.current) {
        pendingSave.current = false;
        if (scope === pageScopeKey()) setRevision((n) => n + 1);
      }
    };
    const failed = (error: unknown) => {
      release();
      if (!current()) return;
      const stale =
        pageReadFailure(error) === "deleted" || (error as { code?: string })?.code === "CONFLICT";
      Alert.alert(
        stale ? t("This routine changed or is no longer available.") : t("Could not run routine"),
      );
    };
    const input = { pageId: page.id, version: page.version, routineId };
    try {
      const { name, botName, prompt, revision } = await previewPageRoutine(input, current);
      if (!current()) return release();
      Alert.alert(
        `${name} · ${botName}`,
        prompt,
        [
          { text: t("Cancel"), style: "cancel", onPress: release },
          {
            text: t("Run once"),
            onPress: async () => {
              if (!current() || routineRequest.current !== request) return release();
              try {
                await runPageRoutine({ ...input, revision }, current);
                if (!current()) return release();
                Alert.alert(
                  t("Routine queued"),
                  name,
                  [
                    { text: t("Done"), style: "cancel", onPress: release },
                    {
                      text: t("View chat"),
                      onPress: () => {
                        if (current()) openChat(chat);
                        release();
                      },
                    },
                  ],
                  { onDismiss: release },
                );
              } catch (error) {
                failed(error);
              }
            },
          },
        ],
        { cancelable: true, onDismiss: release },
      );
    } catch (error) {
      failed(error);
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: pageBackground }]}>
      {loaded.status === "ready" ? (
        <View
          ref={pdfView}
          collapsable={false}
          style={[styles.screen, { paddingTop: insets.top + HEADER_CONTROL_SIZE }]}
        >
          <PageFrame
            document={loaded.document}
            documentKey={JSON.stringify([
              documentKey,
              loaded.page.id,
              loaded.page.version,
              loaded.chat,
            ])}
            background={pageBackground}
            interactive
            isCurrent={() => currentPage.current === loaded && scope === pageScopeKey()}
            onPrintReadyChange={(ready) => {
              if (currentPage.current !== loaded || scope !== pageScopeKey()) return;
              if (!ready) cancelPdfExport();
              setPrintable(ready ? loaded.drawKey : null);
            }}
            onDrawnChange={(ready) => {
              if (currentPage.current !== loaded || scope !== pageScopeKey()) return;
              if (!ready) cancelPdfExport();
              const next = ready ? loaded.drawKey : null;
              drawnPage.current = next;
              setDrawn(next);
            }}
            onError={() => {
              if (currentPage.current === loaded && scope === pageScopeKey()) {
                drawnPage.current = null;
                setLoaded({
                  status: "error",
                  error: new Error("Page viewer unavailable"),
                  scope: documentKey,
                });
              }
            }}
            onReply={loaded.chat ? offerReply : undefined}
            onCite={
              loaded.chat
                ? (selection) => {
                    if (
                      currentPage.current === loaded &&
                      drawnPage.current === loaded.drawKey &&
                      scope === pageScopeKey()
                    )
                      annotations.select(loaded.page, selection);
                  }
                : undefined
            }
            onRoutine={loaded.chat && canOfferPageRoutine(loaded.page) ? offerRoutine : undefined}
          />
          {loaded.chat ? annotations.panel(() => offerReply(""), currentView) : null}
        </View>
      ) : loaded.status === "error" ? (
        <View style={styles.center}>
          <PageLoadFailure
            error={loaded.error}
            fallback={t("Could not load this page.")}
            gone={t("This page isn't available")}
            onRetry={() => setAttempt((count) => count + 1)}
          />
        </View>
      ) : (
        <View style={styles.center}>
          <ActivityIndicator color={tokens.mutedForeground} />
        </View>
      )}
      <View pointerEvents="box-none" style={[styles.controls, { top: insets.top + 6 }]}>
        <View style={styles.actions}>
          <NativeActionButton
            accessibilityLabel={preview ? t("Back") : t("Close")}
            icon={{
              ios: preview ? "chevron.left" : "xmark",
              android: preview ? "arrow-back" : "close",
              size: 20,
            }}
            prominence="secondary"
            style={round}
            onPress={() =>
              preview
                ? setSelection(undefined)
                : router.canGoBack()
                  ? router.back()
                  : router.replace("/")
            }
          />
          {loaded.status === "ready" && drawn === loaded.drawKey && (
            <SavedAnnotations
              key={JSON.stringify([scope, pageId, loaded.page.version])}
              pageId={loaded.page.id}
              version={loaded.page.version}
              current={currentView}
              style={round}
            />
          )}
        </View>
        {loaded.status === "ready" && drawn === loaded.drawKey ? (
          preview ? (
            <NativeActionButton
              label={t("Restore")}
              fill={false}
              busy={historyBusy}
              onPress={confirmRestore}
            />
          ) : (
            <View style={styles.actions}>
              {loaded.page.currentVersion > 1 && (
                <NativeActionButton
                  accessibilityLabel={t("Version history")}
                  icon={{ ios: "clock.arrow.circlepath", android: "time-outline", size: 20 }}
                  prominence="secondary"
                  busy={historyBusy}
                  style={round}
                  onPress={() => void history()}
                />
              )}
              {canExportPagePdf() && printable === loaded.drawKey ? (
                <NativeActionButton
                  accessibilityLabel={t("Export PDF")}
                  icon={{ ios: "arrow.down.doc", android: "download-outline", size: 20 }}
                  prominence="secondary"
                  style={round}
                  busy={exporting}
                  onPress={() => void exportPdf()}
                />
              ) : null}
              <NativeActionButton
                accessibilityLabel={t("Share")}
                icon={{ ios: "square.and.arrow.up", android: "share-outline", size: 20 }}
                prominence="secondary"
                style={round}
                onPress={() => openSharing(loaded)}
              />
            </View>
          )
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  actions: { flexDirection: "row", gap: 8 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  controls: {
    position: "absolute",
    left: 12,
    right: 12,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  round: {
    width: HEADER_CONTROL_SIZE,
    minHeight: HEADER_CONTROL_SIZE,
    borderRadius: HEADER_CONTROL_SIZE / 2,
    paddingHorizontal: 0,
    paddingVertical: 0,
  },
});
