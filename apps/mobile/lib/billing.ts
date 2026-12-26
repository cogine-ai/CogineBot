import type { BillingStatus } from "@rakazo/contracts";
import type { t as translate } from "./i18n";

type Price = NonNullable<BillingStatus["price"]>;

export function billingLink(input: string): string | null {
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

// Some native runtimes format unit names in English even with an explicit locale.
function billingPeriod(price: Price, locale: string, t: typeof translate) {
  const count = price.intervalCount.toLocaleString(locale);
  const one = price.intervalCount === 1;
  switch (price.interval) {
    case "day":
      return one ? t("1 day") : t("{count} days", { count });
    case "week":
      return one ? t("1 week") : t("{count} weeks", { count });
    case "month":
      return one ? t("1 month") : t("{count} months", { count });
    case "year":
      return one ? t("1 year") : t("{count} years", { count });
  }
}

/** Format the provider's minor units without guessing a missing price or currency. */
export function formatBillingPrice(
  price: Price,
  locale: string,
  t: typeof translate,
): string | null {
  try {
    const currency = new Intl.NumberFormat(locale, { style: "currency", currency: price.currency });
    const digits = currency.resolvedOptions().maximumFractionDigits;
    const amount = currency.format(price.amount / 10 ** (digits ?? 2));
    const period = billingPeriod(price, locale, t);
    return `${amount} / ${period}`;
  } catch {
    return null;
  }
}
