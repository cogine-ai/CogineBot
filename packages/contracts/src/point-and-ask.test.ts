import { describe, expect, it } from "vitest";
import { ATTACHMENT_MAX_BASE64_LENGTH } from "./attachments.js";
import { appContract } from "./rpc.js";

const valid = {
  botId: "bot",
  threadId: "private-thread",
  question: "  Why is this total different?  ",
  contentBase64: "iVBORw0KGgo=",
  clientNonce: "attempt-1",
};

describe("screen question contract", () => {
  it("binds a crop and a nonempty question to one bot and its exact chat", () => {
    const schema = appContract.threads.askAboutScreen["~orpc"].inputSchema!;
    expect(schema.parse(valid)).toEqual({ ...valid, question: valid.question.trim() });
    for (const extra of [
      { question: "  " },
      { contentBase64: "" },
      { threadId: "" },
      { botId: "" },
      { clientNonce: "" },
      { groupId: "room" },
      { memberGrant: "grant" },
      { mentions: ["different"] },
      { artifactIds: ["file"] },
      { imageHandling: "file" },
      { contentBase64: "A".repeat(ATTACHMENT_MAX_BASE64_LENGTH + 1) },
    ])
      expect(schema.safeParse({ ...valid, ...extra }).success).toBe(false);
  });
});
