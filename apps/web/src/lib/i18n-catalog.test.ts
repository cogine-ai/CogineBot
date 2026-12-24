import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "@babel/core";
import { i18n } from "@lingui/core";
import { beforeEach, describe, expect, it } from "vitest";
import de from "../../scripts/translations-de.json";
import es from "../../scripts/translations-es.json";
import hi from "../../scripts/translations-hi.json";
import ko from "../../scripts/translations-ko.json";
import ptBR from "../../scripts/translations-pt-BR.json";
import tr from "../../scripts/translations-tr.json";
import zhCN from "../../scripts/translations-zh-CN.json";

describe("lingui catalogs", () => {
  beforeEach(() => {
    i18n.load("en", {});
    i18n.activate("en");
  });

  it("translates the pending computer label in the Chinese catalog", () => {
    const catalog = readFileSync(
      fileURLToPath(new URL("../locales/zh-CN/messages.po", import.meta.url)),
      "utf8",
    );
    expect(catalog).toContain(
      'msgctxt "computer takeover"\nmsgid "Needs you"\nmsgstr "需要你接管"',
    );
    expect(catalog).toContain('msgid "Needs you"\nmsgstr ""');
    const english = readFileSync(
      fileURLToPath(new URL("../locales/en/messages.po", import.meta.url)),
      "utf8",
    );
    expect(english).toContain('msgctxt "computer takeover"\nmsgid "Needs you"\nmsgstr "Needs you"');
  });

  it("translates the sidebar owner attention prefix without changing the work title", () => {
    const catalog = readFileSync(
      fileURLToPath(new URL("../locales/zh-CN/messages.po", import.meta.url)),
      "utf8",
    );
    expect(catalog).toContain('msgid "Needs you: {0}"\nmsgstr "需要你：{0}"');
  });

  it("translates all ticket status and priority labels in Simplified Chinese", () => {
    const catalog = readFileSync(new URL("../locales/zh-CN/messages.po", import.meta.url), "utf8");
    for (const [source, translation] of Object.entries({
      "To do": "待处理",
      "In progress": "进行中",
      "In review": "审核中",
      Blocked: "卡住",
      Done: "完成",
      "Won't do": "不做",
      Low: "低",
      Normal: "普通",
      High: "高",
      Urgent: "紧急",
    })) {
      expect(catalog.includes(`msgid "${source}"\nmsgstr "${translation}"`), source).toBe(true);
    }
  });

  it("falls back to the English source message when a translation is missing", () => {
    i18n.load("de", {});
    i18n.activate("de");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("Settings");
    expect(
      i18n._({
        id: "Cancel new bot",
        message: "Cancel new bot",
      }),
    ).toBe("Cancel new bot");
  });

  it("formats ICU cron-style messages with reordered placeholders", () => {
    i18n.load("de", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "alle {intervalAmountSelect} {intervalUnitSelect}",
      "at {timeSelect}": "um {timeSelect}",
    });
    i18n.activate("de");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "minutes" },
      }),
    ).toBe("alle 5 minutes");
    expect(
      i18n._({
        id: "at {timeSelect}",
        message: "at {timeSelect}",
        values: { timeSelect: "9:00 AM" },
      }),
    ).toBe("um 9:00 AM");

    i18n.load("ko", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "{intervalAmountSelect} {intervalUnitSelect}마다",
      "at {timeSelect}": "{timeSelect}에",
    });
    i18n.activate("ko");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "분" },
      }),
    ).toBe("5 분마다");

    i18n.load("tr", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "her {intervalAmountSelect} {intervalUnitSelect}",
      "at {timeSelect}": "saat {timeSelect}",
    });
    i18n.activate("tr");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "dakika" },
      }),
    ).toBe("her 5 dakika");
    expect(
      i18n._({
        id: "at {timeSelect}",
        message: "at {timeSelect}",
        values: { timeSelect: "09:00" },
      }),
    ).toBe("saat 09:00");

    i18n.load("hi", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "हर {intervalAmountSelect} {intervalUnitSelect}",
      "at {timeSelect}": "{timeSelect} बजे",
    });
    i18n.activate("hi");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "मिनट" },
      }),
    ).toBe("हर 5 मिनट");
    expect(
      i18n._({
        id: "at {timeSelect}",
        message: "at {timeSelect}",
        values: { timeSelect: "09:00" },
      }),
    ).toBe("09:00 बजे");

    i18n.load("zh-CN", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "每 {intervalAmountSelect} {intervalUnitSelect}",
      "at {timeSelect}": "{timeSelect}",
      "{0, plural, one {# model} other {# models}}": "{0, plural, one {# 个模型} other {# 个模型}}",
      "{botName} · {0, plural, one {# peer} other {# peers}}":
        "{botName} · {0, plural, one {# 个同事 Bot} other {# 个同事 Bot}}",
    });
    i18n.activate("zh-CN");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "分钟" },
      }),
    ).toBe("每 5 分钟");
    expect(
      i18n._({
        id: "at {timeSelect}",
        message: "at {timeSelect}",
        values: { timeSelect: "09:00" },
      }),
    ).toBe("09:00");
    expect(
      i18n._({
        id: "{0, plural, one {# model} other {# models}}",
        message: "{0, plural, one {# model} other {# models}}",
        values: { 0: 1 },
      }),
    ).toBe("1 个模型");
    expect(
      i18n._({
        id: "{0, plural, one {# model} other {# models}}",
        message: "{0, plural, one {# model} other {# models}}",
        values: { 0: 3 },
      }),
    ).toBe("3 个模型");
    expect(
      i18n._({
        id: "{botName} · {0, plural, one {# peer} other {# peers}}",
        message: "{botName} · {0, plural, one {# peer} other {# peers}}",
        values: { botName: "Scout", 0: 2 },
      }),
    ).toBe("Scout · 2 个同事 Bot");

    i18n.load("es", {
      "every {intervalAmountSelect} {intervalUnitSelect}":
        "cada {intervalAmountSelect} {intervalUnitSelect}",
      "at {timeSelect}": "a las {timeSelect}",
    });
    i18n.activate("es");
    expect(
      i18n._({
        id: "every {intervalAmountSelect} {intervalUnitSelect}",
        message: "every {intervalAmountSelect} {intervalUnitSelect}",
        values: { intervalAmountSelect: "5", intervalUnitSelect: "minutos" },
      }),
    ).toBe("cada 5 minutos");
    expect(
      i18n._({
        id: "at {timeSelect}",
        message: "at {timeSelect}",
        values: { timeSelect: "09:00" },
      }),
    ).toBe("a las 09:00");
  });

  it("uses seeded catalog strings for German, Korean, Turkish, Hindi, Brazilian Portuguese, Simplified Chinese, and Spanish chrome", () => {
    i18n.load("de", de as Record<string, string>);
    i18n.activate("de");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("Einstellungen");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("Abbrechen");
    expect(i18n._({ id: "Search", message: "Search" })).toBe("Suchen");
    expect(i18n._({ id: "To:", message: "To:" })).toBe("An:");

    i18n.load("ko", ko as Record<string, string>);
    i18n.activate("ko");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("설정");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("취소");

    i18n.load("tr", tr as Record<string, string>);
    i18n.activate("tr");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("Ayarlar");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("İptal");

    i18n.load("hi", hi as Record<string, string>);
    i18n.activate("hi");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("सेटिंग्स");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("रद्द करें");

    i18n.load("pt-BR", ptBR as Record<string, string>);
    i18n.activate("pt-BR");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("Configurações");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("Cancelar");

    i18n.load("zh-CN", zhCN as Record<string, string>);
    i18n.activate("zh-CN");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("设置");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("取消");

    i18n.load("es", es as Record<string, string>);
    i18n.activate("es");
    expect(i18n._({ id: "Settings", message: "Settings" })).toBe("Configuración");
    expect(i18n._({ id: "Cancel", message: "Cancel" })).toBe("Cancelar");
  });

  it("ships Simplified Chinese translations for the Chief onboarding focus card", () => {
    const catalog = readFileSync(
      fileURLToPath(new URL("../locales/zh-CN/messages.po", import.meta.url)),
      "utf8",
    );

    expect(catalog).toContain('msgid "What do you want me on first?"\nmsgstr "你想让我先做什么？"');
    expect(catalog).toContain('msgid "Day-to-day work"\nmsgstr "日常工作"');
    expect(catalog).toContain('msgid "Inbox & email"\nmsgstr "收件箱和邮件"');
    expect(catalog).toContain('msgid "Research & writing"\nmsgstr "调研和写作"');
    expect(catalog).toContain('msgid "A bit of everything"\nmsgstr "什么都做一点"');

    i18n.load("zh-CN", {
      "What do you want me on first?": "你想让我先做什么？",
      "Day-to-day work": "日常工作",
      "Inbox & email": "收件箱和邮件",
      "Research & writing": "调研和写作",
      "A bit of everything": "什么都做一点",
    });
    i18n.activate("zh-CN");
    expect(
      i18n._({
        id: "What do you want me on first?",
        message: "What do you want me on first?",
      }),
    ).toBe("你想让我先做什么？");
    expect(i18n._({ id: "Day-to-day work", message: "Day-to-day work" })).toBe("日常工作");
    expect(i18n._({ id: "Inbox & email", message: "Inbox & email" })).toBe("收件箱和邮件");
  });

  it("ships the Russian runtime catalog with translated chrome and Russian plurals", () => {
    const catalog = readFileSync(
      fileURLToPath(new URL("../locales/ru/messages.po", import.meta.url)),
      "utf8",
    );

    expect(catalog).toContain('msgid "Settings"\nmsgstr "Настройки"');
    expect(catalog).toContain('msgid "Language"\nmsgstr "Язык"');
    expect(catalog).toContain('msgid "Cancel"\nmsgstr "Отмена"');
    expect(catalog).toContain(
      'msgid "{0} runs · {1} tokens"\nmsgstr "Запусков: {0} · токенов: {1}"',
    );
    expect(catalog).toContain(
      'msgstr "{0, plural, one {# модель} few {# модели} many {# моделей} other {# модели}}"',
    );
  });

  it("ships the French runtime catalog with translated chrome and French plurals", () => {
    const catalog = readFileSync(
      fileURLToPath(new URL("../locales/fr/messages.po", import.meta.url)),
      "utf8",
    );

    expect(catalog).toContain('msgid "Settings"\nmsgstr "Paramètres"');
    expect(catalog).toContain('msgid "Language"\nmsgstr "Langue"');
    expect(catalog).toContain('msgid "Cancel"\nmsgstr "Annuler"');
    expect(catalog).toContain(
      'msgid "{0} runs · {1} tokens"\nmsgstr "{0} exécutions · {1} jetons"',
    );
    expect(catalog).toContain('msgstr "{0, plural, one {# modèle} other {# modèles}}"');
    expect(catalog).toContain(
      'msgid "Configure a plugin catalog on the server to connect apps."\nmsgstr "Configurez un catalogue de plugins sur le serveur pour connecter des applications."',
    );
  });

  it("translates command credential controls in every locale", () => {
    const messages = [
      "Command variable",
      "Available to this bot's shell commands as {commandVariable}",
      "{commandVariable} is reserved and cannot be used as a command variable. Choose another name.",
    ];
    for (const locale of ["en", "de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "zh-CN"]) {
      const catalog = readFileSync(
        fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
        "utf8",
      );
      for (const message of messages) {
        const entry = catalog
          .split("\n\n")
          .find((block) => block.includes(`msgid ${JSON.stringify(message)}\n`));
        expect(entry, `${locale}: ${message}`).toMatch(/msgstr ".+"/);
        if (message.includes("{commandVariable}")) {
          expect(entry?.split("msgstr ")[1]).toContain("{commandVariable}");
        }
      }
    }
  });

  it("translates model connection preflight feedback in every non-English catalog", () => {
    const locales = ["de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "zh-CN"];
    const messages = [
      "A subscription credential is stored securely.",
      'Model "{modelId}" was not listed.',
      "Models list OK. {modelCount, plural, one {# model} other {# models}} available. " +
        "Chat was not tested.",
      "Connection test failed.",
      "Test API key",
      "Testing…",
    ];
    for (const locale of locales) {
      const catalog = readFileSync(
        fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
        "utf8",
      );
      for (const msgid of messages) {
        const needle = `msgid ${JSON.stringify(msgid)}\nmsgstr "`;
        const at = catalog.indexOf(needle);
        expect(at, `${locale} ${msgid}`).toBeGreaterThanOrEqual(0);
        const end = catalog.indexOf('"\n', at + needle.length);
        const translated = catalog.slice(at + needle.length, end);
        expect(translated.length, `${locale} ${msgid}`).toBeGreaterThan(0);
        expect(translated, `${locale} ${msgid}`).not.toBe(msgid);
        if (msgid.includes("{modelId}")) expect(translated).toContain("{modelId}");
        if (msgid.includes("{modelCount")) {
          expect(translated).toContain("{modelCount, plural,");
          expect(translated).toContain("#");
        }
      }
    }

    const russian = readFileSync(
      fileURLToPath(new URL("../locales/ru/messages.po", import.meta.url)),
      "utf8",
    );
    expect(russian).toContain(
      "msgstr " +
        '"Список моделей в порядке. {modelCount, plural, one {Доступна # модель} ' +
        "few {Доступны # модели} many {Доступно # моделей} other {Доступно # модели}}. " +
        'Чат не проверялся."',
    );
  });

  it.each(["en", "de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "zh-CN"])(
    "translates ChatGPT account and usage recovery controls in %s",
    (locale) => {
      const catalog = readFileSync(
        fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
        "utf8",
      );
      const messages = [
        "Manage usage",
        "Add API key",
        "Add your own API key to continue.",
        "ChatGPT account",
        "Could not load ChatGPT accounts",
        "Disconnected locally. Remote revocation was not confirmed; disconnect the app in ChatGPT settings.",
        "Finish signing in at <0>{0}</0>.",
        "Your ChatGPT plan usage limit was reached. Review your usage settings.",
        "ChatGPT plan usage is unavailable. Review your usage settings or reconnect ChatGPT.",
      ];
      for (const message of messages) {
        const entries = catalog
          .split("\n\n")
          .filter((block) => block.includes(`msgid ${JSON.stringify(message)}\n`));
        expect(entries, `${locale}: ${message}`).toHaveLength(1);
        const translation = JSON.parse(entries[0]!.split("msgstr ")[1]!.split("\n")[0]!);
        expect(translation.trim(), `${locale}: ${message}`).not.toBe("");
        if (locale !== "en") expect(translation).not.toBe(message);
        if (message.includes("<0>{0}</0>")) expect(translation).toContain("<0>{0}</0>");
      }
      expect(catalog).not.toContain(
        'msgid "Finish signing in at <0>{0}</0>. The final page may not load; paste its URL or code here."',
      );
    },
  );

  it("translates the terminal empty state in every non-English catalog", () => {
    const translations: Record<string, string> = {
      de: "Noch keine Bot-Aktivität.",
      es: "Aún no hay actividad del bot.",
      fr: "Aucune activité du bot pour le moment.",
      hi: "अभी तक कोई बॉट गतिविधि नहीं।",
      ko: "아직 봇 활동이 없습니다.",
      "pt-BR": "Ainda não há atividade do bot.",
      ru: "Активности бота пока нет.",
      tr: "Henüz bot etkinliği yok.",
      "zh-CN": "还没有机器人活动。",
    };
    for (const [locale, msgstr] of Object.entries(translations)) {
      const catalog = readFileSync(
        fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
        "utf8",
      );
      expect(catalog).toContain(`msgid "No bot activity yet."\nmsgstr "${msgstr}"`);
    }
  });
});

it.each(["en", "de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "zh-CN"])(
  "translates Bot collaboration policy and recovery controls in %s",
  (locale) => {
    const catalog = readFileSync(
      fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
      "utf8",
    );
    for (const message of [
      "Bot collaboration",
      "Allow Bots to message and assign work to other Bots and connected agents.",
      "Only the Space owner can change this.",
      "Work already running may finish.",
      "Could not load this setting.",
      "Could not confirm this change. Refresh before saving.",
      "This setting changed elsewhere. Refresh before saving.",
      "Automatic collaboration stopped",
    ]) {
      const entry = catalog
        .split("\n\n")
        .find((block) => block.includes(`msgid ${JSON.stringify(message)}\n`));
      expect(entry, `${locale}: ${message}`).toMatch(/msgstr ".+"/);
      if (locale !== "en")
        expect(entry?.split("msgstr ")[1]?.trim()).not.toBe(JSON.stringify(message));
    }
  },
);

it.each(["en", "de", "es", "fr", "hi", "ko", "pt-BR", "ru", "tr", "zh-CN"])(
  "translates the approval model scope and recovery controls in %s",
  (locale) => {
    const catalog = readFileSync(
      fileURLToPath(new URL(`../locales/${locale}/messages.po`, import.meta.url)),
      "utf8",
    );
    for (const message of [
      "Approval model scope",
      "Approval model source",
      "My default",
      "This Space",
      "System default",
      "Saved value",
      "Save without unavailable backups?",
      "Settings changed elsewhere.",
      "Choose a model connection in this Space.",
      "Several connections match. Choose one for this Space.",
      "Connect a model in this Space.",
      "Temporarily unavailable",
      "This connection uses its default thinking level.",
      "Change my default approval models?",
      "Following Spaces use their own connection for new runs.",
    ]) {
      const entry = catalog
        .split("\n\n")
        .find((block) => block.includes(`msgid ${JSON.stringify(message)}\n`));
      expect(entry, `${locale}: ${message}`).toMatch(/msgstr ".+"/);
    }
  },
);

function hasHardcodedHanLiteral(filePath: string, source: string): boolean {
  if (!/\p{Script=Han}/u.test(source)) return false;
  const ast = parseSync(source, {
    filename: filePath,
    configFile: false,
    babelrc: false,
    parserOpts: {
      sourceType: "module",
      plugins: filePath.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    },
  });
  if (!ast) return false;
  const stack: unknown[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    const typed = node as Record<string, unknown>;
    const type = typed.type;
    if (type === "StringLiteral" || type === "JSXText") {
      if (typeof typed.value === "string" && /\p{Script=Han}/u.test(typed.value)) return true;
    } else if (type === "TemplateElement") {
      const val = typed.value as { cooked?: string | null; raw?: string } | undefined;
      const text = val?.cooked ?? val?.raw ?? "";
      if (/\p{Script=Han}/u.test(text)) return true;
    }
    for (const [key, child] of Object.entries(typed)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments" ||
        key === "comments" ||
        key === "tokens"
      ) {
        continue;
      }
      if (child && typeof child === "object") stack.push(child);
    }
  }
  return false;
}

function collectNonTestTsFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "locales" || entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectNonTestTsFiles(full, out);
    else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

it("keeps hardcoded CJK UI literals out of web, mobile, and shared contract UI sources (#288)", () => {
  const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
  const allowedFiles = new Set([
    "apps/web/src/lib/ui-locale.ts",
    "apps/mobile/lib/ui-locale.ts",
    "packages/contracts/src/bot-templates.ts",
    "packages/contracts/src/domain.ts",
  ]);
  const scanRoots = [
    join(repoRoot, "apps/web/src"),
    join(repoRoot, "apps/mobile/app"),
    join(repoRoot, "apps/mobile/components"),
    join(repoRoot, "apps/mobile/lib"),
    join(repoRoot, "packages/contracts/src"),
  ];
  const violations: string[] = [];
  for (const root of scanRoots) {
    for (const file of collectNonTestTsFiles(root)) {
      const rel = relative(repoRoot, file).replaceAll("\\", "/");
      if (allowedFiles.has(rel)) continue;
      if (hasHardcodedHanLiteral(file, readFileSync(file, "utf8"))) {
        violations.push(rel);
      }
    }
  }
  expect(violations).toEqual([]);

  const zhCatalog = readFileSync(
    fileURLToPath(new URL("../locales/zh-CN/messages.po", import.meta.url)),
    "utf8",
  );
  for (const [source, translation] of Object.entries({
    Feishu: "飞书",
    "Feishu / Lark": "飞书 / Lark",
    DingTalk: "钉钉",
    WeCom: "企业微信",
  })) {
    expect(zhCatalog.includes(`msgid "${source}"\nmsgstr "${translation}"`), source).toBe(true);
  }
});
