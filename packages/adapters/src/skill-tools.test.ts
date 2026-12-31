import { buildSkillMd, formatSkillsCatalogInstruction, parseSkillMd } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.js";
import {
  listAgentSkillRecords,
  skillCreateFromTool,
  skillDeleteFromTool,
  skillReadFromTool,
  skillUpdateFromTool,
} from "./skill-tools.js";

function makePrisma(rows: Array<Record<string, unknown>> = []) {
  const store = [...rows];
  return {
    agentSkill: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, string> } = {}) =>
        store
          .filter((row) => {
            if (!where) return true;
            if (where.spaceId && row.spaceId !== where.spaceId) return false;
            if (where.userId && row.userId !== where.userId) return false;
            return true;
          })
          .map((row) => ({ ...row })),
      ),
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, string> }) =>
          store.find(
            (row) =>
              row.id === where.id && row.spaceId === where.spaceId && row.userId === where.userId,
          ) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `skill-${store.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          source: "user",
          ...data,
        };
        store.push(row);
        return row;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const index = store.findIndex((row) => row.id === where.id);
          if (index < 0) throw new Error("missing");
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return store[index];
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, string>;
          data: Record<string, unknown>;
        }) => {
          const index = store.findIndex(
            (row) =>
              row.id === where.id &&
              row.spaceId === where.spaceId &&
              row.userId === where.userId &&
              row.source === where.source,
          );
          if (index < 0) return { count: 0 };
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return { count: 1 };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = store.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error("missing");
        const [removed] = store.splice(index, 1);
        return removed;
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, string> }) => {
        const index = store.findIndex(
          (row) =>
            row.id === where.id &&
            row.spaceId === where.spaceId &&
            row.userId === where.userId &&
            row.source === where.source,
        );
        if (index < 0) return { count: 0 };
        store.splice(index, 1);
        return { count: 1 };
      }),
    },
    _store: store,
  };
}

const owner = { spaceId: "ws-1", userId: "user-1" };

describe("skill tools", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    prisma = makePrisma();
  });

  it("limits discovery, named reads and direct actions to the selected IDs", async () => {
    const item = await skillCreateFromTool(prisma as never, owner, {
      name: "Briefing",
      description: "Daily news",
      body: "Read the feed",
    });
    const id = String(item.id);
    const limited = { ...owner, skillIds: [id] };
    const none = { ...owner, skillIds: [] };
    expect(
      (await listAgentSkillRecords(prisma as never, limited)).map((skill) => skill.id),
    ).toEqual([id]);
    expect(await listAgentSkillRecords(prisma as never, none)).toEqual([]);
    expect(await skillReadFromTool(prisma as never, limited, { name: "Briefing" })).toHaveProperty(
      "content",
    );
    for (const input of [
      { name: "Briefing" },
      { skillId: id },
      { skillId: id, file: "guide.md" },
    ]) {
      expect(await skillReadFromTool(prisma as never, none, input)).toMatchObject({
        error: "Skill not found.",
      });
    }
    expect(await skillDeleteFromTool(prisma as never, none, { skillId: id })).toHaveProperty(
      "error",
    );
    expect(await skillReadFromTool(prisma as never, owner, { skillId: id })).toHaveProperty(
      "content",
    );
  });

  it("reserves names outside a bot's selected skills when renaming", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Briefing",
      description: "Daily news",
      body: "Check headlines",
    });
    const skillId = String(created.id);
    const scoped = { ...owner, skillIds: [skillId] };
    expect(
      await skillUpdateFromTool(prisma as never, scoped, { skillId, newName: "Interrogate" }),
    ).toMatchObject({
      error: expect.stringContaining("already exists"),
    });
    expect(await skillReadFromTool(prisma as never, scoped, { name: "Briefing" })).toHaveProperty(
      "content",
    );
  });

  it("creates, reads, updates, and deletes user skills", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.\n2. List blockers.",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });
    expect(String(created.hint)).toContain("/Daily standup");

    const read = await skillReadFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(read).toMatchObject({
      name: "Daily standup",
      description: "Prepare standup notes",
      readOnly: false,
    });
    expect(String(read.content)).toContain("Summarize yesterday");

    const updated = await skillUpdateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Updated when-to-use",
    });
    expect(updated).toMatchObject({ ok: true, description: "Updated when-to-use" });

    const deleted = await skillDeleteFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(deleted).toEqual({ ok: true, name: "Daily standup" });
    expect(await skillReadFromTool(prisma as never, owner, { name: "Daily standup" })).toEqual({
      error: "Skill not found.",
    });
  });

  it("preserves typed quoted metadata and arrays through tool imports, edits and reads", async () => {
    const metadata = {
      detail: String.raw`C:\fixtures, "quoted"`,
      carriage: "first\rsecond",
      crlf: "first\r\nsecond\n",
      separators: "first\u2028middle\u2029tail",
      nul: "first\0second",
      backspace: "first\bsecond",
      blankLine: "first\n  \nsecond",
      tabOnly: "\t",
      nonbreakingOnly: "\u00a0",
      version: "1.10",
      enabled: "false",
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
      'enabled: "false"',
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
    const created = await skillCreateFromTool(prisma as never, owner, { content: raw });
    expect(created).toMatchObject({ ok: true });
    const skillId = String(created.id);
    const assertSaved = async (description: string, body: string) => {
      const read = await skillReadFromTool(prisma as never, owner, { skillId });
      expect(String(read.content)).not.toMatch(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Checks forbidden YAML output codepoints deliberately.
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ud800-\udfff\ufffe\uffff]/u,
      );
      const parsed = parseSkillMd(String(read.content));
      if ("error" in parsed) throw new Error(parsed.error);
      expect(parsed.frontmatter).toEqual({ ...metadata, name: "Fidelity recipe", description });
      expect(parsed.body).toBe(body);
    };
    await assertSaved("Original description", "# Original body\n");
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        skillId,
        description: "Updated description",
      }),
    ).toMatchObject({ ok: true });
    await assertSaved("Updated description", "# Original body\n");
    expect(
      await skillUpdateFromTool(prisma as never, owner, { skillId, body: "# Edited body\n" }),
    ).toMatchObject({ ok: true });
    await assertSaved("Updated description", "# Edited body\n");
  });

  it("preserves extra frontmatter keys on update", async () => {
    const content = buildSkillMd({
      name: "Review PR",
      description: "Review a pull request",
      body: "1. Read the diff.",
      frontmatter: { compatibility: "cursor", "allowed-tools": ["shell"] },
    });
    await skillCreateFromTool(prisma as never, owner, { content });
    await skillUpdateFromTool(prisma as never, owner, {
      name: "Review PR",
      body: "1. Read the diff.\n2. Leave comments.",
    });
    const read = await skillReadFromTool(prisma as never, owner, { name: "Review PR" });
    expect(String(read.content)).toContain("compatibility: cursor");
    expect(String(read.content)).toContain("Leave comments");
  });

  it("renames only via newName, not the name lookup key", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Original",
      description: "Keep name unless newName",
      body: "body",
    });
    const skillId = String(created.id);
    const mistyped = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      name: "Should not apply",
      description: "still original name",
    });
    expect(mistyped).toMatchObject({ ok: true, name: "Original" });

    const renamed = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      newName: "Renamed",
    });
    expect(renamed).toMatchObject({ ok: true, name: "Renamed" });
  });

  it("scopes list to the owner workspace and injects catalog lines", async () => {
    prisma = makePrisma([
      {
        id: "other-1",
        spaceId: "ws-2",
        userId: "user-2",
        name: "Other workspace skill",
        description: "not visible",
        content: buildSkillMd({
          name: "Other workspace skill",
          description: "not visible",
          body: "x",
        }),
        source: "user",
      },
    ]);
    await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "steps",
    });
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.map((row) => row.name)).toContain("Daily standup");
    expect(records.map((row) => row.name)).not.toContain("Other workspace skill");
    const catalog = formatSkillsCatalogInstruction(records);
    expect(catalog).toContain("- Daily standup: Prepare standup notes");
    expect(catalog).toContain("skill_read");
  });

  it("rejects update/delete for plugin and builtin skills", async () => {
    prisma = makePrisma([
      {
        id: "plugin-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Plugin recipe",
        description: "From a plugin",
        content: buildSkillMd({
          name: "Plugin recipe",
          description: "From a plugin",
          body: "do not edit",
        }),
        source: "plugin",
      },
    ]);
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Plugin recipe",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Plugin recipe" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
  });

  it("lets a Bot discover and read the T3 manual", async () => {
    const name = "T3 使用说明";
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(formatSkillsCatalogInstruction(records)).toContain(`- ${name}:`);
    const skill = await skillReadFromTool(prisma as never, owner, { name });
    expect(skill).toMatchObject({ name, source: "builtin", readOnly: true });
  });

  it("lets a Bot discover and read the PR closeout skill", async () => {
    const name = "PR 收尾规矩";
    const description = "交付 PR、给出审查或测试结论、决定能否合并之前读。";
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(formatSkillsCatalogInstruction(records)).toContain(`- ${name}: ${description}`);
    const skill = await skillReadFromTool(prisma as never, owner, { name });
    expect(skill).toMatchObject({ name, description, source: "builtin", readOnly: true });
  });

  it("omits the retired review skill from the catalog and tool", async () => {
    const name = "Code review workflow";
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(formatSkillsCatalogInstruction(records)).not.toContain(name);
    await expect(skillReadFromTool(prisma as never, owner, { name })).resolves.toEqual({
      error: "Skill not found.",
    });
  });

  it.each(["", "SKILL.md", "./SKILL.md"])(
    "reads the main builtin recipe with file %j",
    async (file) => {
      const name = "T3 使用说明";
      const skill = await skillReadFromTool(prisma as never, owner, { name });
      await expect(
        skillReadFromTool(prisma as never, owner, { name, file }),
      ).resolves.toMatchObject({
        name,
        content: skill.content,
      });
    },
  );

  it("documents T3 follow-ups, attachments, authorization, attribution and wakes", async () => {
    const content = String(
      (await skillReadFromTool(prisma as never, owner, { name: "T3 使用说明" })).content,
    );
    expect(content).toContain("t3_thread_send 发到原会话");
    expect(content).toContain("先带 t3ThreadId 列出附件，再带 t3ThreadId 和 t3AttachmentId 发送");
    expect(content).toContain("runtimeMode 被拒时，请主人到 T3 重新授权。");
    expect(content).toContain("Co-Authored-By: CogineBot <noreply@cogine.bot>");
    expect(content).toContain("T3 会话完成或需要输入时，平台会叫醒你。");
    expect(content).not.toMatch(/pull_request_read|pull_request_list|ci_logs|t3_thread_wait/);
  });

  it("ships builtin skills as valid, readable, read-only SKILL.md records", async () => {
    expect(BUILTIN_AGENT_SKILLS.map((skill) => skill.name)).toContain("Interrogate");
    for (const skill of BUILTIN_AGENT_SKILLS) {
      const parsed = parseSkillMd(skill.content);
      expect(parsed).toMatchObject({ name: skill.name, description: skill.description });
      // / picker truncates at 72; keep descriptions short so "review only" stays visible.
      expect(skill.description.length).toBeLessThanOrEqual(72);
    }

    const records = await listAgentSkillRecords(prisma as never, owner);
    const interrogate = records.find((row) => row.name === "Interrogate");
    expect(interrogate).toMatchObject({
      id: "builtin:Interrogate",
      source: "builtin",
      readOnly: true,
    });
    expect(formatSkillsCatalogInstruction(records)).toContain("- Interrogate:");
    expect(formatSkillsCatalogInstruction(records)).toContain("Review only");

    const read = await skillReadFromTool(prisma as never, owner, { name: "interrogate" });
    expect(read).toMatchObject({ name: "Interrogate", source: "builtin", readOnly: true });
    expect(String(read.content)).toContain("Do not modify files");

    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: "interrogate",
        description: "shadow the builtin",
        body: "steps",
      }),
    ).toEqual({ error: 'A skill named "Interrogate" already exists.' });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Interrogate" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
  });

  it.each(["interrogate", " Interrogate "])("preserves a saved skill named %j", async (name) => {
    prisma = makePrisma([
      {
        id: "legacy-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description: "my review recipe",
        content: buildSkillMd({
          name,
          description: "my review recipe",
          body: "my steps",
        }),
        source: "user",
      },
    ]);

    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.filter((skill) => skill.name.trim().toLowerCase() === "interrogate")).toEqual([
      expect.objectContaining({ id: "legacy-1", source: "user", readOnly: false }),
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "Interrogate" })).toMatchObject({
      name,
      source: "user",
      readOnly: false,
    });
    expect(await skillReadFromTool(prisma as never, owner, { skillId: "legacy-1" })).toMatchObject({
      name,
      source: "user",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "still mine",
      }),
    ).toMatchObject({ ok: true });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Interrogate" })).toEqual({
      ok: true,
      name: name.trim(),
    });
  });

  it("rejects oversized skill content", async () => {
    const body = "x".repeat(100_001);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Huge",
      description: "too big",
      body,
    });
    expect(created).toMatchObject({ error: expect.stringContaining("at most") });
  });

  it("requires an exact id when visible skill names differ only in case or whitespace", async () => {
    prisma = makePrisma([
      {
        id: "one",
        ...owner,
        name: "Review",
        description: "First recipe",
        content: "first",
        source: "user",
      },
      {
        id: "two",
        ...owner,
        name: " review ",
        description: "Second recipe",
        content: "second",
        source: "plugin",
      },
      {
        id: "foreign",
        spaceId: "other-space",
        userId: owner.userId,
        name: "Review",
        description: "Private",
        content: "private",
        source: "user",
      },
    ]);

    expect(await skillReadFromTool(prisma as never, owner, { name: " REVIEW " })).toEqual({
      error: "Multiple skills match this name. Use an exact skillId.",
    });
    expect(await skillReadFromTool(prisma as never, owner, { skillId: "two" })).toEqual({
      name: " review ",
      description: "Second recipe",
      content: "second",
      source: "plugin",
      readOnly: true,
    });
  });

  it("rechecks exact-id ownership and never falls back to a supplied name", async () => {
    prisma = makePrisma([
      {
        id: "one",
        ...owner,
        name: "Review",
        description: "Owned",
        content: "unchanged\r\nbody\n",
        source: "user",
      },
      {
        id: "foreign",
        spaceId: owner.spaceId,
        userId: "other-user",
        name: " review ",
        description: "Private",
        content: "private",
        source: "user",
      },
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "review" })).toMatchObject({
      content: "unchanged\r\nbody\n",
    });
    expect(
      await skillReadFromTool(prisma as never, owner, { skillId: "foreign", name: "Review" }),
    ).toEqual({ error: "Skill not found." });
    prisma._store[0]!.userId = "other-user";
    expect(
      await skillReadFromTool(prisma as never, owner, { skillId: "one", name: "Review" }),
    ).toEqual({ error: "Skill not found." });
    expect(prisma.agentSkill.findMany).toHaveBeenCalledExactlyOnceWith({
      where: expect.objectContaining({ ...owner, OR: expect.any(Array) }),
      select: { id: true, name: true },
    });
  });

  it("lists attached paths and returns only the requested file from the authorized skill", async () => {
    prisma = makePrisma([
      {
        id: "attached",
        ...owner,
        name: "Reference",
        description: "Review",
        content: "Use the list of reference paths",
        source: "plugin",
        files: {
          "templates/welcome.md": "中文\r\n\n",
          "references/blank.txt": "",
        },
      },
    ]);
    const input = { skillId: "attached" };
    expect(await skillReadFromTool(prisma as never, owner, input)).toMatchObject({
      content: "Use the list of reference paths",
      files: ["references/blank.txt", "templates/welcome.md"],
    });
    expect(
      await skillReadFromTool(prisma as never, owner, {
        ...input,
        file: "./templates/welcome.md",
      }),
    ).toEqual({ name: "Reference", file: "templates/welcome.md", content: "中文\r\n\n" });
    expect(
      await skillReadFromTool(prisma as never, owner, {
        ...input,
        file: "references/blank.txt",
      }),
    ).toMatchObject({ content: "" });
    expect(
      await skillReadFromTool(prisma as never, owner, {
        ...input,
        file: "constructor",
      }),
    ).toEqual({
      error: "File not found in this skill.",
      files: ["references/blank.txt", "templates/welcome.md"],
    });
    for (const file of [
      "../notes.md",
      "/notes.md",
      "c:/notes.md",
      "a\\notes.md",
      "%2e%2e/notes.md",
      "./",
      2,
    ]) {
      expect(await skillReadFromTool(prisma as never, owner, { ...input, file })).toEqual({
        error: "file must be a relative path within this skill.",
      });
    }
    expect(prisma.agentSkill.findFirst).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        id: "attached",
        ...owner,
        OR: expect.any(Array),
      }),
      select: { id: true, name: true, description: true, source: true, content: true, files: true },
    });
    prisma.agentSkill.findFirst.mockResolvedValueOnce(null);
    expect(
      await skillReadFromTool(prisma as never, owner, {
        ...input,
        file: "templates/welcome.md",
      }),
    ).toEqual({ error: "Skill not found." });
  });

  it("rejects overlong skill names on structured create and rename", async () => {
    const longName = "N".repeat(81);
    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: longName,
        description: "ok description",
        body: "steps",
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });

    await skillCreateFromTool(prisma as never, owner, {
      name: "Short",
      description: "ok description",
      body: "steps",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Short",
        newName: longName,
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });
  });
});
