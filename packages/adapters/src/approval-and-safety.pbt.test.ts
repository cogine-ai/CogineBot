import { describe, expect, it } from "vitest";
import type { BoundApprovalRoute } from "./approval-effect.js";
import { approvalRoutesMatch } from "./approval-effect.js";
import { isScheduleTimingOnlyUpdate } from "./schedule-tools.js";
import { fetchSafeWebBytes } from "./web-ssrf.js";

/** Deterministic Mulberry32 PRNG so property failures are 100% reproducible. */
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

describe("approval and safety invariants (property-based)", () => {
  it("schedule timing-only exemption never permits one-shot overrides across 500 randomized inputs", () => {
    const rng = mulberry32(0x5c4ed001);
    const validTimingFields: Array<[string, unknown]> = [
      ["timezone", "Asia/Shanghai"],
      ["timezone", "UTC"],
      ["cron", "0 9 * * 1-5"],
      ["intervalMinutes", 30],
      ["everyMinutes", 15],
      ["startAt", "2026-12-30T09:00:00Z"],
      ["id", "routine_123"],
    ];
    const oneShotOverrides: Array<[string, unknown]> = [
      ["runAt", "2026-12-30T09:05:00Z"],
      ["delayMinutes", 5],
      ["delaySeconds", 30],
    ];

    let oneShotRejected = 0;
    let pureTimingAccepted = 0;

    for (let trial = 0; trial < 500; trial += 1) {
      const args: Record<string, unknown> = { id: `routine_${trial}` };
      // Add 1..3 valid timing properties.
      const count = 1 + Math.floor(rng() * 3);
      for (let i = 0; i < count; i += 1) {
        const [k, v] = pick(rng, validTimingFields);
        args[k] = v;
      }
      if (args.timezone !== undefined || args.cron !== undefined) {
        if (isScheduleTimingOnlyUpdate(args)) pureTimingAccepted += 1;
      }

      // Inject 1..3 one-shot override fields: must ALWAYS return false (H02 invariant).
      const mutated: Record<string, unknown> = { ...args };
      const injectCount = 1 + Math.floor(rng() * oneShotOverrides.length);
      for (let i = 0; i < injectCount; i += 1) {
        const [k, v] = pick(rng, oneShotOverrides);
        mutated[k] = v;
      }
      expect(
        isScheduleTimingOnlyUpdate(mutated),
        `Trial ${trial} bypassed timing-only gate with ${JSON.stringify(mutated)}`,
      ).toBe(false);
      oneShotRejected += 1;
    }

    // Coverage hit-counters prevent vacuous green tests.
    expect(oneShotRejected).toBe(500);
    expect(pureTimingAccepted).toBeGreaterThan(100);
  });

  it("approvalRoutesMatch is reflexive, symmetric, and strictly sensitive to every route field including resourceRevision", () => {
    const rng = mulberry32(0xa990fa11);
    const connectors = ["mcp", "notion", "slack", "github"];
    const resources = ["res_1", "res_2", "res_3"];
    const tools = ["create_issue", "delete_row", "send_message"];
    const connections = [undefined, "conn_a", "conn_b"];
    const revisions: Array<string | number | undefined> = [undefined, 1, 2, "rev-a", "rev-b"];

    let revisionRejections = 0;
    for (let trial = 0; trial < 500; trial += 1) {
      const base: BoundApprovalRoute = {
        connectorId: pick(rng, connectors),
        resourceId: pick(rng, resources),
        toolName: pick(rng, tools),
        connectionId: pick(rng, connections),
        resourceRevision: pick(rng, revisions),
      };
      const copy: BoundApprovalRoute = { ...base };
      expect(approvalRoutesMatch(base, copy)).toBe(true);
      expect(approvalRoutesMatch(copy, base)).toBe(true);
      expect(approvalRoutesMatch(base, undefined)).toBe(false);
      expect(approvalRoutesMatch(undefined, base)).toBe(false);

      // Mutating ANY single field must break the match (N03: especially resourceRevision).
      const bumpedRevision =
        typeof base.resourceRevision === "number"
          ? base.resourceRevision + 1
          : `${base.resourceRevision ?? "init"}-reauth`;
      const mutations: BoundApprovalRoute[] = [
        { ...base, connectorId: `${base.connectorId}_other` },
        { ...base, resourceId: `${base.resourceId}_other` },
        { ...base, toolName: `${base.toolName}_other` },
        { ...base, connectionId: `${base.connectionId ?? "none"}_other` },
        { ...base, resourceRevision: bumpedRevision },
      ];
      for (const mutated of mutations) {
        expect(approvalRoutesMatch(base, mutated)).toBe(false);
        expect(approvalRoutesMatch(mutated, base)).toBe(false);
      }
      revisionRejections += 1;
    }

    expect(revisionRejections).toBe(500);
  });

  it("fetchSafeWebBytes strips custom auth headers on every cross-origin redirect while preserving them same-origin", async () => {
    const rng = mulberry32(0x55af0004);
    const statuses = [301, 302, 307, 308] as const;
    const hosts = ["alpha.example.test", "beta.example.test", "gamma.example.test"];
    const resolveHostname = async () => [{ address: "93.184.216.34", family: 4 as const }];

    let crossOriginHops = 0;
    let sameOriginHops = 0;

    for (let trial = 0; trial < 80; trial += 1) {
      const startHost = pick(rng, hosts);
      const crossOrigin = rng() < 0.6;
      const nextHost = crossOrigin
        ? pick(
            rng,
            hosts.filter((h) => h !== startHost),
          )
        : startHost;
      const status = pick(rng, statuses);
      const secret = `Bearer secret-token-${trial}`;
      const observedHeaders: Array<Record<string, string>> = [];

      const fakeFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        observedHeaders.push(headers);
        if (observedHeaders.length === 1) {
          return new Response(null, {
            status,
            headers: { location: `https://${nextHost}/hop-${trial}` },
          });
        }
        return new Response(`ok:${url}`, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      };

      const res = await fetchSafeWebBytes(`https://${startHost}/start-${trial}`, {
        fetch: fakeFetch,
        resolveHostname,
        headers: {
          authorization: secret,
          "x-api-key": `key-${trial}`,
        },
      });
      expect(res.status).toBe(200);
      expect(observedHeaders).toHaveLength(2);
      expect(observedHeaders[0]!.authorization).toBe(secret);

      if (crossOrigin) {
        // N04 invariant: cross-origin redirects MUST NEVER forward sensitive request headers.
        expect(observedHeaders[1]!.authorization).toBeUndefined();
        expect(observedHeaders[1]!["x-api-key"]).toBeUndefined();
        crossOriginHops += 1;
      } else {
        expect(observedHeaders[1]!.authorization).toBe(secret);
        expect(observedHeaders[1]!["x-api-key"]).toBe(`key-${trial}`);
        sameOriginHops += 1;
      }
    }

    expect(crossOriginHops).toBeGreaterThan(25);
    expect(sameOriginHops).toBeGreaterThan(15);
  });
});
