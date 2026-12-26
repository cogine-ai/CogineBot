import { describe, expect, it } from "vitest";
import { webhookFilterChange, webhookFilterDraft } from "./webhook-filter.js";

describe("webhook condition drafts", () => {
  it("preserves a saved rule on an unrelated edit and explicitly removes it on request", () => {
    const saved = {
      keywords: ["ready", "paid"],
      fields: [{ path: "items.0.状态", value: "active" }],
    };
    const draft = webhookFilterDraft(saved);
    expect(webhookFilterChange(draft, saved)).toEqual({ success: true, data: undefined });
    expect(webhookFilterChange(null, saved)).toEqual({ success: true, data: null });
    expect(webhookFilterChange({ keywords: "  paid，ready, yes ", fields: [] })).toEqual({
      success: true,
      data: { keywords: ["paid", "ready", "yes"], fields: [] },
    });
  });
  it.each([
    { keywords: "", fields: [] },
    { keywords: "ok", fields: [{ path: "item..status", value: "ok" }] },
    { keywords: "ok", fields: [{ path: "item.status", value: " " }] },
    { keywords: "a,b,c,d,e,f,g,h,i", fields: [] },
    { keywords: "ok", fields: Array(9).fill({ path: "event", value: "sent" }) },
  ])("rejects incomplete or oversized conditions %j", (draft) => {
    expect(webhookFilterChange(draft).success).toBe(false);
  });
});
