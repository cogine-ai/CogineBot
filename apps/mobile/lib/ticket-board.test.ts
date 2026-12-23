import type { Ticket } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { boardContext, ticketChanges } from "./ticket-board";

it.each([false, undefined])(
  "does not read board data when the server flag is %s",
  async (ticketBoardEnabled) => {
    const call = vi.fn().mockResolvedValue({ ticketBoardEnabled });
    expect(await boardContext(call)).toBeNull();
    expect(call.mock.calls).toEqual([["me"]]);
  },
);
it("only writes edited fields and never auto-assigns an unassigned ticket", () => {
  const original: Ticket = {
    id: "one",
    boardId: "board",
    spaceId: "space",
    ref: "TEST-1",
    number: 1,
    title: "Plan",
    description: null,
    status: "todo",
    priority: "normal",
    assigneeBotId: null,
    createdAt: "now",
    updatedAt: "now",
    completedAt: null,
    createdByBotId: null,
    createdByUserId: null,
  };
  const draft = { ...original, description: "", assigneeBotId: "", title: "  Plan  " };
  const changes = ticketChanges(original, { ...draft, status: "doing" });
  const concurrent = { ...original, title: "Revised", assigneeBotId: "other" };
  expect({ ...concurrent, ...changes }).toMatchObject({
    title: "Revised",
    assigneeBotId: "other",
    status: "doing",
  });
  expect(changes).toEqual({
    id: "one",
    status: "doing",
  });
  expect(
    ticketChanges({ ...original, description: "old" }, { ...draft, assigneeBotId: "b" }),
  ).toEqual({ id: "one", description: null, assigneeBotId: "b" });
});
