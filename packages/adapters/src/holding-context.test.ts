import { describe, expect, it } from "vitest";
import type { HoldingContextItem } from "./holding-context.js";
import { formatHoldingContext, sortHoldingsByUrgency } from "./holding-context.js";

describe("holding context formatting and urgency truncation", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  function item(
    overrides: Partial<HoldingContextItem> & { id: string; title: string },
  ): HoldingContextItem {
    return {
      status: "open",
      notes: "",
      kind: "held",
      nextWakeAt: null,
      wakeNote: "",
      attentionAt: null,
      planRequired: true,
      updatedAt: now,
      watches: [],
      ...overrides,
    };
  }

  it("sorts stuck, missing-next, earliest-due, and parked items in urgency order", () => {
    const parked = item({
      id: "parked-1",
      title: "Parked note",
      status: "parked",
      updatedAt: new Date("2026-12-06T11:59:00.000Z"),
    });
    const later = item({
      id: "later-1",
      title: "Due later",
      nextWakeAt: new Date("2026-12-06T14:00:00.000Z"),
    });
    const sooner = item({
      id: "sooner-1",
      title: "Due sooner",
      nextWakeAt: new Date("2026-12-06T12:15:00.000Z"),
    });
    const missing = item({
      id: "missing-1",
      title: "Missing next",
      planRequired: true,
    });
    const stuck = item({
      id: "stuck-1",
      title: "Stuck item",
      attentionAt: new Date("2026-12-06T11:00:00.000Z"),
    });

    const ordered = sortHoldingsByUrgency([parked, later, missing, sooner, stuck]);
    expect(ordered.map((entry) => entry.id)).toEqual([
      "stuck-1",
      "missing-1",
      "sooner-1",
      "later-1",
      "parked-1",
    ]);
  });

  it("renders current time, waits, missing-next count, and escapes untrusted data", () => {
    const text = formatHoldingContext(
      [
        item({
          id: "h-1",
          title: "Watch <script>",
          nextWakeAt: new Date("2026-12-06T12:20:00.000Z"),
          wakeNote: "check <ci>",
          watches: [
            {
              kind: "github_pr",
              target: "github.com/acme/demo#42",
              events: ["checks_completed"],
              deliver: "now",
              active: true,
            },
          ],
        }),
        item({
          id: "h-2",
          title: "Unplanned item",
          planRequired: true,
        }),
        item({
          id: "h-legacy",
          title: "Legacy scratchpad",
          planRequired: false,
        }),
      ],
      { now, timeZone: "Asia/Shanghai" },
    );

    expect(text).toBeDefined();
    expect(text).toContain("Current time: 2026-12-06T12:00:00.000Z (Asia/Shanghai)");
    expect(text).toContain("Open items with no next wake: 1.");
    expect(text).toContain("Watch &lt;script&gt;");
    expect(text).toContain("waits: PR github.com/acme/demo#42");
    expect(text).toContain("next 2026-12-06T12:20:00.000Z (note: check &lt;ci&gt;)");
    expect(text).toContain("Unplanned item — no next wake set");
  });

  it("truncates to maxBytes while preserving highest-urgency items first", () => {
    const many = [
      item({
        id: "stuck",
        title: "CRITICAL STUCK",
        attentionAt: new Date("2026-12-06T11:30:00.000Z"),
      }),
      ...Array.from({ length: 20 }, (_, i) =>
        item({
          id: `bulk-${i}`,
          title: `Routine item ${i} ${"x".repeat(120)}`,
          nextWakeAt: new Date(now.getTime() + (i + 1) * 60 * 60_000),
        }),
      ),
    ];

    const rendered = formatHoldingContext(many, { now, maxBytes: 700 })!;
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(700);
    expect(rendered).toContain("CRITICAL STUCK");
    expect(rendered).not.toContain("Routine item 19");
  });

  it("caps long per-item notes so one verbose item cannot crowd out later urgent items", () => {
    const rendered = formatHoldingContext(
      [
        item({
          id: "verbose-1",
          title: "Verbose urgent item",
          attentionAt: new Date("2026-12-06T11:00:00.000Z"),
          notes: "N".repeat(3_900),
        }),
        item({
          id: "urgent-2",
          title: "Second urgent item",
          nextWakeAt: new Date("2026-12-06T12:10:00.000Z"),
        }),
      ],
      { now },
    )!;
    expect(rendered).toContain("Verbose urgent item");
    expect(rendered).toContain("…");
    expect(rendered).toContain("Second urgent item");
  });
});
