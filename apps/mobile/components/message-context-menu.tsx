import type { MenuAction } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import type { ColorSchemeName, GestureResponderEvent } from "react-native";
import { Platform, Pressable, View } from "react-native";
import type { MessageMenuEntry, MessageMenuSymbol } from "../lib/message-context-menu";

const symbols = {
  reply: "arrowshape.turn.up.left",
  copy: "doc.on.doc",
  page: "square.and.arrow.up",
  react: "face.smiling",
  quote: "text.quote",
  speak: "speaker.wave.2",
  select: "character.cursor.ibeam",
} as const satisfies Record<MessageMenuSymbol, Extract<NonNullable<MenuAction["image"]>, string>>;

export function MessageContextMenu({
  actions,
  children,
  colorScheme,
  maxWidth,
  stretch,
  onAction,
  onLongPress,
}: {
  actions: readonly MessageMenuEntry[];
  children: ReactNode;
  colorScheme: ColorSchemeName;
  maxWidth: number;
  stretch?: boolean;
  onAction: (id: string) => void;
  onLongPress?: (event: GestureResponderEvent) => void;
}) {
  if (actions.length === 0) return <>{children}</>;
  if (Platform.OS !== "ios") {
    return (
      <Pressable
        accessible={false}
        onLongPress={onLongPress}
        style={{ maxWidth: "100%", width: stretch ? "100%" : undefined, flexShrink: 1 }}
      >
        {children}
      </Pressable>
    );
  }
  return (
    <MenuView
      actions={actions.map(toMenuAction)}
      colorScheme={colorScheme}
      onPressAction={(event) => onAction(event.nativeEvent.event)}
      shouldOpenOnLongPress
      style={{ maxWidth: "100%", flexShrink: 1 }}
    >
      {/* The SwiftUI bridge measures its trigger without a horizontal constraint. */}
      <View style={{ maxWidth, width: stretch ? maxWidth : undefined, flexShrink: 1 }}>
        {children}
      </View>
    </MenuView>
  );
}

function toMenuAction(entry: MessageMenuEntry): MenuAction {
  return {
    id: entry.id,
    title: entry.title,
    image: entry.symbol ? symbols[entry.symbol] : undefined,
    displayInline: entry.displayInline,
    subactions: entry.subactions?.map(toMenuAction),
  };
}
