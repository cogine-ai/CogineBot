import type { ColorValue } from "react-native";
import { Text, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { NativeSymbol } from "./native-symbol";

export function PeerPrivacyLabel({ color }: { color: ColorValue }) {
  const { t } = useI18n();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: "100%" }}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <NativeSymbol ios="lock.fill" android="lock-closed" size={12} color={color} />
      </View>
      <Text style={{ color, fontSize: 13, fontWeight: "500", flexShrink: 1 }}>
        {t("peer.confidential")}
      </Text>
    </View>
  );
}
