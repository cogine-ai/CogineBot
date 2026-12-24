import type { ImageEdit } from "@rakazo/contracts";
import { imageMarkLayout } from "@rakazo/core";
import { StyleSheet } from "react-native";
import Svg, { Circle, G, Path, Text } from "react-native-svg";
import { mobileTokens } from "../lib/appearance";
import type { ImageSize } from "../lib/inline-image";

export function ImageEditMarks({
  marks,
  size,
  selected,
}: {
  marks: ImageEdit[];
  size: ImageSize;
  selected?: number;
}) {
  const tokens = mobileTokens();
  const layout = imageMarkLayout(marks, size);
  return (
    <Svg
      width={size.width}
      height={size.height}
      style={StyleSheet.absoluteFill}
      pointerEvents="none"
    >
      {layout.map(({ path }, i) => {
        if (!path) return null;
        const active = i === selected;
        return (
          <G key={i} fill="none" strokeLinejoin="round" strokeLinecap="round">
            <Path d={path} stroke={tokens.primaryForeground} strokeWidth={active ? 6 : 4.5} />
            <Path d={path} stroke={tokens.primary} strokeWidth={active ? 3 : 2} />
          </G>
        );
      })}
      {layout.map(({ x, y, radius }, i) => (
        <G key={i}>
          <Circle
            cx={x}
            cy={y}
            r={radius}
            fill={tokens.primary}
            stroke={tokens.primaryForeground}
            strokeWidth={1.6}
          />
          <Text
            x={x}
            y={y + 4}
            textAnchor="middle"
            fontSize={12}
            fontWeight="600"
            fill={tokens.primaryForeground}
          >
            {i + 1}
          </Text>
        </G>
      ))}
    </Svg>
  );
}
