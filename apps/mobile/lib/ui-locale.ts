export const UI_LOCALES = ["en", "zh-CN", "ru", "de"] as const;

export type UiLocale = (typeof UI_LOCALES)[number];

/** Locales offered on the mobile Account language picker. */
export const ACCOUNT_UI_LOCALES = ["en", "zh-CN"] as const satisfies readonly UiLocale[];

export type AccountUiLocale = (typeof ACCOUNT_UI_LOCALES)[number];

export const UI_LOCALE_STORAGE_KEY = "rakazo.uiLocale";

export const UI_LOCALE_LABELS: Record<UiLocale, string> = {
  en: "English",
  "zh-CN": "简体中文",
  ru: "Русский",
  de: "Deutsch",
};

/** Convert an internal locale identifier to the document language tag. */
export function htmlLangForLocale(locale: string): string {
  return locale === "zh-CN" ? "zh-CN" : locale;
}

/** Return whether a value is one of the supported mobile UI locales. */
export function isUiLocale(value: string | null | undefined): value is UiLocale {
  return value === "en" || value === "zh-CN" || value === "ru" || value === "de";
}

function matchUiLocale(raw: string | null | undefined): UiLocale | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase().replace(/_/g, "-");
  // Simplified Chinese only. Do not fold zh-TW / zh-HK / zh-Hant into zh-CN.
  if (
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized === "zh-hans" ||
    normalized === "zh-sg" ||
    normalized.startsWith("zh-hans-") ||
    normalized.startsWith("zh-cn-")
  ) {
    return "zh-CN";
  }
  if (normalized === "ru" || normalized.startsWith("ru-")) return "ru";
  const primary = normalized.split("-")[0] ?? "";
  return isUiLocale(primary) ? primary : undefined;
}

/** Normalize BCP-47 tags to a mobile UI locale, else `en`. */
export function normalizeUiLocale(raw: string | null | undefined): UiLocale {
  return matchUiLocale(raw) ?? "en";
}

export type ResolveUiLocaleOptions = {
  stored?: string | null;
  envDefault?: string | null;
  deviceLanguage?: string | null;
};

/**
 * Order: saved choice → supported device language → `EXPO_PUBLIC_DEFAULT_UI_LOCALE` → English.
 * Returns `preference` only when a supported saved or deployment-configured locale actually won.
 */
export function selectUiLocale(options: ResolveUiLocaleOptions = {}): {
  locale: UiLocale;
  preference?: UiLocale;
} {
  if (options.stored) {
    const matched = matchUiLocale(options.stored);
    return matched ? { locale: matched, preference: matched } : { locale: "en" };
  }
  const device = matchUiLocale(options.deviceLanguage);
  if (device) return { locale: device };
  const configured = matchUiLocale(options.envDefault);
  return configured ? { locale: configured, preference: configured } : { locale: "en" };
}

/**
 * Order: saved choice → supported device language → `EXPO_PUBLIC_DEFAULT_UI_LOCALE` → English.
 */
export function resolveUiLocale(options: ResolveUiLocaleOptions = {}): UiLocale {
  return selectUiLocale(options).locale;
}
