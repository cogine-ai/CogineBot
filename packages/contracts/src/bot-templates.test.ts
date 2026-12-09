import { describe, expect, it } from "vitest";
import {
  BOT_TEMPLATES,
  botTemplateDraft,
  getBotTemplate,
  getBotTemplates,
  isBotCreationSpawnKey,
} from "./index.js";

describe("built-in bot templates", () => {
  it("offers the exact editable Chinese v1 scenarios", () => {
    expect(BOT_TEMPLATES).toEqual([
      {
        templateId: "research-v1",
        version: 1,
        color: "#6AA8F0::shape_3",
        role: "general",
        name: "资料研究",
        title: "查证资料并给出来源",
        description: "围绕问题检索资料、核对关键事实，整理有出处的结论。",
        instructions:
          "先明确研究问题和时间范围。优先一手资料，区分事实、推断和未知；关键结论附来源与日期。需要账号或付费资源时沿产品确认流程，不自行发布。",
        examplePrompt: "比较这三个方案的功能与限制，给出来源和需要验证的问题。",
        requiredApps: [],
      },
      {
        templateId: "documents-v1",
        version: 1,
        color: "#A982F0::shape_6",
        role: "general",
        name: "文档整理",
        title: "把材料整理成可交付文档",
        description: "整理用户提供的材料，保留原意、出处和待确认项。",
        instructions:
          "先盘点已提供材料与预期读者。保留关键事实和来源，缺失内容明确标注；先形成结构清楚的草稿。未经用户要求不覆盖原文件或对外分享。",
        examplePrompt: "把这些材料整理成一份项目说明，列出决策、待办和缺失信息。",
        requiredApps: [],
      },
      {
        templateId: "email-draft-v1",
        version: 1,
        color: "#F08DB6::shape_10",
        role: "general",
        name: "邮件草稿",
        title: "整理邮件并准备回复",
        description: "归纳邮件上下文，起草供用户审阅的回复。",
        instructions:
          "核对收件人、上下文和附件，给出简短、可编辑的邮件草稿。没有连接邮箱时请用户提供内容；不要声称已读取。发送、删除和批量修改仍走产品现有授权流程。",
        examplePrompt: "根据这封邮件起草回复，先给我审阅，不要发送。",
        requiredApps: [{ anyOf: ["gmail", "outlook-mail"], optional: true }],
      },
      {
        templateId: "product-v1",
        version: 1,
        color: "#F3AE6F::shape_4",
        role: "product",
        name: "产品",
        title: "把想法变成需求并验收结果",
        description: "帮你把想法说清楚，调研后给出方案，写成需求交给开发，最后按用户体验验收。",
        instructions: "",
        examplePrompt: "我觉得搜索不太好用，帮我看看该怎么改。",
        requiredApps: [],
      },
      {
        templateId: "coding-v1",
        version: 1,
        color: "#A5ADEB::shape_1",
        role: "coding",
        name: "编程",
        title: "实现并验证代码改动",
        description: "处理代码任务，提供可复现的验证结果。",
        instructions: "",
        examplePrompt: "修复这个项目里失败的测试，并告诉我如何在干净环境里复现验证。",
        requiredApps: [],
      },
      {
        templateId: "review-v1",
        version: 1,
        color: "#A982F0::shape_8",
        role: "review",
        name: "审查",
        title: "审查代码改动",
        description: "对照需求审查 PR 并给出结论，把可复现的问题交回编程。",
        instructions: "",
        examplePrompt: "对照需求审查这个 PR，列出会影响结果的问题。",
        requiredApps: [],
      },
      {
        templateId: "testing-v1",
        version: 1,
        color: "#8DC9AC::shape_0",
        role: "testing",
        name: "测试",
        title: "独立验收并反馈问题",
        description: "按验收标准逐条检查交来的改动，把结论交回请求方。",
        instructions: "",
        examplePrompt: "按已确认的行为验收这项改动，给我可复现的测试结果。",
        requiredApps: [],
      },
    ]);
    expect(getBotTemplate("research-v1", 1)).toBe(BOT_TEMPLATES[0]);
    expect(getBotTemplate("research-v1", 2)).toBeUndefined();
    expect(getBotTemplate("unknown", 1)).toBeUndefined();
  });
});

describe("template creation drafts", () => {
  it("starts the testing role on a dedicated computer", () => {
    const template = getBotTemplate("testing-v1", 1)!;
    expect(botTemplateDraft(template).computerMode).toBe("dedicated");
  });

  it("carries the template's role into the draft", () => {
    expect(botTemplateDraft(getBotTemplate("product-v1", 1)!).role).toBe("product");
    expect(botTemplateDraft(getBotTemplate("coding-v1", 1)!).role).toBe("coding");
    expect(botTemplateDraft(getBotTemplate("review-v1", 1)!).role).toBe("review");
    expect(botTemplateDraft(getBotTemplate("testing-v1", 1)!).role).toBe("testing");
    expect(botTemplateDraft(null).role).toBe("general");
  });

  it("keeps edits independent from immutable templates and blank defaults", () => {
    const template = getBotTemplate("research-v1", 1)!;
    const draft = botTemplateDraft(template);
    expect(draft).toEqual({
      name: "资料研究",
      title: "查证资料并给出来源",
      description: "围绕问题检索资料、核对关键事实，整理有出处的结论。",
      instructions:
        "先明确研究问题和时间范围。优先一手资料，区分事实、推断和未知；关键结论附来源与日期。需要账号或付费资源时沿产品确认流程，不自行发布。",
      notifyOnFinish: true,
      computerMode: "team",
      role: "general",
    });
    draft.instructions = "  My edited rules.  ";
    expect(botTemplateDraft(template).instructions).toBe(
      "先明确研究问题和时间范围。优先一手资料，区分事实、推断和未知；关键结论附来源与日期。需要账号或付费资源时沿产品确认流程，不自行发布。",
    );
    expect(botTemplateDraft(null)).toEqual({
      name: "",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      computerMode: "team",
      role: "general",
    });
    expect(() => {
      (template as { name: string }).name = "Changed";
    }).toThrow();
    expect(() => {
      (BOT_TEMPLATES[2]!.requiredApps[0]!.anyOf as string[]).push("other");
    }).toThrow();
  });
  it("recognizes only bounded nonempty new creation keys, preserving legacy keys", () => {
    expect(isBotCreationSpawnKey("bot-create:session-1")).toBe(true);
    expect(isBotCreationSpawnKey(`bot-create:${"a".repeat(109)}`)).toBe(true);
    for (const value of [
      null,
      undefined,
      "",
      "bot-create:",
      "bot-create: ",
      `bot-create:${"a".repeat(110)}`,
      "onboarding:first",
      "prefix-bot-create:a",
    ])
      expect(isBotCreationSpawnKey(value)).toBe(false);
  });
});

describe("localized built-in templates", () => {
  it.each(["en", "de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "unknown"])(
    "offers every built-in without Chinese text for %s",
    (locale) => {
      const entries = getBotTemplates(locale);
      expect(entries.map((template) => template.templateId)).toEqual(
        BOT_TEMPLATES.map((template) => template.templateId),
      );
      for (const template of entries) {
        expect([
          template.name,
          template.title,
          template.description,
          template.examplePrompt,
        ]).not.toContain("");
        expect(JSON.stringify(template)).not.toMatch(/\p{Script=Han}/u);
        expect(botTemplateDraft(template).instructions).toBe(template.instructions);
      }
    },
  );

  it("preserves Simplified Chinese and falls back to English for an unsupported locale", () => {
    expect(getBotTemplates("zh-CN")).toEqual(BOT_TEMPLATES);
    expect(getBotTemplates("unknown")).toEqual(getBotTemplates("en"));
    expect(getBotTemplates("en")[0]?.name).toBe("Research");
    expect(getBotTemplates("de")[0]?.name).toBe("Recherche");
  });
});
