import { parseBotAvatarValue } from "@rakazo/contracts";
import { GAZE_BOT_COLORS, GAZE_SHAPE_KEYS, gazeShapeLabel, resolveGazeAvatar } from "@rakazo/core";
import { botDisplayColor } from "@rakazo/ui-tokens";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { BotAvatar } from "./bot-avatar";

export function BotAvatarFields({
  botId,
  color,
  setColor,
  pending,
}: {
  botId?: string;
  color: string;
  setColor: (color: string) => void;
  pending: boolean;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const parsedColor = parseBotAvatarValue(color);
  const avatarColor =
    parsedColor.kind === "color" || parsedColor.kind === "shape"
      ? parsedColor.color
      : GAZE_BOT_COLORS[0];
  const selectedShape =
    parsedColor.kind === "shape"
      ? parsedColor.shapeIndex
      : parsedColor.kind === "color" && botId
        ? resolveGazeAvatar(botId).shapeIndex
        : undefined;
  return (
    <>
      <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
        {t("Color")}
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 10, marginTop: 8 }}
        accessibilityRole="radiogroup"
      >
        {GAZE_BOT_COLORS.map((option, index) => (
          <Pressable
            key={option}
            accessibilityRole="radio"
            disabled={pending}
            accessibilityLabel={t("Color {number}", { number: index + 1 })}
            accessibilityState={{
              checked:
                (parsedColor.kind === "color" || parsedColor.kind === "shape") &&
                parsedColor.color.toUpperCase() === option,
            }}
            onPress={() =>
              setColor(
                parsedColor.kind === "shape"
                  ? `${option}::shape_${parsedColor.shapeIndex}`
                  : option,
              )
            }
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: botDisplayColor(option),
              borderWidth: 3,
              borderColor:
                (parsedColor.kind === "color" || parsedColor.kind === "shape") &&
                parsedColor.color.toUpperCase() === option
                  ? tokens.foreground
                  : "transparent",
            }}
          />
        ))}
      </ScrollView>
      {botId ? (
        <View
          accessibilityRole="radiogroup"
          style={{
            alignSelf: "center",
            flexDirection: "row",
            flexWrap: "wrap",
            width: 220,
            marginTop: 8,
          }}
        >
          {GAZE_SHAPE_KEYS.map((shape, index) => {
            const selected = selectedShape === index;
            const value = `${avatarColor}::shape_${index}`;
            return (
              <Pressable
                key={shape}
                accessibilityRole="radio"
                accessibilityLabel={gazeShapeLabel(shape)}
                accessibilityState={{ checked: selected }}
                disabled={pending}
                onPress={() => setColor(value)}
                style={{
                  width: 44,
                  height: 44,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 22,
                  borderWidth: 1,
                  borderColor: selected ? tokens.mutedForeground : "transparent",
                }}
              >
                <BotAvatar color={value} identity={botId} size={34} />
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </>
  );
}
