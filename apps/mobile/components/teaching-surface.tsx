import { mapTeachPointer } from "@rakazo/core";
import { useRef } from "react";
import type { GestureResponderEvent } from "react-native";
import { View } from "react-native";
import { useI18n } from "../lib/i18n";
import type { TeachingState } from "../lib/use-computer-teaching";

type Point = { x: number; y: number };
type Gesture = { start: Point; at: number; dragging: boolean; scrolling: boolean; moving: boolean };

// The viewer is read-only while recording. A touch must be applied exactly
// once, by the same RPC that records the input for the playbook.
export function TeachingSurface({
  input,
  width,
  height,
}: {
  input: TeachingState["input"];
  width: number;
  height: number;
}) {
  const { t } = useI18n();
  const rect = useRef({ left: 0, top: 0, width: 0, height: 0 });
  const gesture = useRef<Gesture | null>(null);
  function point({ nativeEvent: e }: GestureResponderEvent) {
    return { x: e.locationX, y: e.locationY };
  }
  function pointer(
    p: Point,
    type: "click" | "down" | "up" | "move",
    button: "left" | "right" = "left",
  ) {
    return input({
      kind: "pointer",
      payload: { ...mapTeachPointer(p.x, p.y, rect.current, { width, height }), type, button },
    });
  }
  function finish(event: GestureResponderEvent, cancelled = false) {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    const p = point(event);
    if (g.dragging) {
      void pointer(p, "move");
      void pointer(p, "up");
    } else if (!cancelled && !g.scrolling) {
      void pointer(p, "click", Date.now() - g.at > 550 ? "right" : "left");
    }
  }
  return (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={t("Computer screen")}
      onAccessibilityTap={() =>
        void pointer({ x: rect.current.width / 2, y: rect.current.height / 2 }, "click")
      }
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      onLayout={({ nativeEvent: { layout } }) => {
        rect.current = { left: 0, top: 0, width: layout.width, height: layout.height };
      }}
      onStartShouldSetResponder={() => true}
      onResponderGrant={(e) => {
        gesture.current = {
          start: point(e),
          at: Date.now(),
          dragging: false,
          scrolling: e.nativeEvent.touches.length > 1,
          moving: false,
        };
      }}
      onResponderMove={(e) => {
        const g = gesture.current;
        if (!g) return;
        const p = point(e);
        const dy = p.y - g.start.y;
        if (!g.dragging && (g.scrolling || e.nativeEvent.touches.length > 1)) {
          g.scrolling = true;
          if (Math.abs(dy) >= 24 && !g.moving) {
            g.start = p;
            g.moving = true;
            void input({
              kind: "scroll",
              payload: {
                direction: dy > 0 ? "up" : "down",
                amount: Math.min(20, Math.round(Math.abs(dy) / 24)),
              },
            })?.finally(() => {
              g.moving = false;
            });
          }
          return;
        }
        if (!g.dragging) {
          if (Math.hypot(p.x - g.start.x, dy) < 6) return;
          g.dragging = true;
          void pointer(g.start, "down");
        }
        // Bound intermediate motion to one outstanding request. Release always
        // sends the final location, including on a cancelled gesture.
        if (g.moving) return;
        g.moving = true;
        void pointer(p, "move")?.finally(() => {
          g.moving = false;
        });
      }}
      onResponderRelease={(e) => finish(e)}
      onResponderTerminate={(e) => finish(e, true)}
    />
  );
}
