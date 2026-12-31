import type { UiLocale } from "@rakazo/core/ui-locale";
import { matchUiLocale, UI_LOCALE_STORAGE_KEY } from "@rakazo/core/ui-locale";

export type { UiLocale } from "@rakazo/core/ui-locale";
export {
  isUiLocale,
  normalizeUiLocale,
  UI_LOCALE_LABELS,
  UI_LOCALE_STORAGE_KEY,
  UI_LOCALES,
} from "@rakazo/core/ui-locale";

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
