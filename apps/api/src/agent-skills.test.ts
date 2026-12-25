import type { Actor } from "@rakazo/contracts";
import { buildSkillMd, parseSkillMd } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createAgentSkillsService, resolveSkillContent } from "./agent-skills.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

function savedSkill(name: string, source = "user") {
  return {
    id: "saved-1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    name,
    description: "Saved review recipe",
    content: buildSkillMd({ name, description: "Saved review recipe", body: "Saved steps" }),
    source,
    installId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function setup(rows: ReturnType<typeof savedSkill>[] = []) {
  type Where = {
    id?: string;
    spaceId: string;
    userId: string;
    source?: string;
    name?: { equals: string; mode: "insensitive" };
    NOT?: { id: string };
    installId?: null;
    OR?: Where[];
    install?: unknown;
  };
  const matches = (row: ReturnType<typeof savedSkill>, where: Where): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === "OR") return where.OR?.some((branch) => matches(row, branch));
      if (key === "install") return false; // These fixtures are unattached user or legacy rows.
      if (key === "name") return row.name.toLowerCase() === where.name?.equals.toLowerCase();
      if (key === "NOT") return row.id !== where.NOT?.id;
      return row[key as keyof typeof row] === value;
    });
  const agentSkill = {
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      rows.filter((row) => matches(row, where)),
    ),
    findFirst: vi.fn(async ({ where }: { where: Where }) =>
      rows.find((row) => matches(row, where)),
    ),
    create: vi.fn(
      async ({
        data,
      }: {
        data: Omit<ReturnType<typeof savedSkill>, "id" | "createdAt" | "updatedAt" | "installId">;
      }) => {
        const row = {
          installId: null,
          ...data,
          id: `saved-${rows.length + 1}`,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        };
        rows.push(row);
        return row;
      },
    ),
    updateManyAndReturn: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const row = rows.find((row) => matches(row, where));
      if (!row) return [];
      Object.assign(row, data);
      return [row];
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const index = rows.findIndex((row) => matches(row, where));
      if (index < 0) return { count: 0 };
      rows.splice(index, 1);
      return { count: 1 };
    }),
  };
  return {
    agentSkill,
    service: createAgentSkillsService({ agentSkill } as unknown as PrismaClient),
  };
}

describe("built-in skill precedence in the API", () => {
  const matchesInterrogate = (skill: { name: string }) =>
    skill.name.trim().toLowerCase() === "interrogate";

  it.each(["interrogate", " Interrogate "])(
    "keeps %j listed, readable and mutable",
    async (name) => {
      const { service } = setup([savedSkill(name)]);
      expect((await service.list(actor)).filter(matchesInterrogate)).toEqual([
        expect.objectContaining({ id: "saved-1", name, readOnly: false }),
      ]);
      expect((await service.listWithContent(actor)).filter(matchesInterrogate)).toEqual([
        expect.objectContaining({ id: "saved-1", content: expect.stringContaining("Saved steps") }),
      ]);
      await expect(service.get(actor, { name: " INTERROGATE " })).resolves.toMatchObject({
        id: "saved-1",
        source: "user",
      });
      await expect(service.get(actor, { skillId: "saved-1" })).resolves.toMatchObject({ name });
      await expect(
        service.update(actor, { skillId: "saved-1", description: "Updated recipe" }),
      ).resolves.toMatchObject({ name: name.trim(), description: "Updated recipe" });
      await expect(service.remove(actor, "saved-1")).resolves.toEqual({ ok: true });
      await expect(service.get(actor, { name: "Interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
    },
  );

  it("preserves plugin precedence and read-only enforcement", async () => {
    const { service, agentSkill } = setup([savedSkill(" Interrogate ", "plugin")]);
    await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
      id: "saved-1",
      source: "plugin",
      readOnly: true,
    });
    await expect(service.update(actor, { skillId: "saved-1", body: "Changed" })).rejects.toThrow(
      "read-only",
    );
    await expect(service.remove(actor, "saved-1")).rejects.toThrow("read-only");
    expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
    expect(agentSkill.deleteMany).not.toHaveBeenCalled();
  });

  it.each([{ spaceId: "other-space" }, { userId: "other-user" }])(
    "does not let foreign skills shadow the builtin: %j",
    async (foreignOwner) => {
      const { service } = setup([{ ...savedSkill(" Interrogate "), ...foreignOwner }]);
      await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
      expect((await service.list(actor)).filter(matchesInterrogate)).toEqual([
        expect.objectContaining({ id: "builtin:Interrogate" }),
      ]);
      await expect(service.get(actor, { skillId: "saved-1" })).rejects.toThrow();
    },
  );
});

describe("skill write preconditions", () => {
  it("rejects stale edits and removal without changing a newer version", async () => {
    const row = savedSkill("digest");
    const { service } = setup([row]);
    const expectedUpdatedAt = row.updatedAt.toISOString();
    const next = await service.update(actor, { skillId: row.id, expectedUpdatedAt, body: "Newer" });
    expect(next.updatedAt).not.toBe(expectedUpdatedAt);
    await expect(
      service.update(actor, { skillId: row.id, expectedUpdatedAt, body: "Stale" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(service.remove(actor, row.id, expectedUpdatedAt)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect((await service.get(actor, { skillId: row.id })).content).toContain("Newer");
    await expect(service.remove(actor, row.id, next.updatedAt)).resolves.toEqual({ ok: true });
  });

  it.each(["update", "remove"])(
    "checks the row version in the %s predicate after reading",
    async (operation) => {
      const row = savedSkill("digest");
      const { service, agentSkill } = setup([row]);
      const expectedUpdatedAt = row.updatedAt.toISOString();
      const write = operation === "remove" ? agentSkill.deleteMany : agentSkill.updateManyAndReturn;
      if (operation === "remove") agentSkill.deleteMany.mockResolvedValueOnce({ count: 0 });
      else agentSkill.updateManyAndReturn.mockResolvedValueOnce([]);
      const attempt =
        operation === "remove"
          ? service.remove(actor, row.id, expectedUpdatedAt)
          : service.update(actor, { skillId: row.id, expectedUpdatedAt, body: "Stale" });
      await expect(attempt).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: row.id,
            userId: actor.userId,
            spaceId: actor.spaceId,
            source: "user",
            updatedAt: row.updatedAt,
          }),
        }),
      );
    },
  );
});

describe("skill save preservation", () => {
  it("preserves typed quoted metadata and arrays from import through field edits and reload", async () => {
    const metadata = {
      detail: String.raw`C:\fixtures, "quoted"`,
      single: "it's here",
      carriage: "first\rsecond",
      crlf: "first\r\nsecond\n",
      separators: "first\u2028middle\u2029tail",
      nul: "first\0second",
      backspace: "first\bsecond",
      blankLine: "first\n  \nsecond",
      tabOnly: "\t",
      nonbreakingOnly: "\u00a0",
      version: "1.10",
      enabled: "true",
      values: ["a,b", "", 2, true],
      metadata: {
        values: ["1.10", false, 3],
        owner: "reviewers",
        detail: "First: keep this\n\n  second\n",
      },
    };
    const raw = [
      "---",
      "name: Fidelity recipe",
      "description: Original description",
      `detail: ${JSON.stringify(metadata.detail)}`,
      "single: 'it''s here'",
      String.raw`carriage: "first\rsecond"`,
      String.raw`crlf: "first\r\nsecond\n"`,
      String.raw`separators: "first\u2028middle\u2029tail"`,
      String.raw`nul: "first\u0000second"`,
      String.raw`backspace: "first\bsecond"`,
      String.raw`blankLine: "first\n  \nsecond"`,
      "tabOnly: |-",
      "  \t",
      "nonbreakingOnly: >-",
      "  \u00a0",
      'version: "1.10"',
      'enabled: "true"',
      `values: ${JSON.stringify(metadata.values)} \t `,
      "metadata:",
      `  values: ${JSON.stringify(metadata.metadata.values)} \t `,
      `  detail: ${JSON.stringify(metadata.metadata.detail)}`,
      "  owner: reviewers",
      "---",
      "",
      "# Original body",
      "",
    ].join("\n");
    const assertSaved = (content: string, description: string, body: string) => {
      expect(content).not.toMatch(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Checks forbidden YAML output codepoints deliberately.
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ud800-\udfff\ufffe\uffff]/u,
      );
      const parsed = parseSkillMd(content);
      if ("error" in parsed) throw new Error(parsed.error);
      expect(parsed.frontmatter).toEqual({ ...metadata, name: "Fidelity recipe", description });
      expect(parsed.body).toBe(body);
    };
    const { service } = setup();
    const saved = await service.create(actor, { content: raw });
    assertSaved(saved.content, "Original description", "# Original body\n");
    const edited = await service.update(actor, {
      skillId: saved.id,
      description: "Updated description",
    });
    assertSaved(edited.content, "Updated description", "# Original body\n");
    await service.update(actor, { skillId: saved.id, body: "# Edited body\n" });
    const reloaded = await service.get(actor, { skillId: saved.id });
    assertSaved(reloaded.content, "Updated description", "# Edited body\n");
  });

  it.each([0, 1, 2, 3])(
    "preserves raw imported metadata with %i trailing newlines through field edits",
    async (trailingNewlines) => {
      const indicator = trailingNewlines === 0 ? "|-" : trailingNewlines === 1 ? "|" : "|+";
      const raw = [
        "---",
        "name: Review recipe",
        "description: Original description",
        `blank: ${trailingNewlines === 0 ? '""' : "|2+"}`,
        ...Array.from({ length: trailingNewlines }, () => "  "),
        `detail: ${indicator}`,
        "  First: preserve this",
        "",
        "    indented step",
        "  Last line",
        ...Array.from({ length: Math.max(0, trailingNewlines - 1) }, () => ""),
        `indented: ${trailingNewlines === 0 ? "|2-" : trailingNewlines === 1 ? "|2" : "|2+"}`,
        "    first",
        "",
        "      second",
        ...Array.from({ length: Math.max(0, trailingNewlines - 1) }, () => ""),
        `other: ${indicator}`,
        "  Another block",
        "  with two lines",
        ...Array.from({ length: Math.max(0, trailingNewlines - 1) }, () => ""),
        "metadata:",
        "  owner: reviewers",
        "  enabled: true",
        "  version: 2",
        "---",
        "",
        "# Original steps",
        "",
        "Keep the body.",
        "",
      ].join("\n");
      const original = parseSkillMd(raw);
      if ("error" in original) throw new Error(original.error);
      expect(original.frontmatter.detail).toBe(
        `First: preserve this\n\n  indented step\nLast line${"\n".repeat(trailingNewlines)}`,
      );
      expect(original.frontmatter.other).toBe(
        `Another block\nwith two lines${"\n".repeat(trailingNewlines)}`,
      );
      expect(original.frontmatter.indented).toBe(
        `  first\n\n    second${"\n".repeat(trailingNewlines)}`,
      );
      expect(original.frontmatter.blank).toBe("\n".repeat(trailingNewlines));

      const { service } = setup();
      const saved = await service.create(actor, { content: raw });
      const imported = parseSkillMd(saved.content);
      if ("error" in imported) throw new Error(imported.error);
      expect(imported).toEqual(original);

      const edited = await service.update(actor, {
        skillId: saved.id,
        description: "Updated description",
      });
      const descriptionEdited = parseSkillMd(edited.content);
      if ("error" in descriptionEdited) throw new Error(descriptionEdited.error);
      expect(descriptionEdited).toEqual({
        ...original,
        description: "Updated description",
        frontmatter: { ...original.frontmatter, description: "Updated description" },
      });

      await service.update(actor, { skillId: saved.id, body: "# Edited steps\n" });
      const reloaded = await service.get(actor, { skillId: saved.id });
      const bodyEdited = parseSkillMd(reloaded.content);
      if ("error" in bodyEdited) throw new Error(bodyEdited.error);
      expect(bodyEdited).toEqual({ ...descriptionEdited, body: "# Edited steps\n" });
    },
  );

  it.each(["raw", "fields", "prior"] as const)(
    "enforces the canonical content limit for %s saves",
    (mode) => {
      const fields = { name: "Limit recipe", description: "Bounded content", body: "" };
      const body = "x".repeat(100_000 - buildSkillMd(fields).length);
      const resolve = (value: string) => {
        if (mode === "raw")
          return resolveSkillContent({ content: buildSkillMd({ ...fields, body: value }) });
        if (mode === "prior")
          return resolveSkillContent({
            prior: { content: buildSkillMd({ ...fields, body: value }) },
            description: "Bounded content",
          });
        return resolveSkillContent({ ...fields, body: value });
      };
      expect(resolve(body).content).toHaveLength(100_000);
      expect(() => resolve(`${body}x`)).toThrow("at most 100000 characters");
    },
  );

  it.each([{ spaceId: "other-space" }, { userId: "other-user" }])(
    "rejects field edits and deletion outside the actor boundary: %j",
    async (foreignOwner) => {
      const row = { ...savedSkill("Private recipe"), ...foreignOwner };
      const originalContent = row.content;
      const { service, agentSkill } = setup([row]);
      await expect(
        service.update(actor, { skillId: row.id, body: "Changed" }),
      ).rejects.toBeInstanceOf(IsolationError);
      await expect(service.remove(actor, row.id)).rejects.toBeInstanceOf(IsolationError);
      expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
      expect(agentSkill.deleteMany).not.toHaveBeenCalled();
      expect(row.content).toBe(originalContent);
    },
  );

  it("does not persist over-limit create or update requests", async () => {
    const row = savedSkill("Existing recipe");
    const { service, agentSkill } = setup([row]);
    await expect(
      service.create(actor, {
        name: "Large recipe",
        description: "Too large",
        body: "x".repeat(100_000),
      }),
    ).rejects.toThrow("at most 100000 characters");
    await expect(
      service.update(actor, { skillId: row.id, body: "x".repeat(100_000) }),
    ).rejects.toThrow("at most 100000 characters");
    expect(agentSkill.create).not.toHaveBeenCalled();
    expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it("preserves builtin row read-only enforcement", async () => {
    const { service, agentSkill } = setup([savedSkill("Builtin recipe", "builtin")]);
    await expect(service.update(actor, { skillId: "saved-1", body: "Changed" })).rejects.toThrow(
      "read-only",
    );
    await expect(service.remove(actor, "saved-1")).rejects.toThrow("read-only");
    expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
    expect(agentSkill.deleteMany).not.toHaveBeenCalled();
  });
});
