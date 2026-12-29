import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UI_LOCALES } from "./ui-locale";

const translations = UI_LOCALES.filter((language) => language !== "en");

vi.mock("expo-localization", () => ({
  getLocales: vi.fn(() => [{ languageTag: "en-US" }]),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

vi.mock("./ui-direction", () => ({
  applyMobileUiDirection: vi.fn(),
}));

/** Recursively collect source files used to validate mobile translation coverage. */
function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectSourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

describe("mobile i18n", () => {
  beforeEach(async () => {
    vi.resetModules();
    const { getItemAsync, setItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockReset();
    vi.mocked(setItemAsync).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("translates pending computer status across language changes", async () => {
    const { activateUiLocale, t } = await import("./i18n");
    const state = "computer.needsYou";
    activateUiLocale("en");
    expect(t(state)).toBe("Needs you");
    activateUiLocale("zh-CN");
    expect(t(state)).toBe("需要你接管");
    expect(t("Needs you")).toBe("等你决定");
    activateUiLocale("en");
    expect(t(state)).toBe("Needs you");
  });

  it("localizes the answer conflict without replacing unrelated errors", async () => {
    const { resetI18nForTests } = await import("./i18n");
    const { errorText } = await import("./user-error");
    resetI18nForTests("zh-CN");
    expect(errorText(new Error("This prompt is no longer awaiting an answer"))).toBe(
      "这个问题已无需回答",
    );
    expect(errorText(new Error("Other issue"))).toBe("Other issue");
  });

  it("falls back to the English source message when a translation is missing", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests("zh-CN");
    expect(t("Not a real string")).toBe("Not a real string");
  });

  it("translates seeded Chinese chrome and keeps interpolations", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests("zh-CN");
    expect(t("Account")).toBe("账户");
    expect(t("Feishu / Lark")).toBe("飞书 / Lark");
    expect(t("DingTalk")).toBe("钉钉");
    expect(t("WeCom")).toBe("企业微信");
    expect(t("Sign in to CogineBot")).toBe("登录 CogineBot");
    expect(t("New bot")).toBe("新建 Bot");
    expect(t("{runs} runs · {tokens} tokens", { runs: 3, tokens: 12 })).toBe(
      "3 次运行 · 12 个 token",
    );
    expect(t("Delete {name}?", { name: "Scout" })).toBe("要删除 Scout 吗？");

    resetI18nForTests("ru");
    expect(t("Account")).toBe("Аккаунт");
    expect(t("Sign in to CogineBot")).toBe("Войти в CogineBot");
    expect(t("New bot")).toBe("Новый бот");
    expect(t("{runs} runs · {tokens} tokens", { runs: 3, tokens: 12 })).toBe(
      "Запусков: 3 · токенов: 12",
    );
    expect(t("Delete {name}?", { name: "Scout" })).toBe("Удалить Scout?");

    resetI18nForTests("de");
    expect(t("Account")).toBe("Konto");
    expect(t("Sign in to CogineBot")).toBe("Bei CogineBot anmelden");
    expect(t("New bot")).toBe("Neuer Bot");
    expect(t("{runs} runs · {tokens} tokens", { runs: 3, tokens: 12 })).toBe(
      "3 Ausführungen · 12 Token",
    );
    expect(t("Delete {name}?", { name: "Scout" })).toBe("Scout löschen?");
  });

  it("preserves interpolations in every non-English catalog", async () => {
    const { catalogs } = await import("./i18n");
    for (const language of translations) {
      const messages = catalogs[language];
      const empty = Object.entries(messages).filter(([, value]) => !value.trim());
      const interpolationMismatches = Object.entries(messages).filter(([id, value]) => {
        const tokens = (message: string) =>
          [...message.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort();
        return JSON.stringify(tokens(id)) !== JSON.stringify(tokens(value));
      });
      expect(empty).toEqual([]);
      expect(interpolationMismatches).toEqual([]);
    }
  });

  it.each(translations)("localizes model policy recovery in %s", async (locale) => {
    const { normalizeRunError } = await import("@rakazo/core");
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests(locale);
    const result = normalizeRunError("platform_model_forbidden", t, locale);
    expect(result.action).toBe("add_key");
    expect(result.summary).not.toBe("Add your own API key to continue.");
    expect(result.details).toBe("platform_model_forbidden");
    expect(t("Add API key")).not.toBe("Add API key");
  });

  it.each(translations)(
    "localizes capacity failures in %s without adding a recovery action",
    async (locale) => {
      const {
        MODEL_CONTEXT_TOO_SMALL_ERROR,
        VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
        normalizeRunError,
      } = await import("@rakazo/core");
      const { resetI18nForTests, t } = await import("./i18n");
      resetI18nForTests(locale);
      for (const details of [
        MODEL_CONTEXT_TOO_SMALL_ERROR,
        VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
        "400: Image too large",
        "Too many images",
        "This model does not support image inputs.",
        "Image input is not configured for this model.",
      ]) {
        const failure = normalizeRunError(details, t, locale);
        expect(failure.summary).not.toBe(normalizeRunError(details).summary);
        expect(failure.details).toBe(details);
        expect(failure).not.toHaveProperty("action");
      }
    },
  );

  it("localizes shared provider recovery advice without exposing its diagnostics", async () => {
    const { normalizeRunError, RUN_ERROR_LIMIT_MESSAGES } = await import("@rakazo/core");
    const { resetI18nForTests, t } = await import("./i18n");
    const { catalogs } = await import("./i18n");
    for (const language of translations) {
      const messages = catalogs[language];
      for (const periods of Object.values(RUN_ERROR_LIMIT_MESSAGES)) {
        for (const message of Object.values(periods))
          expect(messages[message]?.trim()).toBeTruthy();
      }
    }
    for (const locale of translations) {
      resetI18nForTests(locale);
      const raw =
        '429: {"error":{"message":"OpenAI key reached its daily limit; resets at 2026-01-02T00:00:00Z","metadata":{"token":"synthetic-private-token"}}}';
      const localized = normalizeRunError(raw, t, locale);
      expect(localized.summary).not.toBe(normalizeRunError(raw).summary);
      expect(localized.summary).not.toMatch(/\{(?:provider|summary|date)\}/);
      expect(localized.details).not.toContain("synthetic-private-token");
      expect(localized.summary).toContain("OpenAI");
    }
  });

  it("translates every mobile chrome t() id in every non-English catalog", async () => {
    const { catalogs } = await import("./i18n");
    const {
      EMPTY_PLUGIN_CATALOG_MESSAGE,
      MODEL_INFERENCE_PROBE_MESSAGES,
      SLASH_ACTIONS,
      toolActivityLabels,
    } = await import("@rakazo/core");
    const { AI_DATA_DISCLOSURES, OPENAI_COMPATIBLE_BASE_URL_HINT } = await import(
      "@rakazo/contracts"
    );
    const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const ids = new Set<string>([
      ...Object.values(AI_DATA_DISCLOSURES),
      ...Object.values(MODEL_INFERENCE_PROBE_MESSAGES),
      ...Object.values(toolActivityLabels),
      EMPTY_PLUGIN_CATALOG_MESSAGE,
      OPENAI_COMPATIBLE_BASE_URL_HINT,
      ...SLASH_ACTIONS.map((action) => action.label),
      "Sign-in did not return a session",
      "Sign-up did not return a session",
      "{count} model",
      "{count} models",
      // Labels the t() literal scan cannot see: built from maps or ternaries.
      "System",
      "Light",
      "Dark",
      "Allow once",
      "Always allow",
      "Deny",
    ]);
    for (const file of collectSourceFiles(mobileRoot)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\bt\(\s*"((?:\\.|[^"\\])*)"/g)) {
        ids.add(JSON.parse(`"${match[1]}"`) as string);
      }
    }
    for (const language of translations) {
      const messages = catalogs[language];
      const missing = [...ids].filter((id) => !messages[id]?.trim()).sort();
      expect(missing, language).toEqual([]);
    }
  });

  it.each(UI_LOCALES)(
    "restores %s with its interface, dates and distinct takeover prompt",
    async (locale) => {
      const store = await import("expo-secure-store");
      const {
        bootstrapI18n,
        dateLocaleForUi,
        getActiveUiLocale,
        resetI18nForTests,
        setUiLocale,
        t,
      } = await import("./i18n");
      await setUiLocale(locale);
      const value = vi.mocked(store.setItemAsync).mock.calls.at(-1)?.[1];
      expect(value).toBe(locale);
      vi.mocked(store.getItemAsync).mockResolvedValue(value ?? null);
      resetI18nForTests(locale === "en" ? "zh-CN" : "en");
      await bootstrapI18n();
      expect(getActiveUiLocale()).toBe(locale);
      expect(dateLocaleForUi()).toBe(locale === "en" ? "en-US" : locale);
      if (locale === "en") return;
      expect(t("Language")).not.toBe("Language");
      expect(t("computer.needsYou")).not.toBe("computer.needsYou");
      expect(t("computer.needsYou")).not.toBe(t("Needs you"));
    },
  );

  it.each(translations)(
    "distinguishes discarding changes from cancelling in %s",
    async (locale) => {
      const { resetI18nForTests, t } = await import("./i18n");
      resetI18nForTests(locale);
      expect(t("Discard")).not.toBe(t("Cancel"));
      expect(t("Discard")).not.toBe(t("Ignore"));
    },
  );

  it("prefers the stored locale, then activates and persists a new choice", async () => {
    const { getItemAsync, setItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockResolvedValue("zh-CN");
    const { applyMobileUiDirection } = await import("./ui-direction");
    const { bootstrapI18n, getActiveUiLocale, setUiLocale, t } = await import("./i18n");

    await expect(bootstrapI18n()).resolves.toBe("zh-CN");
    expect(getActiveUiLocale()).toBe("zh-CN");
    expect(t("Language")).toBe("语言");
    expect(applyMobileUiDirection).toHaveBeenCalledWith("zh-CN");

    await setUiLocale("en");
    expect(getActiveUiLocale()).toBe("en");
    expect(t("Language")).toBe("Language");
    expect(setItemAsync).toHaveBeenCalledWith("rakazo.uiLocale", "en");
    expect(applyMobileUiDirection).toHaveBeenCalledWith("en");
  });

  it("normalizes a regional Russian stored locale before activation", async () => {
    const { getItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockResolvedValue("ru-RU");
    const { bootstrapI18n, dateLocaleForUi, getActiveUiLocale, t } = await import("./i18n");

    await expect(bootstrapI18n()).resolves.toBe("ru");
    expect(getActiveUiLocale()).toBe("ru");
    expect(t("Language")).toBe("Язык");
    expect(dateLocaleForUi()).toBe("ru");
  });

  it("normalizes a regional German stored locale before activation", async () => {
    const { getItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockResolvedValue("de-CH");
    const { bootstrapI18n, dateLocaleForUi, getActiveUiLocale, t } = await import("./i18n");

    await expect(bootstrapI18n()).resolves.toBe("de");
    expect(getActiveUiLocale()).toBe("de");
    expect(t("Language")).toBe("Sprache");
    expect(dateLocaleForUi()).toBe("de");
  });

  it("keeps the last locale when rapid setUiLocale calls finish out of order", async () => {
    const { setItemAsync } = await import("expo-secure-store");
    const { applyMobileUiDirection } = await import("./ui-direction");
    const { getActiveUiLocale, resetI18nForTests, setUiLocale } = await import("./i18n");
    resetI18nForTests("en");

    const gates = new Map<string, { release: () => void; wait: Promise<void> }>();
    for (const locale of UI_LOCALES) {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.set(locale, { release, wait });
    }
    vi.mocked(setItemAsync).mockImplementation(async (_key, value) => {
      await gates.get(String(value))?.wait;
    });

    const first = setUiLocale("en");
    const second = setUiLocale("zh-CN");
    // First write is slower to settle; second must still win after the queue drains.
    queueMicrotask(() => gates.get("zh-CN")?.release());
    queueMicrotask(() => gates.get("en")?.release());
    await Promise.all([first, second]);

    expect(getActiveUiLocale()).toBe("zh-CN");
    expect(setItemAsync).toHaveBeenLastCalledWith("rakazo.uiLocale", "zh-CN");
    expect(applyMobileUiDirection).toHaveBeenLastCalledWith("zh-CN");
  });
});
