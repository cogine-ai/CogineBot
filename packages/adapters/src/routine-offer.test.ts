import { cronFromPreset, routineOfferPreset } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { prepareRoutineOffer, ROUTINE_OFFER_NOTE, routineOfferEligible } from "./routine-offer.js";

const request = {
  privateOwnerChat: true,
  trigger: "user",
  scopedTask: false,
  hasOutsideMessages: false,
  resuming: false,
  sourceBlocks: [{ kind: "text", text: "Compile the weekly orders report" }],
};
const draft = {
  name: "Orders",
  prompt: "Summarize the previous week's completed orders in this chat.",
  frequency: "weekly" as const,
  time: "09:00",
};

describe("optional routine suggestions", () => {
  it("allows a fresh owner request with text, never a continuation or a shared execution", () => {
    expect(routineOfferEligible(request)).toBe(true);
    for (const override of [
      { privateOwnerChat: false },
      { trigger: "routine" },
      { trigger: "follow_up" },
      { trigger: "bot_message" },
      { scopedTask: true },
      { hasOutsideMessages: true },
      { resuming: true },
      { sourceBlocks: [] },
      { sourceBlocks: [{ kind: "text", text: " " }] },
      { sourceBlocks: [...request.sourceBlocks, { kind: "file" }] },
      {
        sourceBlocks: [{ kind: "text", text: "Draft a report", subagentReply: { agentId: "one" } }],
      },
    ])
      expect(routineOfferEligible({ ...request, ...override })).toBe(false);
  });
  it("offers a separate read-only tool only when scheduling is available", () => {
    const selected = (
      enabled: boolean,
      disabledBuiltinTools: string[] = [],
      groupId: string | null = null,
    ) =>
      selectBuiltinToolsForRun({
        trigger: "user",
        groupId,
        historyRetrievalEnabled: false,
        graphicalToolsAllowed: false,
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        routineOfferEnabled: enabled,
        disabledBuiltinTools,
      }).find((t) => t.name === "suggest_routine");
    expect(selected(false)).toBeUndefined();
    expect(selected(true)).toMatchObject({ readOnly: true });
    expect(selected(true, ["schedule_create"])).toBeUndefined();
    expect(selected(true, ["suggest_routine"])).toBeUndefined();
    expect(selected(true, [], "group")).toBeUndefined();
    expect(ROUTINE_OFFER_NOTE).toContain("suggest_routine");
  });
  it("uses the editor's recurring presets and refuses unsafe or malformed suggestions", () => {
    const offer = prepareRoutineOffer(draft, []);
    expect(offer).toEqual(draft);
    expect(cronFromPreset(routineOfferPreset(draft))).toBe("0 9 * * 1");
    expect(
      cronFromPreset(routineOfferPreset({ ...draft, frequency: "weekdays", time: "17:45" })),
    ).toBe("45 17 * * 1-5");
    expect(
      cronFromPreset(routineOfferPreset({ ...draft, frequency: "daily", time: "00:00" })),
    ).toBe("0 0 * * *");
    for (const patch of [
      { time: "24:00" },
      { time: "9:60" },
      { frequency: "once" },
      { prompt: " " },
      { name: " " },
      { cron: "* * * * *" },
      { active: true },
      { name: "x".repeat(81) },
    ]) {
      expect(prepareRoutineOffer({ ...draft, ...patch }, [])).toBeUndefined();
    }
    expect(prepareRoutineOffer(draft, ["completed orders"])).toBeUndefined();
  });
  it("keeps valid Unicode and skips drafts that cannot be written to JSONB", () => {
    expect(prepareRoutineOffer({ ...draft, name: "Orders 📦" }, [])?.name).toBe("Orders 📦");
    for (const bad of ["a\0b", "\uD800", "\uDC00"]) {
      for (const field of ["name", "prompt"]) {
        expect(prepareRoutineOffer({ ...draft, [field]: bad }, [])).toBeUndefined();
      }
    }
  });
});
