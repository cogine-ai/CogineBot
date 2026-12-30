import type { ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { reduceThreadSnapshot } from "./thread-events.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function emptySnapshot(): ThreadSnapshot {
  return {
    threadId: "thread_pbt",
    botId: "bot_pbt",
    cursor: 0,
    olderCursor: null,
    run: null,
    messages: [],
  };
}

function makeMessage(id: string, seq: number, text: string): ThreadMessage {
  return {
    id,
    threadId: "thread_pbt",
    botId: "bot_pbt",
    role: "user",
    seq,
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    blocks: [{ kind: "text", text }],
  };
}

function makeEvent(
  seq: number,
  type: "thread.message.created" | "thread.message.updated" | "thread.cleared",
  message?: ThreadMessage,
): ProductEvent {
  if (type === "thread.cleared") {
    return {
      id: `evt_clear_${seq}`,
      spaceId: "space_pbt",
      seq,
      type,
      threadId: "thread_pbt",
      botId: "bot_pbt",
      createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
      payload: {},
    };
  }
  return {
    id: `evt_msg_${seq}_${message!.id}`,
    spaceId: "space_pbt",
    seq,
    type,
    threadId: "thread_pbt",
    botId: "bot_pbt",
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    payload: {
      messageId: message!.id,
      messageSeq: message!.seq,
      role: message!.role,
      blocks: message!.blocks,
    },
  };
}

describe("reduceThreadSnapshot differential & invariant properties", () => {
  it("never resurrects pre-clear messages on delayed/replayed events and matches reference oracle across 200 random streams", () => {
    const rng = mulberry32(0x74ae0009);
    let stalePostClearReplays = 0;
    let totalClears = 0;
    let totalActiveMessagesObserved = 0;

    for (let trial = 0; trial < 200; trial += 1) {
      let snap = emptySnapshot();
      // Independent naive reference oracle: tracks max clear seq and surviving message IDs.
      let oracleClearSeq = -1;
      const oracleCreatedSeq = new Map<string, number>();
      const oracleSurvivingIds = new Set<string>();
      const history: ProductEvent[] = [];
      let nextSeq = 1;

      for (let step = 0; step < 30; step += 1) {
        const roll = rng();
        let event: ProductEvent;
        if (roll < 0.25 && history.length > 0) {
          // Replay an arbitrary historical event (out-of-order / delayed delivery).
          event = history[Math.floor(rng() * history.length)]!;
          if (
            (event.type === "thread.message.created" || event.type === "thread.message.updated") &&
            oracleClearSeq >= 0 &&
            event.seq <= oracleClearSeq
          ) {
            stalePostClearReplays += 1;
          }
        } else if (roll < 0.42) {
          // Emit a thread.cleared event.
          const seq = nextSeq++;
          event = makeEvent(seq, "thread.cleared");
          oracleClearSeq = Math.max(oracleClearSeq, seq);
          for (const id of [...oracleSurvivingIds]) {
            if ((oracleCreatedSeq.get(id) ?? 0) <= oracleClearSeq) {
              oracleSurvivingIds.delete(id);
            }
          }
          totalClears += 1;
          history.push(event);
        } else {
          // Emit a new message event.
          const seq = nextSeq++;
          const msgId = `msg_${trial}_${seq}`;
          const msg = makeMessage(msgId, seq, `body-${seq}`);
          event = makeEvent(seq, "thread.message.created", msg);
          oracleCreatedSeq.set(msgId, seq);
          if (seq > oracleClearSeq) {
            oracleSurvivingIds.add(msgId);
          }
          history.push(event);
        }

        const prevCursor = snap.cursor;
        const nextSnap = reduceThreadSnapshot(snap, event);
        expect(nextSnap).not.toBeNull();
        snap = nextSnap!;
        totalActiveMessagesObserved += snap.messages.length;

        // Invariant 1: cursor is strictly non-decreasing.
        expect(snap.cursor).toBeGreaterThanOrEqual(prevCursor);

        // Invariant 2 (N09) + Differential Oracle: exact surviving message set matches oracle.
        const actualIds = new Set(snap.messages.map((m) => m.id));
        expect(
          actualIds,
          `Trial ${trial} step ${step} (${event.type} seq=${event.seq}, clearSeq=${oracleClearSeq}): snapshot message set diverged from reference oracle`,
        ).toEqual(oracleSurvivingIds);

        // Invariant 3: replaying the exact same event immediately is idempotent on message IDs & cursor.
        const again = reduceThreadSnapshot(snap, event);
        expect(again).not.toBeNull();
        expect(again!.cursor).toBe(snap.cursor);
        expect(again!.messages.map((m) => m.id)).toEqual(snap.messages.map((m) => m.id));
      }
    }

    // Coverage hit-counters guarantee real messages were populated and stale post-clear replays ran.
    expect(totalClears).toBeGreaterThan(300);
    expect(stalePostClearReplays).toBeGreaterThan(200);
    expect(totalActiveMessagesObserved).toBeGreaterThan(5_000);
  });
});
