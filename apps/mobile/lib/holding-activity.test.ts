import { expect, it } from "vitest";
import { activityTitle } from "./holding-activity";

it("uses the handoff label instead of the server-generated transfer notice", () => {
  expect(
    activityTitle({ kind: "closed", label: "handed_off: Reassigned by Owner to Testing" }),
  ).toBe("Transferred");
});

it("retains meaningful summaries and session names without exposing run triggers", () => {
  expect(activityTitle({ kind: "closed", label: "handed_off: Check device support" })).toBe(
    "Transferred · Check device support",
  );
  expect(activityTitle({ kind: "closed", label: "done: Final checks" })).toBe(
    "Completed · Final checks",
  );
  expect(activityTitle({ kind: "closed", label: "dropped: Duplicate" })).toBe(
    "Cancelled · Duplicate",
  );
  expect(activityTitle({ kind: "run", label: "peer_message", status: "waiting_input" })).toBe(
    "Needs you",
  );
  expect(activityTitle({ kind: "t3_started", label: "Release" })).toBe("T3 started · Release");
});
