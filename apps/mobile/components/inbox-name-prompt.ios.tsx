import { useEffect, useRef } from "react";
import { Alert } from "react-native";
import { t } from "../lib/i18n";
import { errorText } from "../lib/user-error";
import type { InboxNamePromptProps } from "./inbox-name-prompt";

export function InboxNamePrompt(props: InboxNamePromptProps) {
  const latest = useRef(props);
  latest.current = props;
  const { title, initialName = "" } = props;
  useEffect(() => {
    let active = true;
    function prompt(value: string, message?: string) {
      if (!active) return;
      Alert.prompt(
        title,
        message,
        [
          {
            text: t("Cancel"),
            style: "cancel",
            onPress: () => {
              if (active) latest.current.onClose();
            },
          },
          {
            text: initialName ? t("Save") : t("Create"),
            onPress: (name?: string) => {
              if (!active) return;
              const trimmed = name?.trim() ?? "";
              const validationError = latest.current.validate(trimmed, latest.current.initialName);
              if (validationError) {
                prompt(name ?? "", validationError);
                return;
              }
              void latest.current
                .onSave(trimmed)
                .then(() => {
                  if (active) latest.current.onClose();
                })
                .catch((cause: unknown) => {
                  prompt(name ?? "", errorText(cause, latest.current.saveError));
                });
            },
          },
        ],
        "plain-text",
        value,
      );
    }
    prompt(initialName);
    return () => {
      active = false;
    };
  }, [title, initialName]);
  return null;
}
