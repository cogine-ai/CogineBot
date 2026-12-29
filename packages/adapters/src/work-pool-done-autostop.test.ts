import { hasActiveWorkPoolObservationGrant } from "@rakazo/db";
import { describe, expect, it } from "vitest";

describe("work pool observation grant validation", () => {
  it("accepts active grants and rejects missing, malformed, expired, or revoked grants", () => {
    const now = new Date("2030-01-01T12:00:00.000Z");
    expect(hasActiveWorkPoolObservationGrant(null, now)).toBe(false);
    expect(hasActiveWorkPoolObservationGrant({ purpose: "" }, now)).toBe(false);
    expect(hasActiveWorkPoolObservationGrant({ purpose: "Watch", extra: true }, now)).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Watch", expiresAt: "2030-01-02T00:00:00" },
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Watch", expiresAt: "2030-01-02T00:00:00.000Z" },
        new Date(Number.NaN),
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Monitor post-merge metrics", expiresAt: "2030-01-02T00:00:00.000Z" },
        now,
      ),
    ).toBe(true);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Expired watch", expiresAt: "2030-01-01T11:59:59.000Z" },
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        {
          purpose: "Revoked watch",
          expiresAt: "2030-01-02T00:00:00.000Z",
          revokedAt: "2030-01-01T10:00:00.000Z",
        },
        now,
      ),
    ).toBe(false);
  });
});
