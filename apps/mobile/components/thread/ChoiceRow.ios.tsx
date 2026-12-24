import {
  Button,
  Divider,
  Host,
  HStack,
  Image,
  ProgressView,
  Spacer,
  Text,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  accessibilityLabel,
  accessibilityRemoveTraits,
  buttonStyle,
  contentShape,
  disabled as disable,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  multilineTextAlignment,
  padding,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native";
import type { ChoiceRowProps } from "./ChoiceRow";

export function ChoiceRow({ label, disabled, busy, selected, custom, onPress }: ChoiceRowProps) {
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const inactive = disabled || !!busy;
  const icon = custom
    ? "pencil"
    : selected === undefined
      ? "arrow.turn.up.left"
      : selected
        ? "checkmark.circle.fill"
        : "circle";
  return (
    <Host
      colorScheme={colorScheme}
      matchContents={{ vertical: true }}
      ignoreSafeArea="container"
      style={{ alignSelf: "stretch" }}
    >
      <VStack spacing={0}>
        <Divider />
        <Button
          onPress={inactive ? undefined : onPress}
          modifiers={[
            buttonStyle("plain"),
            disable(inactive),
            accessibilityLabel(label),
            ...(selected === undefined
              ? []
              : [
                  selected
                    ? accessibilityAddTraits(["isSelected"])
                    : accessibilityRemoveTraits(["isSelected"]),
                ]),
          ]}
        >
          <HStack
            spacing={10}
            modifiers={[
              padding({ vertical: 10 }),
              frame({ maxWidth: Infinity, minHeight: 46, alignment: "leading" }),
              contentShape(shapes.rectangle()),
            ]}
          >
            <Text
              modifiers={[
                font({ textStyle: "callout" }),
                foregroundStyle(custom ? tokens.mutedForeground : tokens.foreground),
                multilineTextAlignment("leading"),
                fixedSize({ horizontal: false, vertical: true }),
              ]}
            >
              {label}
            </Text>
            <Spacer />
            {busy ? (
              <ProgressView />
            ) : (
              <Image
                systemName={icon}
                modifiers={[
                  font({ size: selected === undefined ? 14 : 18, weight: "medium" }),
                  foregroundStyle(selected ? tokens.foreground : tokens.mutedForeground),
                ]}
              />
            )}
          </HStack>
        </Button>
      </VStack>
    </Host>
  );
}
