import { BOT_AVATAR_SHAPE_COUNT, parseBotAvatarValue } from "@rakazo/contracts";
import { GAZE_BOT_COLORS as tokenColors, GAZE_INK_COLOR as tokenInk } from "@rakazo/ui-tokens";
import { describe, expect, it } from "vitest";
import {
  GAZE_BOT_COLORS,
  GAZE_INK_COLOR,
  GAZE_SHAPE_KEYS,
  GAZE_SHAPES,
  resolveGazeAvatar,
} from "./gaze-avatar.js";

describe("shared Gaze avatar geometry", () => {
  it("re-exports companion colors from the shared UI token source", () => {
    expect(GAZE_BOT_COLORS).toBe(tokenColors);
    expect(GAZE_INK_COLOR).toBe(tokenInk);
    expect(GAZE_BOT_COLORS).toHaveLength(8);
  });

  it("resolves every persisted shape to the same geometry on every surface", () => {
    expect(GAZE_SHAPE_KEYS).toHaveLength(BOT_AVATAR_SHAPE_COUNT);
    GAZE_SHAPE_KEYS.forEach((key, shapeIndex) => {
      const persisted = parseBotAvatarValue(`#62A8EC::shape_${shapeIndex}`);
      expect(persisted.kind).toBe("shape");
      if (persisted.kind !== "shape") return;
      const resolved = resolveGazeAvatar("bot-1", persisted.shapeIndex);
      expect(resolved.shapeKey).toBe(key);
      expect(resolved.shapePath).toBe(GAZE_SHAPES[key].path);
      expect(resolved.eyeTransform).toBe(GAZE_SHAPES[key].eyeTransform);
    });
  });

  it("keeps an identity's expression while changing shape and restoring its default", () => {
    const initial = resolveGazeAvatar("bot-1");
    for (let shapeIndex = 0; shapeIndex < GAZE_SHAPE_KEYS.length; shapeIndex++) {
      expect(resolveGazeAvatar("bot-1", shapeIndex).eyes).toEqual(initial.eyes);
    }
    expect(resolveGazeAvatar("bot-1")).toEqual(initial);
    const expressions = new Set(
      Array.from({ length: 60 }, (_, index) => resolveGazeAvatar(`bot-${index}`).eyesKey),
    );
    expect(expressions.size).toBe(4);
  });

  it("keeps automatic shape and expression assignments on the original eleven slots", () => {
    for (let index = 0; index < 100; index++) {
      const avatar = resolveGazeAvatar(`bot-${index}`);
      expect(avatar.shapeIndex).toBe(avatar.seed % 11);
      expect(avatar.eyesKey).toBe(
        ["beans", "dots", "happy", "tall"][Math.floor(avatar.seed / 11) % 4],
      );
    }
  });

  it("uses a safe identity default for invalid explicit indices", () => {
    const initial = resolveGazeAvatar("bot-1");
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveGazeAvatar("bot-1", invalid)).toEqual(initial);
    }
  });
});
