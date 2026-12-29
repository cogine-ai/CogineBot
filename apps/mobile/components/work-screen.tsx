import { useHeaderHeight } from "expo-router/react-navigation";
import type { ReactNode, RefObject } from "react";
import { useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t, useI18n } from "../lib/i18n";
import { native, useMobileTokens } from "../lib/native";
import { iosAtLeast } from "../lib/native-controls";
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
  composer,
  followOutput = false,
  anchorFrom,
}: {
  state: {
    error: string;
    valid: boolean;
    refreshing: boolean;
    refresh: () => void;
    busy: boolean;
    data: unknown;
  };
  children: ReactNode;
  composer?: {
    placeholder: string;
    maxLength: number;
    value: string;
    onChangeText: (value: string) => void;
    onSend: () => void;
  };
  followOutput?: boolean | RefObject<boolean>;
  anchorFrom?: number;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const scroll = useRef<ScrollView>(null);
  const autoFollow = useRef(true);
  const following = typeof followOutput === "boolean" ? autoFollow : followOutput;
  const viewportHeight = useRef(0);
  // Let the native header and buttons finish measuring before anchoring the reader.
  const [hasScrolled, setHasScrolled] = useState(false);
  const list = (
    <ScrollView
      style={{ flex: 1, backgroundColor: native.groupedPage }}
      ref={scroll}
      onScrollBeginDrag={anchorFrom !== undefined ? () => setHasScrolled(true) : undefined}
      maintainVisibleContentPosition={
        hasScrolled && anchorFrom !== undefined ? { minIndexForVisible: anchorFrom } : undefined
      }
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
      automaticallyAdjustKeyboardInsets={!composer}
      // Keep the native header's negative offset when iOS adjusts for the keyboard.
      scrollToOverflowEnabled={!composer}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, paddingBottom: 38, gap: 18 }}
      refreshControl={
        <RefreshControl
          enabled={state.valid && !state.busy}
          refreshing={state.refreshing && !!state.data}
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
  );
  if (!composer) return list;
  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior="padding"
      // Only the transparent iOS header lets content start at the top of the screen.
      keyboardVerticalOffset={iosAtLeast(26) ? 0 : headerHeight}
    >
      {list}
      {state.data && !state.error ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 14,
            gap: 12,
            paddingTop: 10,
            paddingBottom: Math.max(10, insets.bottom),
            backgroundColor: native.groupedCell,
          }}
        >
          <TextInput
            editable={!state.busy}
            multiline
            maxLength={composer.maxLength}
            placeholder={composer.placeholder}
            accessibilityLabel={composer.placeholder}
            style={{
              flex: 1,
              fontSize: 16,
              padding: 10,
              maxHeight: 120,
              minHeight: 44,
              color: native.label,
              backgroundColor: native.fill,
              borderRadius: 16,
            }}
            value={composer.value}
            onChangeText={composer.onChangeText}
          />
          <NativeActionButton
            label={t("Send")}
            prominence="plain"
            style={{ alignSelf: "center" }}
            disabled={!composer.value.trim()}
            busy={state.busy}
            onPress={composer.onSend}
          />
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}
