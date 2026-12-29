import { describe, expect, it } from "vitest";
import {
  ACCOUNT_UI_LOCALES,
  htmlLangForLocale,
  isUiLocale,
  normalizeUiLocale,
  resolveUiLocale,
  selectUiLocale,
  UI_LOCALE_LABELS,
  UI_LOCALES,
} from "./ui-locale";

const languages = ["en", "de", "ko", "tr", "hi", "pt-BR", "zh-CN", "es", "ru", "fr"] as const;

describe("Account language choices", () => {
  it("offers all ten interface languages with distinct native labels", () => {
    expect(UI_LOCALES).toEqual(languages);
    expect(ACCOUNT_UI_LOCALES).toEqual(languages);
    expect(new Set(Object.values(UI_LOCALE_LABELS)).size).toBe(languages.length);
    for (const language of languages) {
      expect(UI_LOCALE_LABELS[language]?.trim()).toBeTruthy();
      expect(isUiLocale(language)).toBe(true);
    }
    expect(isUiLocale("pt")).toBe(false);
    expect(isUiLocale("it")).toBe(false);
  });

  it.each([
    ["es-MX", "es"],
    ["fr_CA", "fr"],
    ["ko-KR", "ko"],
    ["hi-IN", "hi"],
    ["tr-TR", "tr"],
    ["pt", "pt-BR"],
    ["pt_PT", "pt-BR"],
    ["PT-br", "pt-BR"],
  ] as const)("recognizes %s on the device and in storage", (raw, expected) => {
    expect(normalizeUiLocale(raw)).toBe(expected);
    expect(selectUiLocale({ stored: raw, deviceLanguage: "de" })).toEqual({
      locale: expected,
      preference: expected,
    });
    expect(selectUiLocale({ deviceLanguage: raw, envDefault: "de" })).toEqual({ locale: expected });
  });
});

describe("normalizeUiLocale", () => {
  it("maps regional tags onto supported locales", () => {
    expect(normalizeUiLocale("en-US")).toBe("en");
    expect(normalizeUiLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeUiLocale("zh")).toBe("zh-CN");
    expect(normalizeUiLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeUiLocale("zh-SG")).toBe("zh-CN");
    expect(normalizeUiLocale("ru-RU")).toBe("ru");
    expect(normalizeUiLocale("ru_KZ")).toBe("ru");
    expect(normalizeUiLocale("de")).toBe("de");
    expect(normalizeUiLocale("de-DE")).toBe("de");
    expect(normalizeUiLocale("de-CH")).toBe("de");
    expect(normalizeUiLocale("de_AT")).toBe("de");
  });

  it("does not fold Traditional Chinese into Simplified", () => {
    expect(normalizeUiLocale("zh-TW")).toBe("en");
    expect(normalizeUiLocale("zh-HK")).toBe("en");
    expect(normalizeUiLocale("zh-Hant")).toBe("en");
  });

  it("falls back to English for unknown locales", () => {
    expect(normalizeUiLocale("it-IT")).toBe("en");
    expect(normalizeUiLocale("")).toBe("en");
    expect(normalizeUiLocale(null)).toBe("en");
  });
});

describe("htmlLangForLocale", () => {
  it("keeps Simplified Chinese on zh-CN", () => {
    expect(htmlLangForLocale("zh-CN")).toBe("zh-CN");
    expect(htmlLangForLocale("en")).toBe("en");
  });
});

describe("resolveUiLocale", () => {
  it("prefers the saved choice over env and device language", () => {
    expect(
      resolveUiLocale({
        stored: "zh-CN",
        envDefault: "zh-CN",
        deviceLanguage: "en-US",
      }),
    ).toBe("zh-CN");
  });

  it("prefers supported device language over env default, falls back to env default for unsupported devices, then English", () => {
    expect(
      selectUiLocale({
        stored: null,
        envDefault: "zh-CN",
        deviceLanguage: "en-US",
      }),
    ).toEqual({ locale: "en" });
    expect(
      selectUiLocale({
        stored: null,
        envDefault: "zh-CN",
        deviceLanguage: "de-DE",
      }),
    ).toEqual({ locale: "de" });
    expect(
      selectUiLocale({
        stored: null,
        envDefault: "zh-CN",
        deviceLanguage: "it-IT",
      }),
    ).toEqual({ locale: "zh-CN", preference: "zh-CN" });
    expect(
      resolveUiLocale({
        stored: null,
        envDefault: "zh-CN",
        deviceLanguage: null,
      }),
    ).toBe("zh-CN");
    expect(
      resolveUiLocale({
        stored: null,
        envDefault: null,
        deviceLanguage: "zh-CN",
      }),
    ).toBe("zh-CN");
    expect(
      resolveUiLocale({
        stored: null,
        envDefault: null,
        deviceLanguage: null,
      }),
    ).toBe("en");
  });
});
