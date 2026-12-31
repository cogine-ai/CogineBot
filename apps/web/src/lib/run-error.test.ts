import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "@babel/core";
import { createCompiledCatalog } from "@lingui/cli/api";
import { getConfig } from "@lingui/conf";
import { i18n } from "@lingui/core";
import { formatter } from "@lingui/format-po";
import type { RunErrorTranslator } from "@rakazo/core";
import { normalizeRunError } from "@rakazo/core";
import { afterEach, describe, expect, it } from "vitest";

async function loadBabelCompiledTranslateRunError(): Promise<RunErrorTranslator> {
  const sourcePath = fileURLToPath(new URL("./run-error.ts", import.meta.url));
  const webRoot = fileURLToPath(new URL("../..", import.meta.url));
  const linguiConfig = getConfig({ cwd: webRoot });
  const rawSource = readFileSync(sourcePath, "utf8");
  const transformed = transformSync(rawSource, {
    filename: sourcePath,
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ["typescript"] },
    plugins: [["@lingui/babel-plugin-lingui-macro", { linguiConfig }]],
  });
  if (!transformed?.code) throw new Error("Failed to transform run-error.ts with Lingui macro");
  // Strip TypeScript type annotations / type-only imports so dynamic data-URL import runs cleanly.
  const jsCode = transformed.code
    .replace(/^import type .*$/gm, "")
    .replace(/:\s*RunErrorTranslator\b/g, "");
  // Bind `@lingui/core` to this process's singleton i18n instance via globalThis.
  (globalThis as Record<string, unknown>).__testLinguiI18n = i18n;
  const executable = jsCode.replace(
    /import\s*\{\s*i18n as _i18n\s*\}\s*from\s*["']@lingui\/core["'];?/,
    "const _i18n = globalThis.__testLinguiI18n;",
  );
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(executable).toString("base64")}`
  )) as { translateRunError: RunErrorTranslator };
  return mod.translateRunError;
}

async function compilePoMessages(relativePoUrl: string): Promise<Record<string, string>> {
  const poPath = fileURLToPath(new URL(relativePoUrl, import.meta.url));
  const rawPo = readFileSync(poPath, "utf8");
  const parsed = await formatter({ lineNumbers: false }).parse(rawPo, {
    locale: "zh-CN",
    sourceLocale: "en",
    filename: poPath,
  });
  const rawEntries: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    rawEntries[key] = entry.translation || entry.message || key;
  }
  const { source } = createCompiledCatalog("zh-CN", rawEntries, { namespace: "es" });
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  )) as { messages: Record<string, string> };
  return mod.messages;
}

describe("translateRunError with Babel Lingui macro and compiled PO catalog", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__testLinguiI18n;
    i18n.load("en", {});
    i18n.activate("en");
  });

  it("translates computer and provider errors into Simplified Chinese without leaking English", async () => {
    const [zhMessages, compiledTranslate] = await Promise.all([
      compilePoMessages("../locales/zh-CN/messages.po"),
      loadBabelCompiledTranslateRunError(),
    ]);
    i18n.load("zh-CN", zhMessages);
    i18n.activate("zh-CN");
    expect(
      normalizeRunError("400: Image exceeds the 5 MB limit.", compiledTranslate, "zh-CN").summary,
    ).toBe("图片过大。请压缩后再发送。");
    expect(normalizeRunError("Too many images", compiledTranslate, "zh-CN").summary).toBe(
      "图片数量超出模型限制。请减少图片或切换模型。",
    );
    expect(
      normalizeRunError("This model does not support image inputs.", compiledTranslate, "zh-CN")
        .summary,
    ).toBe("这个模型无法读取图片。请选择支持图片的模型。");

    expect(
      normalizeRunError(
        "Could not prepare Team Computer folders: OCI runtime exec failed: procReady not received",
        compiledTranslate,
        "zh-CN",
      ).summary,
    ).toBe("电脑暂时不可用。");

    expect(
      normalizeRunError("500: upstream gateway error", compiledTranslate, "zh-CN").summary,
    ).toBe("模型提供商返回了错误。");

    expect(
      normalizeRunError(
        '429: {"error":{"message":"OpenAI rate limit exceeded"}}',
        compiledTranslate,
        "zh-CN",
      ).summary,
    ).toBe("你的 OpenAI正在限制请求频率。请稍后重试。");

    expect(
      normalizeRunError("subscription_sharing_usage_limit_exceeded", compiledTranslate, "zh-CN")
        .summary,
    ).toBe("已达到 ChatGPT 套餐用量上限。请查看用量设置。");
  });
});
