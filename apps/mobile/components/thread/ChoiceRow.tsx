import Ionicons from "@react-native-vector-icons/ionicons";
import { ActivityIndicator, Pressable, StyleSheet, Text } from "react-native";
import { useMobileTokens } from "../../lib/native";
import { actionAccessibilityState } from "../../lib/native-controls";

export type ChoiceRowProps = {
  label: string;
  disabled: boolean;
  busy?: boolean;
  selected?: boolean;
  custom?: boolean;
  onPress: () => void;
};

export function ChoiceRow({ label, disabled, busy, selected, custom, onPress }: ChoiceRowProps) {
  const tokens = useMobileTokens();
  const inactive = disabled || !!busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={actionAccessibilityState(inactive, selected)}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        minHeight: 48,
        paddingVertical: 10,
        gap: 12,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: tokens.border,
        opacity: pressed || (inactive && !busy) ? 0.5 : 1,
      })}
    >
      <Text
        style={{
          flex: 1,
          fontSize: 16,
          color: custom ? tokens.mutedForeground : tokens.foreground,
        }}
      >
        {label}
      </Text>
      {busy ? (
        <ActivityIndicator size="small" color={tokens.foreground} />
      ) : (
        <Ionicons
          name={
            custom
              ? "pencil-outline"
              : selected === undefined
                ? "return-up-back-outline"
                : selected
                  ? "checkmark-circle"
                  : "ellipse-outline"
          }
          size={selected === undefined ? 16 : 20}
          color={selected ? tokens.foreground : tokens.mutedForeground}
        />
      )}
    </Pressable>
  );
}
