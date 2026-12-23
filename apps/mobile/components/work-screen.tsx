import type { ReactNode } from "react";
import { useRef } from "react";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text } from "react-native";
import { t, useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import { NativeActionButton } from "./native-action-button";

export function confirmAction(
  title: string,
  detail: string,
  action: () => void,
  destructive = false,
) {
  Alert.alert(title, detail, [
    { text: t("Cancel"), style: "cancel" },
    { text: title, style: destructive ? "destructive" : "default", onPress: action },
  ]);
}

export function WorkScreen({
  state,
  children,
  footer,
  followOutput = false,
}: {
  state: {
    error: string;
    valid: boolean;
    loading: boolean;
    refresh: () => void;
    busy: boolean;
    data: unknown;
  };
  children: ReactNode;
  footer?: ReactNode;
  followOutput?: boolean;
}) {
  const tokens = useMobileTokens();
  useI18n();
  const scroll = useRef<ScrollView>(null);
  const following = useRef(true);
  const viewportHeight = useRef(0);
  return (
    <>
      <ScrollView
        style={{ flex: 1, backgroundColor: native.groupedPage }}
        ref={scroll}
        onLayout={
          followOutput
            ? (event) => {
                viewportHeight.current = event.nativeEvent.layout.height;
              }
            : undefined
        }
        onScroll={
          followOutput
            ? ({ nativeEvent: e }) => {
                following.current =
                  e.contentSize.height - e.contentOffset.y - e.layoutMeasurement.height < 48;
              }
            : undefined
        }
        onContentSizeChange={
          followOutput
            ? (_, height) => {
                // Short transcripts already fit. Scrolling to zero hides the native top inset.
                if (
                  following.current &&
                  viewportHeight.current > 0 &&
                  height > viewportHeight.current
                )
                  scroll.current?.scrollToEnd({ animated: false });
              }
            : undefined
        }
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={!footer}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, paddingBottom: 38, gap: 18 }}
        refreshControl={
          <RefreshControl
            enabled={state.valid && !state.busy}
            refreshing={state.loading && !!state.data}
            onRefresh={state.refresh}
          />
        }
      >
        {state.error ? (
          <>
            <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
              {state.error}
            </Text>
            {state.valid ? <NativeActionButton label={t("Retry")} onPress={state.refresh} /> : null}
          </>
        ) : !state.data ? (
          <ActivityIndicator />
        ) : (
          children
        )}
      </ScrollView>
      {state.data && !state.error ? footer : null}
    </>
  );
}
