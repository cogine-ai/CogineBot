import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openUserSettings, signup } from "./helpers";

async function checkLocale(
  page: Page,
  testInfo: TestInfo,
  locale: { code: string; label: string; general: string; account: string; language: string },
) {
  const slug = locale.code.toLowerCase();
  await signup(page, `ui-locale-${slug}-${Date.now()}@rakazo.test`, "password12", "Locale QA");
  await completeOnboarding(page, testInfo);
  const settings = await openUserSettings(page);
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
  const picker = settings.getByTestId("ui-locale-select");
  await expect(picker).toHaveAccessibleName("Language");
  await picker.click();
  const option = settings.getByRole("option", { name: locale.label, exact: true });
  await expect(option).toBeVisible();
  await captureScreenshot(page, testInfo, `ui-locale-picker-${slug}`);
  await option.click();
  await expect(settings.getByRole("heading", { name: locale.general, exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: locale.account, exact: true })).toBeVisible();
  await expect(picker).toHaveAccessibleName(locale.language);
  await expect(picker).toHaveText(locale.label);
  const html = page.locator("html");
  await expect(html).toHaveAttribute("lang", locale.code);
  await expect(html).toHaveAttribute("dir", "ltr");
  await captureScreenshot(page, testInfo, `ui-locale-settings-${slug}`);
  await page.reload();
  await expect(html).toHaveAttribute("lang", locale.code);
}

test("account settings language picker includes Simplified Chinese and applies it", async ({
  page,
}, testInfo) => {
  await checkLocale(page, testInfo, {
    code: "zh-CN",
    label: "简体中文",
    general: "通用",
    account: "账户",
    language: "语言",
  });
});

test("account settings language picker includes Korean and applies it", async ({
  page,
}, testInfo) => {
  await checkLocale(page, testInfo, {
    code: "ko",
    label: "한국어",
    general: "일반",
    account: "계정",
    language: "언어",
  });
});

test("account settings language picker includes Spanish and applies it", async ({
  page,
}, testInfo) => {
  await checkLocale(page, testInfo, {
    code: "es",
    label: "Español",
    general: "General",
    account: "Cuenta",
    language: "Idioma",
  });
});

test("account settings language picker includes Russian and persists it", async ({
  page,
}, testInfo) => {
  await checkLocale(page, testInfo, {
    code: "ru",
    label: "Русский",
    general: "Общие",
    account: "Аккаунт",
    language: "Язык",
  });
});

test("account settings language picker includes French and persists it", async ({
  page,
}, testInfo) => {
  await checkLocale(page, testInfo, {
    code: "fr",
    label: "Français",
    general: "Général",
    account: "Compte",
    language: "Langue",
  });
});
