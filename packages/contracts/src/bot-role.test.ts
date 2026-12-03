import { describe, expect, it } from "vitest";
import { BOT_ROLES, BotRoleSchema, BotSchema, CreateBotInput, UpdateBotInput } from "./index.js";

const bot = {
  id: "bot-1",
  spaceId: "space-1",
  name: "Ada",
  title: "",
  description: "",
  instructions: "",
  color: "ink",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "thread-1",
  preview: "",
  status: "idle",
  computerMode: "team",
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  webhookConfigured: false,
  spawnKey: null,
};

describe("bot role", () => {
  it("is one of general, product, coding or testing", () => {
    expect(BOT_ROLES).toEqual(["general", "product", "coding", "testing"]);
    for (const role of BOT_ROLES) expect(BotRoleSchema.parse(role)).toBe(role);
    expect(BotRoleSchema.safeParse("admin").success).toBe(false);
    expect(BotRoleSchema.safeParse("").success).toBe(false);
  });

  it("reads as general when a Bot carries none", () => {
    expect(BotSchema.parse(bot).role).toBe("general");
    expect(BotSchema.parse({ ...bot, role: "testing" }).role).toBe("testing");
    expect(BotSchema.safeParse({ ...bot, role: "owner" }).success).toBe(false);
  });

  it("defaults to general on creation and accepts a chosen role", () => {
    expect(CreateBotInput.parse({ name: "Ada" }).role).toBe("general");
    expect(CreateBotInput.parse({ name: "Ada", role: "coding" }).role).toBe("coding");
    expect(CreateBotInput.safeParse({ name: "Ada", role: "owner" }).success).toBe(false);
  });

  it("changes only when an update names it", () => {
    expect(UpdateBotInput.parse({ botId: "bot-1" }).role).toBeUndefined();
    expect(UpdateBotInput.parse({ botId: "bot-1", role: "testing" }).role).toBe("testing");
    expect(UpdateBotInput.safeParse({ botId: "bot-1", role: "owner" }).success).toBe(false);
  });
});
