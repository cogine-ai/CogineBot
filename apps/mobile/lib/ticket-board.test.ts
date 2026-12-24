import type { Ticket } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { boardContext, ticketAssigneeLabel, ticketChanges } from "./ticket-board";

it("distinguishes an unavailable assignee from a genuinely unassigned ticket", () => {
  const bots = [{ key: "shared", label: "Shared" }];
  expect(ticketAssigneeLabel(bots, "shared")).toBe("Shared");
  expect(ticketAssigneeLabel(bots, "archived")).toBe("Assignee unavailable");
  expect(ticketAssigneeLabel(bots, null)).toBe("No assignee");
  expect(ticketAssigneeLabel(bots, "")).toBe("No assignee");
});
it.each([false, undefined])(
  "does not read board data when the server flag is %s",
  async (ticketBoardEnabled) => {
    const call = vi.fn().mockResolvedValue({ ticketBoardEnabled });
    expect(await boardContext(call)).toBeNull();
    expect(call.mock.calls).toEqual([["me"]]);
  },
);
it("keeps shared names for existing tickets but only offers active owned assignees in this space", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ticketBoardEnabled: true, spaceId: "a" })
    .mockResolvedValueOnce([
      {
        id: "shared",
        name: "Shared",
        spaceId: "a",
        chatAccess: { kind: "member", grant: null, canWithdraw: false, revision: "first" },
      },
      {
        id: "own",
        name: "Owner",
        spaceId: "a",
        chatAccess: { kind: "creator", shared: false, revision: "first" },
      },
      { id: "legacy", name: "Legacy" },
      { id: "archived", name: "Former", archivedAt: "yesterday" },
      { id: "foreign", name: "Elsewhere", spaceId: "b" },
    ]);
  const assignable = [
    { key: "own", label: "Owner" },
    { key: "legacy", label: "Legacy" },
  ];
  expect(await boardContext(call)).toEqual({
    bots: [{ key: "shared", label: "Shared" }, ...assignable],
    assignees: assignable,
  });
});
it("does not offer a create target to a member with only shared Bots", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ticketBoardEnabled: true })
    .mockResolvedValueOnce([
      {
        id: "shared",
        name: "Shared",
        chatAccess: { kind: "member", grant: null, canWithdraw: false, revision: "first" },
      },
    ]);
  expect(await boardContext(call)).toEqual({
    bots: [{ key: "shared", label: "Shared" }],
    assignees: [],
  });
});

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
