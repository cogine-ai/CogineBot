import type { HoldingActivity, ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { projectRunTimeline } from "./run-timeline.js";

function message(id: string, time: string, role: "bot" | "user", runId?: string) {
  const row: ThreadMessage = {
    id,
    role,
    runId,
    threadId: "thread",
    seq: 0,
    createdAt: `2026-04-12T${time}:00Z`,
    blocks: [{ kind: "text", text: id }],
  };
  return { kind: "message" as const, message: row };
}

describe("Bot run timeline", () => {
  it("keeps an internal gap within the run from adding a separator before its first message", () => {
    const rows = projectRunTimeline(
      [
        message("owner", "10:00", "user"),
        message("opening", "10:01", "bot", "run"),
        message("answer", "10:25", "bot", "run"),
      ],
      new Map(),
      true,
    );
    expect(rows.map(({ separatorAt }) => separatorAt)).toEqual([
      "2026-04-12T10:00:00Z",
      undefined,
      undefined,
    ]);
    expect(rows.map(({ groupStart }) => groupStart)).toEqual([true, true, false]);
  });

  it("keeps a run failure after an earlier owner follow-up without adding a separator", () => {
    const failed: HoldingActivity = {
      id: "run",
      runId: "run",
      kind: "run",
      status: "failed",
      at: "2026-04-12T13:20:00Z",
    };
    const sent = message("send", "13:01", "bot", "run");
    sent.message.blocks = [
      { kind: "bot_message_sent", toBotId: "peer", toBotName: "Peer", text: "Check this" },
    ];
    const rows = projectRunTimeline(
      [sent, message("follow-up", "13:10", "user")],
      new Map([["run", failed]]),
      true,
    );
    expect(rows.map((row) => (row.kind === "message" ? row.message.id : row.kind))).toEqual([
      "send",
      "follow-up",
      "failure",
    ]);
    expect(rows[2]).toMatchObject({ runId: "run", groupStart: false, separatorAt: undefined });
  });
});
