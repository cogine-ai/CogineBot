import { expect, it, vi } from "vitest";
import { loadTaskOwnerMessages, missingOwnerMessageIds } from "./task-context.js";

it("keeps only requested messages and interleaves owner answers in chronological order", async () => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  const message = (id: string, seq: number) => ({
    id,
    seq,
    createdAt,
    blocks: [{ kind: "text", text: id }],
  });
  const messages = vi
    .fn()
    .mockResolvedValue([
      message("last", 3),
      message("other", 4),
      message("answer:decision", 5),
      message("first", 1),
    ]);
  const events = vi
    .fn()
    .mockResolvedValue([
      { id: "decision", createdAt, seq: 2, payload: { taskOwnerAnswer: "yes" } },
    ]);
  const db = {
    message: { findMany: messages },
    event: { findMany: events },
  } as unknown as Parameters<typeof loadTaskOwnerMessages>[0];
  const result = await loadTaskOwnerMessages(db, { spaceId: "space", userId: "owner" }, [
    "last",
    null,
    "answer:decision",
    "first",
    "last",
    undefined,
    "",
    "answer:decision",
  ]);
  expect(messages.mock.calls[0]?.[0].where.id.in).toEqual(["last", "first"]);
  expect(events.mock.calls[0]?.[0].where.id.in).toEqual(["decision"]);
  expect(result.map(({ id, text }) => [id, text])).toEqual([
    ["first", "first"],
    ["answer:decision", "yes"],
    ["last", "last"],
  ]);
});

it("appends only new owner references in their original order", () => {
  const ids = ["known", "latest", "answer:decision", "extra"];
  expect(missingOwnerMessageIds(ids, ["known", "extra", "other", "known"])).toEqual([
    "latest",
    "answer:decision",
  ]);
  expect(missingOwnerMessageIds(ids, ids)).toEqual([]);
  expect(missingOwnerMessageIds(ids, undefined)).toEqual(ids);
});
