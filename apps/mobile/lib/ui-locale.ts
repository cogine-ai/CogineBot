import type { UiLocale } from "@rakazo/core/ui-locale";
import { matchUiLocale, UI_LOCALES } from "@rakazo/core/ui-locale";

export type { UiLocale } from "@rakazo/core/ui-locale";
export {
  isUiLocale,
  normalizeUiLocale,
  UI_LOCALE_LABELS,
  UI_LOCALE_STORAGE_KEY,
  UI_LOCALES,
} from "@rakazo/core/ui-locale";

export const ACCOUNT_UI_LOCALES = UI_LOCALES;

export function htmlLangForLocale(locale: string): string {
  return locale;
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
