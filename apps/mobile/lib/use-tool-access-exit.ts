import { useNavigation } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useLayoutEffect, useRef } from "react";
import type { AlertButton } from "react-native";
import { Alert } from "react-native";
import { useI18n } from "./i18n";

// Closing the parent sheet, swiping and navigating back must resume the original action.
export function useToolAccessExit(
  dirty: boolean,
  canLeave: () => boolean,
  save?: (onSaved: () => void) => void,
) {
  const navigation = useNavigation();
  const { t } = useI18n();
  const prompt = useRef<symbol | null>(null);
  useLayoutEffect(
    () => () => {
      prompt.current = null;
    },
    [],
  );

  usePreventRemove(dirty, ({ data }) => {
    if (!canLeave() || prompt.current) return;
    const token = Symbol();
    prompt.current = token;
    const leave = () => navigation.dispatch(data.action);
    const choose = (action?: () => void) => () => {
      if (prompt.current !== token) return;
      prompt.current = null;
      if (canLeave()) action?.();
    };
    const buttons: AlertButton[] = [
      { text: save ? t("Keep editing") : t("Cancel"), style: "cancel", onPress: choose() },
      { text: t("Discard"), style: "destructive", onPress: choose(leave) },
    ];
    if (save) buttons.push({ text: t("Save"), onPress: choose(() => save(leave)) });
    Alert.alert(
      save ? t("Save changes to tool access?") : t("Discard changes?"),
      undefined,
      buttons,
    );
  });
}
