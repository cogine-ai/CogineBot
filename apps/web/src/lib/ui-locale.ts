export const UI_LOCALES = [
  "en",
  "de",
  "ko",
  "tr",
  "hi",
  "pt-BR",
  "zh-CN",
  "es",
  "ru",
  "fr",
] as const;

export type UiLocale = (typeof UI_LOCALES)[number];

export const UI_LOCALE_STORAGE_KEY = "rakazo.uiLocale";

export const UI_LOCALE_LABELS: Record<UiLocale, string> = {
  en: "English",
  de: "Deutsch",
  ko: "한국어",
  tr: "Türkçe",
  hi: "हिन्दी",
  "pt-BR": "Português (Brasil)",
  "zh-CN": "简体中文",
  es: "Español",
  ru: "Русский",
  fr: "Français",
};

/** Return whether a value is one of the supported web UI locales. */
export function isUiLocale(value: string | null | undefined): value is UiLocale {
  return (
    value === "en" ||
    value === "de" ||
    value === "ko" ||
    value === "tr" ||
    value === "hi" ||
    value === "pt-BR" ||
    value === "zh-CN" ||
    value === "es" ||
    value === "ru" ||
    value === "fr"
  );
}

/** Normalize BCP-47 tags (`de-DE`, `ko-KR`, `pt-BR`, `zh-CN`, `es-ES`) to a supported UI locale, else `en`. */
export function normalizeUiLocale(raw: string | null | undefined): UiLocale {
  return matchUiLocale(raw) ?? "en";
}

function matchUiLocale(raw: string | null | undefined): UiLocale | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase().replace(/_/g, "-");
  try {
    Intl.getCanonicalLocales(normalized);
  } catch {
    return undefined;
  }
  if (normalized === "pt" || normalized.startsWith("pt-")) return "pt-BR";
  if (normalized === "es" || normalized.startsWith("es-")) return "es";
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
  const primary = normalized.split("-")[0] ?? "";
  return isUiLocale(primary) ? primary : undefined;
}

function readStoredLocale(storage: Pick<Storage, "getItem"> | null | undefined) {
  try {
    return (storage === undefined ? globalThis.localStorage : storage)?.getItem(
      UI_LOCALE_STORAGE_KEY,
    );
  } catch {
    return undefined;
  }
}

export type ResolveUiLocaleOptions = {
  stored?: string | null;
  envDefault?: string | null;
  navigatorLanguage?: string | null;
  storage?: Pick<Storage, "getItem"> | null;
  env?: { VITE_DEFAULT_UI_LOCALE?: string };
  navigator?: Pick<Navigator, "language" | "languages"> | null;
};

function matchBrowserLocale(options: ResolveUiLocaleOptions): UiLocale | undefined {
  if (options.navigatorLanguage !== undefined) return matchUiLocale(options.navigatorLanguage);

  const nav = options.navigator === undefined ? globalThis.navigator : options.navigator;
  for (const language of nav?.languages ?? []) {
    const locale = matchUiLocale(language);
    if (locale) return locale;
  }
  return matchUiLocale(nav?.language);
}

/** Saved choice → supported browser language → deployment default → English. */
function selectUiLocale(options: ResolveUiLocaleOptions): {
  locale: UiLocale;
  preference?: UiLocale;
} {
  const stored = matchUiLocale(
    options.stored === undefined ? readStoredLocale(options.storage) : options.stored,
  );
  if (stored) return { locale: stored, preference: stored };

  const browser = matchBrowserLocale(options);
  if (browser) return { locale: browser };

  const configured = matchUiLocale(
    options.envDefault === undefined
      ? (options.env ?? import.meta.env)?.VITE_DEFAULT_UI_LOCALE
      : options.envDefault,
  );
  return configured ? { locale: configured, preference: configured } : { locale: "en" };
}

/** A supported saved/configured choice, distinct from an English display fallback. */
export function resolveUiLocalePreference(
  options: ResolveUiLocaleOptions = {},
): UiLocale | undefined {
  return selectUiLocale(options).preference;
}

export function resolveUiLocale(options: ResolveUiLocaleOptions = {}): UiLocale {
  return selectUiLocale(options).locale;
}

export function persistUiLocale(
  locale: UiLocale,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined"
    ? localStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(UI_LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore quota / private-mode failures; in-memory locale still applies.
  }
}
