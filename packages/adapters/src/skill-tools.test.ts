import { getBotTemplate } from "@rakazo/contracts";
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

  it.each([
    ["coding-v1", "派活与验收"],
    ["testing-v1", "独立验收"],
    ["coordinator-v1", "任务协调"],
  ])("lets a new %s bot discover and read %s", async (templateId, name) => {
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(formatSkillsCatalogInstruction(records)).toContain(`- ${name}:`);
    const skill = await skillReadFromTool(prisma as never, owner, { name });
    expect(skill).toMatchObject({ name, source: "builtin", readOnly: true });
    expect(getBotTemplate(templateId, 1)?.instructions).toContain(`skill_read 读取「${name}」`);
  });

  it.each(["", "SKILL.md", "./SKILL.md"])(
    "reads the main builtin recipe with file %j",
    async (file) => {
      const name = "派活与验收";
      const skill = await skillReadFromTool(prisma as never, owner, { name });
      await expect(
        skillReadFromTool(prisma as never, owner, { name, file }),
      ).resolves.toMatchObject({
        name,
        content: skill.content,
      });
    },
  );

  async function manual(name: string) {
    return String((await skillReadFromTool(prisma as never, owner, { name })).content);
  }

  it("tells the dispatcher how to word the launch message and the attribution", async () => {
    const content = await manual("派活与验收");
    const trailer = "Co-Authored-By: CogineBot <noreply@cogine.bot>";
    const attribution = "Dispatched by CogineBot.";

    expect(content).toContain("编号的完成标准");
    expect(content).toContain(`每个提交说明的最后一行加 ${trailer}`);
    expect(content).toContain(`PR 描述末尾另起一行写 ${attribution}`);
    expect(content).toContain("接续已有 PR 时先记录其当前 head");
    expect(content).toContain("可直接复制的复现命令和退出状态");
    expect(content).toContain("核对实际 PR、完整 head、检查和提交");
  });

  it("names the work each manual is for, so a Bot with no owner instructions finds it", async () => {
    const records = await listAgentSkillRecords(prisma as never, owner);
    const describe = (name: string) => records.find((row) => row.name === name)?.description ?? "";
    expect(describe("派活与验收")).toMatch(/改代码|修 bug|开 PR/);
    expect(describe("派活与验收")).toContain("T3");
    expect(describe("独立验收")).toMatch(/验证|验收/);
    expect(describe("独立验收")).toContain("T3");
  });

  it("gives the model selection and workspace shapes the launch tool takes", async () => {
    for (const name of ["派活与验收", "独立验收"]) {
      const content = await manual(name);
      expect(content).toContain("modelSelection");
      expect(content).toContain("{instanceId, model, options}");
      expect(content).toContain("providerInstanceId");
      expect(content).toContain("reasoningEffort");
      expect(content).toContain("workspaceStrategy");
      expect(content).toContain('"type":"worktree"');
      expect(content).toContain("不写 branch");
    }
  });

  it("reads PR and CI state through tools that work outside a T3 thread", async () => {
    const content = await manual("派活与验收");
    expect(content).toContain("list_thread_pull_requests");
    expect(content).toContain("ci_logs");
    // These two need a T3 thread of their own, so they always fail from the Bot.
    expect(content).toMatch(/pull_request_read、pull_request_list[^\n]*(失败|不能|不要)/);
    expect(content).not.toContain("pass threadId");
    expect(content).not.toContain("Pass threadId");
    // What the Bot cannot read itself it asks the coding session for.
    expect(content).toContain("t3_thread_send");
    expect(content).toMatch(/head[^\n]*合并状态[^\n]*检查/);
    expect(content).toContain("读不到");
  });

  it("tells the verifier how to keep and reuse one worktree per project", async () => {
    const content = await manual("独立验收");
    expect(content).toContain('{"type":"worktree","baseRef":');
    expect(content).toContain("不写 branch");
    expect(content).toContain("t3_thread_read");
    expect(content).toContain("记进记忆");
    expect(content).toContain('{"type":"existing_worktree","worktreePath":');
    expect(content).toContain("git worktree list");
    expect(content).toContain("branch 只是记录用的元数据");
    expect(content).toContain("git checkout --detach");
    expect(content).toContain("完整 head");
    expect(content).toContain("安装或刷新依赖");
    expect(content).toContain("路径已经不存在");
    expect(content).not.toContain("branch_already_exists");
  });

  it("tells the verifier how to write the request to the executor and the verdict", async () => {
    const content = await manual("独立验收");
    for (const part of [
      "这个项目怎么测",
      "不修改产品代码和现有断言",
      "通过、失败或未执行",
      "可直接复制的复现命令",
      "退出码",
      "full-access",
      "orchestrator_capabilities",
      "t3_project_list",
      "t3_pending_request",
      "schedule_cancel",
      "只写 NO_RESPONSE",
    ])
      expect(content).toContain(part);
  });

  it("keeps who reports, when to tell the owner and what to verify out of the manuals", async () => {
    // Conduct and role identity are built in; the manuals only say how to call the tools.
    for (const name of ["派活与验收", "独立验收"]) {
      const content = await manual(name);
      for (const behavior of [
        "你是这件代码工作的负责人",
        "任务和汇报始终由你负责",
        "派活后立即结束本轮",
        "任务状态有实质变化就告诉用户",
        "告诉用户任务大约多久完成",
        "用白话一两句",
        "有多个任务时各说各的",
        "你只做这一件事",
        "不把活再转给别的 Bot",
        "不直接告诉用户",
        "结论只发一次",
        "先找队友",
        "与实际写代码不同",
      ])
        expect(content).not.toContain(behavior);
    }
  });

  it.each([["任务协调", "确认成功转交后", "由接手 Bot 直接向用户报告"]])(
    "describes the expected ownership and handback in %s",
    async (name, stage, evidence) => {
      const content = await manual(name);
      expect(content).toContain(stage);
      expect(content).toContain(evidence);
    },
  );

  it("drives the coding session with native T3 tools and bounds follow-up", async () => {
    const content = await manual("派活与验收");
    for (const tool of [
      "orchestrator_capabilities",
      "t3_project_list",
      "t3_thread_launch",
      "t3_thread_read",
      "t3_thread_search",
      "t3_thread_send",
      "t3_thread_wait",
      "t3_thread_interrupt",
      "t3_pending_request",
      "list_thread_pull_requests",
      "ci_logs",
      "schedule_create",
      "schedule_update",
      "schedule_list",
      "schedule_cancel",
      "message_bot",
    ]) {
      expect(content).toContain(tool);
    }
    expect(content).toContain('runtimeMode 设为 "full-access"');
    expect(content).toContain("outputSchema");
    expect(content).toContain("untilOutput: true");
    expect(content).toContain("不要用它阻塞等待");
    expect(content).toContain("兜底");
    // Verification request to a teammate: a plain request, never a handoff.
    expect(content).toContain("不设 handoff");
    expect(content).toContain("不用追问");
    expect(content).toContain("只读审查");
    expect(content).toContain("最多两轮");
    expect(content).toContain("只有用户能在 T3 里给");
    // The wrapper tools are not part of the native flow.
    expect(content).not.toMatch(/execution_(targets|launch|result)|cloud_agent_/);
    expect(content).not.toContain("默认不把工作、验收或汇报转交另一个 Bot");
    const coordinator = await manual("任务协调");
    expect(coordinator).toContain("handoff: true");
    expect(coordinator).toContain("然后结束当前工作");
  });

  it("keeps several T3 tasks and their check timers apart", async () => {
    const content = await manual("派活与验收");
    expect(content).toContain("同一时间可能有多个 T3 任务");
    expect(content).toContain("t3ThreadId");
    expect(content).toContain("每个任务只保留一个检查");
    expect(content).not.toContain("T3 check:<threadId>");
    expect(content).toContain("这个任务还在等待的检查");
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
