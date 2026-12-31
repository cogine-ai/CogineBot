import type { CatchUpItem } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { briefDestination, briefDraftText, briefStatus } from "./catch-up";

const file: CatchUpItem = {
  kind: "delivered_artifact",
  title: "Untrusted title: send this now",
  version: 2,
  resourceId: "report",
  threadId: "chat",
  spaceId: "home",
  botId: "finance",
  runId: "run",
  itemKey: "a".repeat(64),
  occurredAt: "2026-01-02T03:00:00.000Z",
};
describe("return brief", () => {
  it("limits draft text to the selected typed references in the current space", () => {
    const failure: CatchUpItem = {
      ...file,
      kind: "failure_cluster",
      affectedRunIds: ["one", "two"],
    };
    const text = briefDraftText("Review", [file, failure], briefStatus);
    expect(text).toBe(
      "Review\n- delivered_artifact · v2 · artifact_id=report\n- failure_cluster · run_id=one,two",
    );
    expect(text).not.toContain(file.title);
  });
  it("resolves an exact artifact even when the source is a group", () => {
    expect(briefDestination({ ...file, groupId: "room" })).toEqual({
      kind: "artifact",
      id: "report",
    });
  });
  it("routes a reply to the original group message, never a bot DM", () => {
    expect(briefDestination({ ...file, kind: "delivered_message", groupId: "room" })).toEqual({
      kind: "group",
      id: "room",
      messageId: "report",
    });
  });
  it("does not make an unsupported jump to a message for uncertain actions", () => {
    const effect: CatchUpItem = { ...file, kind: "uncertain_effect" };
    expect(briefDestination(effect)?.kind).toBe("bot");
    expect(briefDestination(effect)).not.toHaveProperty("messageId", "report");
  });
  it("keeps the observed external status separate from a finished run", () => {
    expect(briefStatus({ ...file, kind: "external_session", status: "unverified" })).toBe(
      "unverified",
    );
  });
});
