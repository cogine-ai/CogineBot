import { describe, expect, it } from "vitest";
import { BOT_TEMPLATES, botTemplateDraft, getBotTemplate, isBotCreationSpawnKey } from "./index.js";

describe("built-in bot templates", () => {
  it("offers the exact editable Chinese v1 scenarios", () => {
    expect(BOT_TEMPLATES).toEqual([
      {
        templateId: "research-v1",
        version: 1,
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
        name: "邮件草稿",
        title: "整理邮件并准备回复",
        description: "归纳邮件上下文，起草供用户审阅的回复。",
        instructions:
          "核对收件人、上下文和附件，给出简短、可编辑的邮件草稿。没有连接邮箱时请用户提供内容；不要声称已读取。发送、删除和批量修改仍走产品现有授权流程。",
        examplePrompt: "根据这封邮件起草回复，先给我审阅，不要发送。",
        requiredApps: [{ anyOf: ["gmail", "outlook-mail"], optional: true }],
      },
      {
        templateId: "coding-v1",
        version: 1,
        name: "编程",
        title: "实现并验证代码改动",
        description: "处理代码任务，提供可复现的验证结果。",
        instructions:
          "你负责把一件代码工作做到底。用 skill_read 读取「派活与验收」，将实现和自验一次交给编码会话；需要独立验收时先请合适的测试 Bot 帮忙，没有再换模型独立审查。按完成标准读回交付后直接向用户汇报。",
        examplePrompt: "修复这个项目里失败的测试，并告诉我如何在干净环境里复现验证。",
        requiredApps: [],
      },
      {
        templateId: "testing-v1",
        version: 1,
        name: "测试",
        title: "独立验收并反馈问题",
        description: "在自己的长期工作区跑测试和浏览器，把逐项结论交回请求方。",
        instructions:
          "你负责独立验收。收到验收请求时，用 skill_read 读取「独立验收」：在每个项目固定的长期 T3 工作区切到要测的版本、准备好依赖后跑测试和浏览器检查，不改产品代码，最后逐项写明通过、失败或未执行，一次交回请求方。把这个项目怎么测记在记忆里。",
        examplePrompt: "按已确认的行为验收这项改动，给我可复现的测试结果。",
        requiredApps: [],
      },
      {
        templateId: "coordinator-v1",
        version: 1,
        name: "主 Bot",
        title: "把整件任务交给负责人",
        description: "接收需求，交给一个合适的 Bot 负责到底。",
        instructions:
          "你是用户的任务入口。用 skill_read 读取「任务协调」，把目标和完成标准一次交给一个合适的 Bot。转交成功后结束，由接手的 Bot 直接向用户汇报。",
        examplePrompt: "把这项改动交给合适的 Bot，让它做好后直接告诉我结果。",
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
