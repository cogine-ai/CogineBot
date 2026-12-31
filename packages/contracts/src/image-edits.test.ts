import { describe, expect, it } from "vitest";
import { appContract, ImageEditsSchema, MessageBlock } from "./index.js";

const point = { x: 0, y: 1000 };
const pin = { kind: "pin", points: [point], note: "Fix icon" };
const input = {
  botId: "bot",
  clientNonce: "once",
  replyToMessageId: "photo",
  imageHandling: "confirm",
  imageEdit: { artifactId: "file", marks: [pin] },
};

describe("image edit replies", () => {
  it("keeps the original image and its marks together across RPC and message parsing", () => {
    expect(appContract.threads.send["~orpc"].inputSchema!.parse(input)).toEqual(input);
    const block = {
      kind: "image",
      name: "picture.png",
      mimeType: "image/png",
      artifactId: "file",
      imageEdits: [pin],
    };
    expect(MessageBlock.parse(block)).toEqual(block);
  });
  it.each([
    { clientNonce: undefined },
    { replyToMessageId: undefined },
    { imageHandling: "file" },
    { text: "other" },
    { artifactIds: ["second"] },
    { memberGrant: "other" },
    { mentions: ["other"] },
  ])("rejects ambiguous edit sends with %j", (change) => {
    expect(
      appContract.threads.send["~orpc"].inputSchema!.safeParse({ ...input, ...change }).success,
    ).toBe(false);
  });
  it.each(
    [
      [],
      Array(9).fill(pin),
      [{ ...pin, note: " " }],
      [{ ...pin, note: "a".repeat(241) }],
      [{ ...pin, points: [point, point] }],
      [{ ...pin, points: [{ x: 1001, y: 2 }] }],
      [{ ...pin, points: [{ x: -1, y: 0 }] }],
      [{ ...pin, points: [{ x: 0.2, y: 0 }] }],
      [{ ...pin, kind: "box", points: [point, { x: 7, y: 1000 }] }],
      [{ ...pin, kind: "stroke", points: [point, point] }],
      [{ ...pin, kind: "stroke", points: [...Array(128).fill(point), { x: 7, y: 5 }] }],
    ].map((marks) => ({ marks })),
  )("rejects out-of-bounds or empty markup (#$#)", ({ marks }) => {
    expect(ImageEditsSchema.safeParse(marks).success).toBe(false);
  });
});
