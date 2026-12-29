import { describe, expect, it, vi } from "vitest";
import {
  addScratchpadItemFromTool,
  completeScratchpadItemFromTool,
  listScratchpadItems,
  listScratchpadItemsFromTool,
  removeScratchpadItemFromTool,
  updateScratchpadItemFromTool,
} from "./scratchpad-tools.js";

describe("scratchpad tools store", () => {
  it("lists open and parked items by default and omits done", async () => {
    const findMany = vi.fn(async () => [
      row({ id: "1", title: "Open", status: "open" }),
      row({ id: "2", title: "Parked", status: "parked" }),
    ]);
    const prisma = {
      scratchpadItem: { findMany },
    };

    const items = await listScratchpadItems(
      { prisma: prisma as never },
      { spaceId: "ws", botId: "bot" },
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { spaceId: "ws", botId: "bot", status: { in: ["open", "parked"] } },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    });
    expect(items).toEqual([
      expect.objectContaining({ id: "1", title: "Open", status: "open" }),
      expect.objectContaining({ id: "2", title: "Parked", status: "parked" }),
    ]);
  });

  it("adds an item with trimmed title and default open status", async () => {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) =>
      row({
        id: "new",
        title: String(data.title),
        status: String(data.status),
        notes: String(data.notes),
      }),
    );
    const prisma = { scratchpadItem: { create } };

    const result = await addScratchpadItemFromTool(
      { prisma: prisma as never },
      {
        spaceId: "ws",
        botId: "bot",
        userId: "user",
        title: "  Ship PR  ",
        notes: " after review ",
      },
    );

    expect(create).toHaveBeenCalledWith({
      data: {
        spaceId: "ws",
        botId: "bot",
        userId: "user",
        title: "Ship PR",
        status: "open",
        notes: "after review",
      },
    });
    expect(result).toEqual({
      item: expect.objectContaining({ id: "new", title: "Ship PR", status: "open" }),
    });
  });

  it("rejects invalid status on add", async () => {
    const result = await addScratchpadItemFromTool(
      { prisma: { scratchpadItem: { create: vi.fn() } } as never },
      {
        spaceId: "ws",
        botId: "bot",
        userId: "user",
        title: "Nope",
        status: "later",
      },
    );
    expect(result).toEqual({ error: "status must be open, parked, or done." });
  });

  it("updates, completes, and removes scoped items", async () => {
    const existing = row({ id: "item-1", title: "Draft", status: "open" });
    const findFirst = vi.fn(async () => existing);
    const updateManyAndReturn = vi.fn(async ({ data }: { data: Record<string, unknown> }) => [
      row({ ...existing, ...data, status: String(data.status ?? existing.status) }),
    ]);
    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      scratchpadItem: { findFirst, updateManyAndReturn, deleteMany },
    };

    const updated = await updateScratchpadItemFromTool(
      { prisma: prisma as never },
      {
        spaceId: "ws",
        botId: "bot",
        userId: "user",
        itemId: "item-1",
        title: "Draft v2",
        status: "parked",
      },
    );
    expect(updated).toEqual({
      item: expect.objectContaining({ title: "Draft v2", status: "parked" }),
    });

    const completed = await completeScratchpadItemFromTool(
      { prisma: prisma as never },
      { spaceId: "ws", botId: "bot", userId: "user", itemId: "item-1" },
    );
    expect(completed).toEqual({
      item: expect.objectContaining({ status: "done" }),
    });

    const removed = await removeScratchpadItemFromTool(
      { prisma: prisma as never },
      { spaceId: "ws", botId: "bot", userId: "user", itemId: "item-1" },
    );
    expect(removed).toEqual({ ok: true, itemId: "item-1", title: "Draft" });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: "item-1",
        spaceId: "ws",
        botId: "bot",
        userId: "user",
      },
    });
  });

  it("returns not found when item is outside the bot scope", async () => {
    const prisma = {
      scratchpadItem: { findFirst: vi.fn(async () => null) },
    };
    await expect(
      updateScratchpadItemFromTool(
        { prisma: prisma as never },
        {
          spaceId: "ws",
          botId: "bot",
          userId: "user",
          itemId: "missing",
          title: "x",
        },
      ),
    ).resolves.toEqual({ error: "Scratchpad item not found." });
  });

  describe("incremental notes", () => {
    const scope = { spaceId: "ws", botId: "bot", userId: "user", itemId: "item-1" };
    function store(notes: string) {
      const current = { value: row({ id: "item-1", title: "Draft", status: "open", notes }) };
      const findFirst = vi.fn(async () => current.value);
      const updateManyAndReturn = vi.fn(
        async ({ where, data }: { where: { notes?: string }; data: { notes?: string } }) => {
          // The write only lands when the notes are still the ones the edit was based on.
          if (where.notes !== undefined && where.notes !== current.value.notes) return [];
          current.value = { ...current.value, ...data };
          return [current.value];
        },
      );
      return {
        current,
        findFirst,
        updateManyAndReturn,
        deps: { prisma: { scratchpadItem: { findFirst, updateManyAndReturn } } as never },
      };
    }

    it("appends to the end of the notes on a new line", async () => {
      const s = store("Task A running\nTask B queued");
      const result = await updateScratchpadItemFromTool(s.deps, {
        ...scope,
        appendNotes: "  Task A finished  ",
      });
      expect(result).toEqual({
        item: expect.objectContaining({ notes: "Task A running\nTask B queued\nTask A finished" }),
      });
    });

    it("appends to empty notes without a leading newline", async () => {
      const s = store("");
      const result = await updateScratchpadItemFromTool(s.deps, { ...scope, appendNotes: "first" });
      expect(result).toEqual({ item: expect.objectContaining({ notes: "first" }) });
    });

    it("replaces one exact piece of the notes and leaves the rest", async () => {
      const s = store("Task A running\nTask B queued");
      const result = await updateScratchpadItemFromTool(s.deps, {
        ...scope,
        replaceInNotes: { old: "Task A running", new: "Task A finished" },
      });
      expect(result).toEqual({
        item: expect.objectContaining({ notes: "Task A finished\nTask B queued" }),
      });
    });

    it("removes a piece when the replacement is empty", async () => {
      const s = store("keep\ndrop me\nkeep too");
      const result = await updateScratchpadItemFromTool(s.deps, {
        ...scope,
        replaceInNotes: { old: "\ndrop me", new: "" },
      });
      expect(result).toEqual({ item: expect.objectContaining({ notes: "keep\nkeep too" }) });
    });

    it("applies a replacement and an append in one call, replacement first", async () => {
      const s = store("A: open");
      const result = await updateScratchpadItemFromTool(s.deps, {
        ...scope,
        replaceInNotes: { old: "A: open", new: "A: done" },
        appendNotes: "B: open",
      });
      expect(result).toEqual({ item: expect.objectContaining({ notes: "A: done\nB: open" }) });
    });

    it("refuses a replacement that matches nothing or more than once", async () => {
      const s = store("x\nx");
      expect(
        await updateScratchpadItemFromTool(s.deps, {
          ...scope,
          replaceInNotes: { old: "y", new: "z" },
        }),
      ).toEqual({ error: expect.stringContaining("was not found") });
      expect(
        await updateScratchpadItemFromTool(s.deps, {
          ...scope,
          replaceInNotes: { old: "x", new: "z" },
        }),
      ).toEqual({ error: expect.stringContaining("2 times") });
      expect(s.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("rejects a malformed edit before reading anything", async () => {
      const s = store("x");
      for (const input of [
        { replaceInNotes: { old: "", new: "z" } },
        { replaceInNotes: { old: "x" } },
        { replaceInNotes: "x" },
        { appendNotes: "   " },
        { appendNotes: "a", notes: "whole" },
        { replaceInNotes: { old: "x", new: "y" }, notes: "whole" },
      ]) {
        const result = await updateScratchpadItemFromTool(s.deps, {
          ...scope,
          ...(input as object),
        });
        expect(result).toEqual({ error: expect.any(String) });
      }
      expect(s.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("keeps replacing the whole notes working", async () => {
      const s = store("old text");
      const result = await updateScratchpadItemFromTool(s.deps, { ...scope, notes: " new text " });
      expect(result).toEqual({ item: expect.objectContaining({ notes: "new text" }) });
    });

    it("refuses an edit that would pass the notes limit and says how to shrink", async () => {
      const s = store("a".repeat(3_990));
      const result = await updateScratchpadItemFromTool(s.deps, {
        ...scope,
        appendNotes: "b".repeat(20),
      });
      expect(result).toEqual({
        error: expect.stringMatching(/4011 chars vs 4000 limit; currently 3990 chars, over by 11/),
      });
      expect(s.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("re-reads and re-applies the edit when the notes changed under it", async () => {
      const s = store("one");
      // Another write lands between this edit's read and its write.
      s.findFirst.mockImplementationOnce(async () => {
        const stale = s.current.value;
        s.current.value = { ...stale, notes: "one\ntwo" };
        return stale;
      });
      const result = await updateScratchpadItemFromTool(s.deps, { ...scope, appendNotes: "three" });
      expect(result).toEqual({ item: expect.objectContaining({ notes: "one\ntwo\nthree" }) });
      expect(s.updateManyAndReturn).toHaveBeenCalledTimes(2);
    });

    it("reports the item gone when it disappears during the edit", async () => {
      const s = store("one");
      s.updateManyAndReturn.mockImplementationOnce(async () => {
        s.findFirst.mockImplementation(async () => null as never);
        return [];
      });
      const result = await updateScratchpadItemFromTool(s.deps, { ...scope, appendNotes: "two" });
      expect(result).toEqual({ error: "Scratchpad item not found." });
    });
  });

  it("lists via tool wrapper", async () => {
    const findMany = vi.fn(async () => [row({ id: "1", title: "Open", status: "open" })]);
    const result = await listScratchpadItemsFromTool(
      { prisma: { scratchpadItem: { findMany } } as never },
      { spaceId: "ws", botId: "bot" },
    );
    expect(result.items).toHaveLength(1);
  });
});

function row(partial: {
  id: string;
  title: string;
  status: string;
  notes?: string;
  botId?: string;
}) {
  const now = new Date("2026-08-25T12:00:00.000Z");
  return {
    id: partial.id,
    botId: partial.botId ?? "bot",
    title: partial.title,
    status: partial.status,
    notes: partial.notes ?? "",
    createdAt: now,
    updatedAt: now,
  };
}
