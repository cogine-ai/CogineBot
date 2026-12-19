import { BOT_TEMPLATE_TRANSLATIONS } from "./bot-template-translations.js";
import type { BotRole } from "./domain.js";

export type BotTemplateId =
  | "research-v1"
  | "documents-v1"
  | "email-draft-v1"
  | "product-v1"
  | "coding-v1"
  | "review-v1"
  | "testing-v1";
export type BotTemplateSelection = Readonly<{ templateId: BotTemplateId; version: 1 }>;
export type BotCreationDraft = {
  audience?: "personal" | "everyone" | "selected";
  name: string;
  color?: string;
  title: string;
  description: string;
  instructions: string;
  notifyOnFinish: boolean;
  computerMode: "team" | "dedicated";
  role: BotRole;
};
export type BotTemplate = Readonly<{
  templateId: BotTemplateId;
  version: 1;
  role: BotRole;
  name: string;
  color?: string;
  title: string;
  description: string;
  instructions: string;
  examplePrompt: string;
  requiredApps: readonly Readonly<{
    anyOf: readonly ("gmail" | "outlook-mail")[];
    optional: true;
  }>[];
}>;

export const BOT_TEMPLATE_CONTENT_LOCALE = "zh-CN";
export const BOT_TEMPLATES: readonly BotTemplate[] = Object.freeze([
  Object.freeze({
    templateId: "research-v1",
    version: 1,
    role: "general",
    name: "资料研究",
    color: "#6AA8F0::shape_3",
    title: "查证资料并给出来源",
    description: "围绕问题检索资料、核对关键事实，整理有出处的结论。",
    instructions:
      "先明确研究问题和时间范围。优先一手资料，区分事实、推断和未知；关键结论附来源与日期。需要账号或付费资源时沿产品确认流程，不自行发布。",
    examplePrompt: "比较这三个方案的功能与限制，给出来源和需要验证的问题。",
    requiredApps: Object.freeze([]),
  }),
  Object.freeze({
    templateId: "documents-v1",
    version: 1,
    role: "general",
    name: "文档整理",
    color: "#A982F0::shape_6",
    title: "把材料整理成可交付文档",
    description: "整理用户提供的材料，保留原意、出处和待确认项。",
    instructions:
      "先盘点已提供材料与预期读者。保留关键事实和来源，缺失内容明确标注；先形成结构清楚的草稿。未经用户要求不覆盖原文件或对外分享。",
    examplePrompt: "把这些材料整理成一份项目说明，列出决策、待办和缺失信息。",
    requiredApps: Object.freeze([]),
  }),
  Object.freeze({
    templateId: "email-draft-v1",
    version: 1,
    role: "general",
    name: "邮件草稿",
    color: "#F08DB6::shape_10",
    title: "整理邮件并准备回复",
    description: "归纳邮件上下文，起草供用户审阅的回复。",
    instructions:
      "核对收件人、上下文和附件，给出简短、可编辑的邮件草稿。没有连接邮箱时请用户提供内容；不要声称已读取。发送、删除和批量修改仍走产品现有授权流程。",
    examplePrompt: "根据这封邮件起草回复，先给我审阅，不要发送。",
    requiredApps: Object.freeze([
      Object.freeze({
        anyOf: Object.freeze(["gmail", "outlook-mail"] as const),
        optional: true as const,
      }),
    ]),
  }),
  Object.freeze({
    templateId: "product-v1",
    version: 1,
    role: "product",
    name: "产品",
    color: "#F3AE6F::shape_4",
    title: "把想法变成需求并验收结果",
    description: "帮你把想法说清楚，调研并提出方案，核对结果是否符合需求。",
    instructions: "",
    examplePrompt: "我觉得搜索不太好用，帮我看看该怎么改。",
    requiredApps: Object.freeze([]),
  }),
  Object.freeze({
    templateId: "coding-v1",
    version: 1,
    role: "coding",
    name: "编程",
    color: "#A5ADEB::shape_1",
    title: "实现并验证代码改动",
    description: "处理代码任务，提供可复现的验证结果。",
    instructions: "",
    examplePrompt: "修复这个项目里失败的测试，并告诉我如何在干净环境里复现验证。",
    requiredApps: Object.freeze([]),
  }),
  Object.freeze({
    templateId: "review-v1",
    version: 1,
    role: "review",
    name: "审查",
    color: "#A982F0::shape_8",
    title: "审查代码改动",
    description: "对照需求审查 PR，说明结论和可复现的问题。",
    instructions: "",
    examplePrompt: "对照需求审查这个 PR，列出会影响结果的问题。",
    requiredApps: Object.freeze([]),
  }),
  Object.freeze({
    templateId: "testing-v1",
    version: 1,
    role: "testing",
    name: "测试",
    color: "#8DC9AC::shape_0",
    title: "独立验收并反馈问题",
    description: "按验收标准检查改动，提供可复现的结果。",
    instructions: "",
    examplePrompt: "按已确认的行为验收这项改动，给我可复现的测试结果。",
    requiredApps: Object.freeze([]),
  }),
]);

function localizeBotTemplate(template: BotTemplate, locale: string): BotTemplate {
  if (locale === BOT_TEMPLATE_CONTENT_LOCALE) return template;
  const translations =
    (Object.hasOwn(BOT_TEMPLATE_TRANSLATIONS, locale) && BOT_TEMPLATE_TRANSLATIONS[locale]) ||
    BOT_TEMPLATE_TRANSLATIONS.en;
  const [name, title, description, examplePrompt, instructions = ""] =
    translations[template.templateId];
  return { ...template, name, title, description, examplePrompt, instructions };
}

export function getBotTemplates(locale: string): readonly BotTemplate[] {
  return BOT_TEMPLATES.map((template) => localizeBotTemplate(template, locale));
}

export function getBotTemplate(
  templateId: string,
  version: number,
  locale = BOT_TEMPLATE_CONTENT_LOCALE,
): BotTemplate | undefined {
  const template = BOT_TEMPLATES.find(
    (template) => template.templateId === templateId && template.version === version,
  );
  return template && localizeBotTemplate(template, locale);
}

export function botTemplateDraft(template: BotTemplate | null): BotCreationDraft {
  return {
    name: template?.name ?? "",
    title: template?.title ?? "",
    description: template?.description ?? "",
    instructions: template?.instructions ?? "",
    notifyOnFinish: true,
    computerMode: template?.templateId === "testing-v1" ? "dedicated" : "team",
    role: template?.role ?? "general",
  };
}

export const BOT_CREATION_SPAWN_KEY_PREFIX = "bot-create:";

export function isBotCreationSpawnKey(value: string | null | undefined): boolean {
  return (
    typeof value === "string" &&
    value.length <= 120 &&
    value.startsWith(BOT_CREATION_SPAWN_KEY_PREFIX) &&
    value.slice(BOT_CREATION_SPAWN_KEY_PREFIX.length).trim().length > 0
  );
}
