import { buildSkillMd, parseSkillMd } from "@rakazo/core/agent-skill";
import { IsolationError } from "@rakazo/db/scope";
import { describe, expect, it, vi } from "vitest";
import { createAgentSkillsService, resolveSkillContent } from "./agent-skills.js";

type SkillStore = Parameters<typeof createAgentSkillsService>[0];

const actor = {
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
    updatedAt: new Date(1234),
  };
}

type SavedSkill = ReturnType<typeof savedSkill>;
type CreateData = Pick<
  SavedSkill,
  "name" | "description" | "content" | "userId" | "spaceId" | "source"
> & {
  files?: Record<string, string>;
};

function setup(rows: SavedSkill[] = []) {
  type Where = {
    id?: string;
    updatedAt?: Date;
    spaceId?: string;
    userId?: string;
    source?: string;
    name?: { equals: string; mode?: "insensitive" };
    NOT?: { id: string };
    installId?: null;
    OR?: Where[];
    install?: unknown;
  };
  const matches = (row: SavedSkill, where: Where): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === "updatedAt") return row.updatedAt.getTime() === where.updatedAt?.getTime();
      if (key === "OR") return where.OR?.some((branch) => matches(row, branch));
      if (key === "install") return false; // These fixtures are unattached user or legacy rows.
      if (key === "name") {
        return where.name?.mode === "insensitive"
          ? row.name.toLowerCase() === where.name.equals.toLowerCase()
          : row.name === where.name?.equals;
      }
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
    create: vi.fn(async ({ data }: { data: CreateData }) => {
      const row = {
        installId: null,
        ...data,
        id: `saved-${rows.length + 1}`,
        createdAt: new Date(0),
        updatedAt: new Date(1234),
      };
      rows.push(row);
      return row;
    }),
    updateManyAndReturn: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const index = rows.findIndex((row) => matches(row, where));
      if (index < 0) return [];
      // A prior read must remain a snapshot even after a successful update.
      const updated = { ...rows[index]!, ...data };
      rows[index] = updated;
      return [updated];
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
    // Only the five delegate methods exercised by the service are implemented here.
    service: createAgentSkillsService({
      agentSkill: agentSkill as unknown as SkillStore["agentSkill"],
    }),
  };
}

describe("built-in skill precedence in the API", () => {
  const matchesInterrogate = (skill: { name: string }) =>
    skill.name.trim().toLowerCase() === "interrogate";

  it.each(["interrogate", " Interrogate "])(
    "keeps %j listed, readable and mutable",
    async (name) => {
      const { service } = setup([savedSkill(name)]);
      const summaries = await service.list(actor);
      expect(summaries.filter(matchesInterrogate)).toEqual([
        expect.objectContaining({ id: "saved-1", name, readOnly: false }),
      ]);
      for (const summary of summaries) expect(summary).not.toHaveProperty("content");
      await expect(service.get(actor, { skillId: "builtin:Interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        name: "Interrogate",
        source: "builtin",
        readOnly: true,
        content: expect.stringContaining("name: Interrogate"),
      });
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
      expect((await service.listWithContent(actor)).filter(matchesInterrogate)).toEqual([
        expect.objectContaining({ id: "builtin:Interrogate" }),
      ]);
      await expect(service.get(actor, { skillId: "saved-1" })).rejects.toBeInstanceOf(
        IsolationError,
      );
    },
  );
});

describe("skill write preconditions", () => {
  it("rejects stale edits and removal without changing a newer version", async () => {
    const row = savedSkill("digest");
    const { service, agentSkill } = setup([row]);
    const expectedUpdatedAt = row.updatedAt.toISOString();
    const next = await service.update(actor, { skillId: row.id, expectedUpdatedAt, body: "Newer" });
    expect(next.updatedAt).not.toBe(expectedUpdatedAt);
    await expect(
      service.update(actor, { skillId: row.id, expectedUpdatedAt, body: "Stale" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(service.remove(actor, row.id, expectedUpdatedAt)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(agentSkill.updateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(agentSkill.deleteMany).not.toHaveBeenCalled();
    expect((await service.get(actor, { skillId: row.id })).content).toContain("Newer");
    await expect(service.remove(actor, row.id, next.updatedAt)).resolves.toEqual({ ok: true });
  });

  it.each([
    { operation: "update", versioned: true },
    { operation: "remove", versioned: true },
    { operation: "update", versioned: false },
    { operation: "remove", versioned: false },
  ])(
    "checks the row version in the $operation predicate after reading (versioned: $versioned)",
    async ({ operation, versioned }) => {
      const row = savedSkill("digest");
      const { service, agentSkill } = setup([row]);
      const version = versioned ? { expectedUpdatedAt: row.updatedAt.toISOString() } : {};
      const write = operation === "remove" ? agentSkill.deleteMany : agentSkill.updateManyAndReturn;
      if (operation === "remove") agentSkill.deleteMany.mockResolvedValueOnce({ count: 0 });
      else agentSkill.updateManyAndReturn.mockResolvedValueOnce([]);
      const attempt =
        operation === "remove"
          ? service.remove(actor, row.id, version.expectedUpdatedAt)
          : service.update(actor, { skillId: row.id, ...version, body: "Stale" });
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
  it("lists the imported summary before any edits and requests stable name order", async () => {
    const { service, agentSkill } = setup();
    const content = "---\nname: Brief\ndescription: Summarize the day\n---\n\nRead my notes.";
    const { id } = await service.create(actor, { content });
    const summaries = await service.list(actor);
    expect(summaries.find((entry) => entry.id === id)).toMatchObject({
      name: "Brief",
      description: "Summarize the day",
    });
    expect(agentSkill.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ name: "asc" }, { id: "asc" }] }),
    );
  });

  async function checkFieldEdits(content: string, name: string, metadata: object, body: string) {
    const description = "Original description";
    const check = (text: string, description: string, body: string) => {
      expect(text).not.toMatch(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Checks forbidden YAML output codepoints deliberately.
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ud800-\udfff\ufffe\uffff]/u,
      );
      expect(parseSkillMd(text)).toEqual({
        name,
        description,
        body,
        frontmatter: { ...metadata, name, description },
      });
    };
    check(content, description, body);
    const { service } = setup();
    const saved = await service.create(actor, { content });
    check(saved.content, description, body);
    expect(saved).toMatchObject({ name, description });
    const skillId = saved.id;
    const edited = await service.update(actor, {
      skillId,
      expectedUpdatedAt: saved.updatedAt,
      description: "Updated description",
    });
    check(edited.content, "Updated description", body);
    expect(edited).toMatchObject({ name, description: "Updated description" });
    await service.update(actor, { skillId, body: "# Edited body\n" });
    const reloaded = await service.get(actor, { skillId });
    check(reloaded.content, "Updated description", "# Edited body\n");
  }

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
    await checkFieldEdits(raw, "Fidelity recipe", metadata, "# Original body\n");
  });

  it.each([0, 1, 2, 3])(
    "preserves raw imported metadata with %i trailing newlines through field edits",
    async (trailingNewlines) => {
      const indicator = trailingNewlines === 0 ? "|-" : trailingNewlines === 1 ? "|" : "|+";
      const trailingLines = Array(Math.max(0, trailingNewlines - 1)).fill("");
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
        ...trailingLines,
        `indented: ${trailingNewlines === 0 ? "|2-" : trailingNewlines === 1 ? "|2" : "|2+"}`,
        "    first",
        "",
        "      second",
        ...trailingLines,
        `other: ${indicator}`,
        "  Another block",
        "  with two lines",
        ...trailingLines,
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
      const suffix = "\n".repeat(trailingNewlines);
      const metadata = {
        blank: suffix,
        detail: `First: preserve this\n\n  indented step\nLast line${suffix}`,
        other: `Another block\nwith two lines${suffix}`,
        indented: `  first\n\n    second${suffix}`,
        metadata: { owner: "reviewers", enabled: true, version: 2 },
      };
      await checkFieldEdits(raw, "Review recipe", metadata, "# Original steps\n\nKeep the body.\n");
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

const member = { ...actor, isDeploymentOwner: false };
const fields = { name: "Agenda", description: "Plan a meeting", body: "First draft" };

it("keeps storage, summaries and lookups consistent across edits and deletion", async () => {
  const archive = savedSkill("Agenda archive");
  const rows = [archive];
  const { service } = setup(rows);
  const files = { "docs/guide.md": "Keep these notes." };
  const saved = await service.create(member, { ...fields, files });
  const skillId = saved.id;
  const [untouched, original] = structuredClone(rows);
  expect(original).toMatchObject({ id: skillId, files, name: fields.name, source: "user" });

  expect(saved).toStrictEqual({
    id: skillId,
    name: fields.name,
    description: fields.description,
    content: original?.content,
    source: "user",
    readOnly: false,
    createdAt: original?.createdAt.toISOString(),
    updatedAt: original?.updatedAt.toISOString(),
  });

  const description = "Bring the notes from the previous meeting. ".repeat(3).trim();
  const edited = await service.update(member, { skillId, description });
  const { content, updatedAt } = edited;
  expect(Date.parse(updatedAt)).toBeGreaterThan(Date.parse(saved.updatedAt));
  expect(rows).toStrictEqual([
    untouched,
    { ...original, description, content, updatedAt: new Date(updatedAt) },
  ]);
  expect(parseSkillMd(content)).toMatchObject({ ...fields, description });
  expect(edited).toStrictEqual({ ...saved, description, content, updatedAt });

  const full = await service.listWithContent(member);
  const users = full.filter((entry) => entry.source === "user");
  expect(users).toHaveLength(2);
  expect(users).toContainEqual(edited);
  expect(users).toContainEqual(await service.get(member, { skillId: archive.id }));
  expect(await service.list(member)).toStrictEqual(full.map(({ content: _, ...entry }) => entry));
  for (const lookup of [{ skillId }, { name: " agenda " }, { skillId, name: archive.name }]) {
    expect(await service.get(member, lookup)).toStrictEqual(edited);
  }

  await expect(service.remove(member, skillId, updatedAt)).resolves.toEqual({ ok: true });
  expect(rows).toStrictEqual([untouched]);
  expect(await service.listWithContent(member)).toEqual(full.filter((s) => s.id !== skillId));
  await expect(service.get(member, { skillId })).rejects.toBeInstanceOf(IsolationError);
});

it("renames and clears a skill and advances its version under clock skew", async () => {
  const updatedAt = new Date(Date.now() + 60_000);
  const content = buildSkillMd({ ...fields, frontmatter: { audience: "team" } });
  const row = { ...savedSkill(fields.name), ...fields, content, updatedAt };
  const { service: api } = setup([row]);
  const saved = await api.update(member, { skillId: row.id, name: "  Standup ", body: "" });
  expect(saved.name).toBe("Standup");
  expect(saved.createdAt).toBe(new Date(0).toISOString());
  expect(await api.get(member, { name: "standup" })).toEqual(saved);
  await expect(api.get(member, { name: fields.name })).rejects.toBeInstanceOf(IsolationError);
  expect(parseSkillMd(saved.content)).toMatchObject({
    name: "Standup",
    body: "",
    description: fields.description,
    frontmatter: { audience: "team" },
  });
  expect(Date.parse(saved.updatedAt)).toBeGreaterThan(updatedAt.getTime());
});

it("sends the owner and files on create and reports concurrent name collisions", async () => {
  const duplicate = Object.assign(new Error("duplicate"), { code: "P2002" });
  const { agentSkill, service: api } = setup();
  const { create } = agentSkill;
  create.mockRejectedValueOnce(duplicate);
  const files = { "manual.md": "Notes" };
  await expect(api.create(member, { ...fields, files })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(create.mock.calls[0]?.[0]?.data).toMatchObject({
    userId: member.userId,
    spaceId: member.spaceId,
    source: "user",
    files,
  });
});

it("replaces the whole document from BOM-prefixed CRLF input, keeping body line endings", () => {
  const prior = { content: buildSkillMd({ ...fields, frontmatter: { retired: true } }) };
  const content = "\uFEFF---\r\nname: Sync\r\ndescription: Status\r\n---\r\n\r\nA\r\n\r\nB\r\n";
  const result = resolveSkillContent({ prior, content, ...fields });
  const header = { name: "Sync", description: "Status" };
  expect(result).toMatchObject(header);
  expect(parseSkillMd(result.content)).toEqual({
    ...header,
    frontmatter: header,
    body: "A\r\n\r\nB\r\n",
  });
  expect(result.content).toBe("---\nname: Sync\ndescription: Status\n---\n\nA\r\n\r\nB\r\n");
});

it("uses structured fields when the supplied document is blank", () => {
  const result = resolveSkillContent({ ...fields, content: " \t\n" });
  expect(parseSkillMd(result.content)).toMatchObject(fields);
});

it("reports invalid documents and field edits as bad requests", () => {
  const prior = { content: buildSkillMd(fields) };
  const badRequest = expect.objectContaining({ code: "BAD_REQUEST" });
  expect(() => resolveSkillContent({ prior, content: "broken" })).toThrow(badRequest);
  expect(() => resolveSkillContent({ ...fields, prior: { content: "broken" } })).toThrow(
    badRequest,
  );
  for (const edit of [{ name: " " }, { description: "\t" }, { name: "a".repeat(81) }]) {
    expect(() => resolveSkillContent({ prior, ...edit })).toThrow(badRequest);
  }
});

it("rejects duplicate names on creation and rename before writing", async () => {
  const row = savedSkill(fields.name);
  const other = { ...savedSkill("Digest"), id: "saved-2" };
  const { service, agentSkill } = setup([row, other]);
  for (const name of [" INTERROGATE ", " DIGEST "]) {
    await expect(service.create(member, { ...fields, name })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(service.update(member, { skillId: row.id, name })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  }
  expect(agentSkill.create).not.toHaveBeenCalled();
  expect(agentSkill.updateManyAndReturn).not.toHaveBeenCalled();
});

it("maps unique violations on rename and propagates unrelated storage errors", async () => {
  const row = savedSkill(fields.name);
  const { service, agentSkill } = setup([row]);
  const edit = { skillId: row.id, name: "Updated" };
  const duplicate = Object.assign(new Error("duplicate"), { code: "P2002" });
  agentSkill.updateManyAndReturn.mockRejectedValueOnce(duplicate);
  await expect(service.update(member, edit)).rejects.toMatchObject({ code: "CONFLICT" });
  const unavailable = Object.assign(new Error("offline"), { code: "P1001" });
  agentSkill.updateManyAndReturn.mockRejectedValueOnce(unavailable);
  agentSkill.create.mockRejectedValueOnce(unavailable);
  await expect(service.update(member, edit)).rejects.toBe(unavailable);
  await expect(service.create(member, { ...fields, name: edit.name })).rejects.toBe(unavailable);
});
