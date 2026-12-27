import { expect, it } from "vitest";
import { formatBillingPrice } from "./billing";
import { activateUiLocale, getActiveUiLocale, t } from "./i18n";

it.each([
  [
    { amount: 1200, currency: "usd", interval: "month" as const, intervalCount: 1 },
    "en-US",
    "$12.00 / 1 month",
  ],
  [
    { amount: 1200, currency: "jpy", interval: "year" as const, intervalCount: 2 },
    "en-US",
    "¥1,200 / 2 years",
  ],
  [
    { amount: 1250, currency: "kwd", interval: "day" as const, intervalCount: 3 },
    "en-US",
    "KWD 1.250 / 3 days",
  ],
])("preserves the provider price and interval", (price, locale, expected) => {
  expect(formatBillingPrice(price, locale, t)).toBe(expected);
});
it.each([
  ["zh-CN", "month", 1, "月"],
  ["zh-CN", "month", 3, "3 个月"],
  ["de", "week", 2, "2 Wochen"],
  ["ko", "year", 1, "년"],
  ["fr", "day", 1, "jour"],
] as const)(
  "uses the selected language for %s %s intervals",
  (locale, interval, intervalCount, period) => {
    const previous = getActiveUiLocale();
    activateUiLocale(locale);
    try {
      const formatted = formatBillingPrice(
        { amount: 1250, currency: "usd", interval, intervalCount },
        locale,
        t,
      );
      expect(formatted?.split(" / ")[1]).toBe(period);
    } finally {
      activateUiLocale(previous);
    }
  },
);

it("returns unavailable for malformed currency instead of inventing an amount", () => {
  expect(
    formatBillingPrice(
      { amount: 1200, currency: "invalid", interval: "month", intervalCount: 1 },
      "en-US",
      t,
    ),
  ).toBeNull();
});
