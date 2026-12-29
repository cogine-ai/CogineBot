import type { LinkFavicons } from "@rakazo/chat-ui/native";
import {
  LinkFaviconsContext,
  MarkdownLinkPromptProvider,
  MermaidDiagramContext,
  RemoteImagesContext,
} from "@rakazo/chat-ui/native";
import { DarkTheme, Stack, ThemeProvider } from "expo-router";
import * as ScreenOrientation from "expo-screen-orientation";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BillingRecovery } from "../components/billing-recovery";
import { CallCard } from "../components/CallCard";
import { ComputerUpdateProgress } from "../components/computer-update-progress";
import { floatingHeaderOptions, glassHeaderOptions } from "../components/glass-title";
import { MermaidDiagram } from "../components/mermaid-diagram";
import { MessageMenuHost } from "../components/message-action-menu";
import { NativeSymbol } from "../components/native-symbol";
import { VoicePlayerBar } from "../components/voice-player-bar";
import {
  currentApiBase,
  loadApiBase,
  loadSessionToken,
  selectedSpaceId,
  subscribeApiBase,
  subscribeSessionRejected,
} from "../lib/api";
import { loadAppearancePreference, mobileTokens } from "../lib/appearance";
import { replaceWithSignIn } from "../lib/auth-routing";
import { loadAvatarStyle } from "../lib/avatar-style";
import { clearAbandonedDocumentExport } from "../lib/document-export";
import { bootstrapI18n, useI18n } from "../lib/i18n";
import type { ImagePreview } from "../lib/image-preview";
import { ImagePreviewContext } from "../lib/image-preview";
import { loadLinkFavicon } from "../lib/link-favicons";
import {
  configureForegroundNotifications,
  resumeLiveNotifications,
} from "../lib/live-notifications";
import { native, useMobileTokens, useResolvedAppearance } from "../lib/native";
import { useNotificationResponses } from "../lib/open-notification";
import {
  getCachedRemoteImagesEnabled,
  loadRemoteImagesPreference,
  subscribeRemoteImages,
} from "../lib/remote-images-preference";
import { loadResponseStreamingPreference } from "../lib/response-streaming";
import { clearSavedChats } from "../lib/saved-chats";
import { registerSessionDiskCache } from "../lib/session";
import { loadToolActivityPreference } from "../lib/tool-activity-preference";
import { startUnsentSends } from "../lib/unsent-sends";

configureForegroundNotifications();
registerSessionDiskCache(clearSavedChats);
clearAbandonedDocumentExport();
registerSessionDiskCache(clearAbandonedDocumentExport);
// Keep the splash up until the saved appearance applies, so the first frame isn't in the OS scheme.
void SplashScreen.preventAutoHideAsync().catch(() => undefined);

function LinkGlobe() {
  const tokens = useMobileTokens();
  return (
    <NativeSymbol ios="globe" android="globe-outline" size={16} color={tokens.mutedForeground} />
  );
}

function ChatContentProviders({
  loadRemoteImages,
  children,
}: {
  loadRemoteImages: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const imagePreview = useRef<ImagePreview | null>(null);
  const endpoint = useSyncExternalStore(subscribeApiBase, currentApiBase, currentApiBase);
  const linkFavicons = useMemo<LinkFavicons>(
    () => ({ endpoint, load: (origin) => loadLinkFavicon(origin, endpoint), globe: <LinkGlobe /> }),
    [endpoint],
  );
  return (
    <MarkdownLinkPromptProvider
      appOrigin={endpoint}
      copy={{ title: t("Open external link?"), cancel: t("Cancel"), open: t("Open") }}
    >
      <RemoteImagesContext.Provider value={loadRemoteImages}>
        <LinkFaviconsContext.Provider value={linkFavicons}>
          <MermaidDiagramContext.Provider value={MermaidDiagram}>
            <ImagePreviewContext.Provider value={imagePreview}>
              {children}
            </ImagePreviewContext.Provider>
          </MermaidDiagramContext.Provider>
        </LinkFaviconsContext.Provider>
      </RemoteImagesContext.Provider>
    </MarkdownLinkPromptProvider>
  );
}

export default function Layout() {
  useEffect(() => {
    // The app is portrait-only; the computer screen unlocks rotation while it is open.
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(
      () => undefined,
    );
  }, []);
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const [ready, setReady] = useState(false);
  useNotificationResponses(ready);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const resolved = useResolvedAppearance();
  const loadRemoteImages = useSyncExternalStore(
    subscribeRemoteImages,
    getCachedRemoteImagesEnabled,
    () => false,
  );
  const navigationTheme = useMemo(() => {
    const tokens = mobileTokens();
    return {
      ...DarkTheme,
      dark: resolved === "dark",
      colors: {
        ...DarkTheme.colors,
        background: tokens.background,
        card: tokens.background,
        text: tokens.foreground,
        border: tokens.border,
        primary: tokens.primary,
        notification: tokens.foreground,
      },
    };
  }, [resolved]);

  useEffect(() => {
    if (appearanceReady && ready) void SplashScreen.hideAsync().catch(() => undefined);
  }, [appearanceReady, ready]);

  useEffect(() => {
    if (!ready) return;
    // A session revoked or expired on the server ends here, from whichever screen noticed it.
    return subscribeSessionRejected(() => replaceWithSignIn());
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    return startUnsentSends();
  }, [ready]);

  useEffect(() => {
    void Promise.all([
      Promise.all([
        loadApiBase(),
        loadAppearancePreference().finally(() => setAppearanceReady(true)),
        loadResponseStreamingPreference(),
        loadRemoteImagesPreference(),
        loadToolActivityPreference(),
        loadAvatarStyle(),
      ])
        .then(async () =>
          resumeLiveNotifications(
            currentApiBase(),
            await loadSessionToken(),
            selectedSpaceId() ?? "",
          ),
        )
        .catch(() => undefined),
      bootstrapI18n(),
    ]).finally(() => setReady(true));
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        {ready ? (
          <ChatContentProviders loadRemoteImages={loadRemoteImages}>
            <ThemeProvider value={navigationTheme}>
              <StatusBar style={resolved === "light" ? "dark" : "light"} />
              <View style={{ flex: 1 }}>
                <Stack
                  screenOptions={{
                    headerStyle: { backgroundColor: navigationTheme.colors.background },
                    ...floatingHeaderOptions(),
                    headerTintColor: navigationTheme.colors.text,
                    headerShadowVisible: false,
                    headerBackButtonDisplayMode: "minimal",
                    contentStyle: { backgroundColor: String(native.page) },
                  }}
                >
                  <Stack.Screen name="index" options={{ headerShown: false, title: "CogineBot" }} />
                  <Stack.Screen
                    name="search"
                    options={{
                      headerShown: false,
                      presentation: Platform.OS === "ios" ? "formSheet" : "card",
                      sheetAllowedDetents: [1],
                      sheetGrabberVisible: false,
                      sheetExpandsWhenScrolledToEdge: false,
                    }}
                  />
                  <Stack.Screen name="sign-in" options={{ headerShown: false }} />
                  <Stack.Screen
                    name="(settings)"
                    options={{
                      headerShown: false,
                      // One stack of settings pages in a sheet over the screen that opened it.
                      // Android keeps pushed pages: it has no nested stack inside a formSheet.
                      presentation: Platform.OS === "ios" ? "formSheet" : "card",
                      sheetAllowedDetents: [0.95],
                      sheetGrabberVisible: false,
                      sheetExpandsWhenScrolledToEdge: false,
                      contentStyle: { backgroundColor: native.groupedPage },
                    }}
                  />
                  <Stack.Screen
                    name="server"
                    options={{
                      title: t("Server"),
                      presentation: "formSheet",
                      sheetAllowedDetents: [0.6, 1],
                      sheetGrabberVisible: true,
                    }}
                  />
                  <Stack.Screen
                    name="new"
                    options={{
                      title: t("New bot"),
                      presentation: "modal",
                      gestureEnabled: true,
                      headerBackVisible: false,
                    }}
                  />
                  <Stack.Screen
                    name="new-group"
                    options={{
                      title: t("New group"),
                      presentation: "modal",
                      gestureEnabled: true,
                    }}
                  />
                  <Stack.Screen
                    name="new-space"
                    options={{
                      title: t("New space"),
                      presentation: "modal",
                      gestureEnabled: true,
                      headerBackVisible: false,
                    }}
                  />
                  <Stack.Screen name="artifacts" options={glassHeaderOptions(t("Artifacts"))} />
                  <Stack.Screen name="artifact" options={{ title: t("Artifact") }} />
                  <Stack.Screen name="pages" options={glassHeaderOptions(t("Pages"))} />
                  <Stack.Screen
                    name="page"
                    options={{ headerShown: false, presentation: "fullScreenModal" }}
                  />
                  <Stack.Screen
                    name="page-share"
                    options={{
                      headerShown: false,
                      presentation: "formSheet",
                      sheetAllowedDetents: [0.6, 1],
                      sheetGrabberVisible: true,
                      contentStyle: { backgroundColor: native.groupedPage },
                    }}
                  />
                  <Stack.Screen name="group-thread" options={{ title: t("Group") }} />
                  <Stack.Screen
                    name="group-settings"
                    options={glassHeaderOptions(t("Group settings"))}
                  />
                  <Stack.Screen
                    name="bot-settings"
                    options={glassHeaderOptions(t("Chat settings"))}
                  />
                  <Stack.Screen name="bot-profile" options={glassHeaderOptions(t("Profile"))} />
                  <Stack.Screen
                    name="peer-chat"
                    options={glassHeaderOptions(t("Collaboration chat"))}
                  />
                  <Stack.Screen name="workbench" options={glassHeaderOptions(t("Bot workbench"))} />
                  <Stack.Screen
                    name="collaboration-today"
                    options={glassHeaderOptions(t("Today’s collaboration"))}
                  />
                  <Stack.Screen name="on-hand" options={glassHeaderOptions(t("On hand"))} />
                  <Stack.Screen name="holding" options={glassHeaderOptions(t("Task details"))} />
                  <Stack.Screen name="t3-session" options={glassHeaderOptions(t("T3 session"))} />
                  <Stack.Screen name="board" options={glassHeaderOptions(t("Task board"))} />
                  <Stack.Screen name="ticket" options={glassHeaderOptions(t("Ticket"))} />
                  <Stack.Screen name="thread" options={{ title: t("Thread") }} />
                  <Stack.Screen name="routine" options={glassHeaderOptions(t("Routine"))} />
                  <Stack.Screen
                    name="routine-edit"
                    options={{
                      title: t("Routine"),
                      presentation: "modal",
                      headerBackVisible: false,
                    }}
                  />
                  <Stack.Screen name="computer" options={{ title: t("Computer") }} />
                  <Stack.Screen
                    name="computer-activity"
                    options={{ title: t("Computer activity") }}
                  />
                  <Stack.Screen
                    name="taught-skill"
                    options={glassHeaderOptions(t("Taught skill"))}
                  />
                  <Stack.Screen
                    name="image"
                    options={{
                      headerShown: false,
                      presentation: "fullScreenModal",
                      animation: "fade",
                    }}
                  />
                </Stack>
                <VoicePlayerBar style={{ marginTop: 8, marginBottom: insets.bottom + 8 }} />
              </View>
              <ComputerUpdateProgress />
              <CallCard />
              <BillingRecovery />

              <MessageMenuHost />
            </ThemeProvider>
          </ChatContentProviders>
        ) : (
          <View style={{ flex: 1, backgroundColor: String(native.page) }} />
        )}
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
