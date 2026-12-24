import { describe, expect, it } from "vitest";
import {
  offlineT3Computer,
  parseT3SessionLink,
  T3SessionInputSchema,
  t3SessionLink,
} from "./t3-session.js";

const environmentId = "00000000-0000-4000-8000-000000000001";
const base = `https://app.t3.codes/threads/${environmentId}`;

describe("T3 session links", () => {
  it.each([
    ["mcp%3A00000000-0000-4000-8000-000000000002", "mcp:00000000-0000-4000-8000-000000000002"],
    [
      "mcp%3Alaunch%3A0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ],
  ])(
    "decodes %s for the binding lookup and encodes it in the outbound link",
    (segment, threadId) => {
      const href = `${base}/${segment}`;
      const session = { environmentId, threadId };
      expect(parseT3SessionLink(href)).toEqual(session);
      expect(T3SessionInputSchema.parse({ ...session, afterPosition: -1 })).toEqual({
        ...session,
        afterPosition: -1,
      });
      expect(t3SessionLink(session)).toBe(href);
    },
  );

  it.each([
    "mcp%3",
    "mcp%253Athread",
    "mcp%3Athread%2Fother",
    "mcp%3Athread%0A",
    "mcp%3Athread?other=1",
    "mcp%3Athread#other",
  ])("rejects an invalid thread segment %s", (segment) => {
    expect(parseT3SessionLink(`${base}/${segment}`)).toBeUndefined();
  });
});

it("recognizes only a typed offline-computer response, including native non-enumerable errors", () => {
  const data = { reason: "t3_computer_offline", botId: "bot", botName: "Developer" };
  const error = Object.defineProperties(new Error(), {
    code: { value: "CONFLICT" },
    data: { value: data },
  });
  expect(offlineT3Computer(error)).toEqual({ botId: "bot", botName: "Developer" });
  expect(offlineT3Computer({ code: "FORBIDDEN", data })).toBeUndefined();
  expect(
    offlineT3Computer({ code: "CONFLICT", data: { ...data, reason: "other" } }),
  ).toBeUndefined();
  expect(offlineT3Computer({ code: "CONFLICT", data: { ...data, botId: "" } })).toBeUndefined();
});
