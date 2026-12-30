import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";

const price = { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 };

function billingStatus(overrides: Record<string, unknown>) {
  return {
    access: false,
    canManage: true,
    trialAvailable: true,
    trialDays: 7,
    state: "none",
    price,
    seats: 1,
    trialEndsAt: null,
    currentPeriodEndsAt: null,
    cancelAtPeriodEnd: false,
    hasCustomer: false,
    ...overrides,
  };
}

test("billing recovery distinguishes members, missing prices and refresh failures", async ({
  page,
}, testInfo) => {
  let status = billingStatus({ canManage: false });
  let unavailable = false;
  await billedRecoveryPage(
    page,
    () => status,
    () => unavailable,
  );
  const paywall = page.getByTestId("billing-paywall");
  await expect(paywall.getByText("Contact your organization owner", { exact: true })).toBeVisible();
  await expect(paywall.getByRole("button", { name: "Switch Space", exact: true })).toBeVisible();
  await expect(
    paywall.getByRole("button", { name: /Subscribe|Start .*trial|Manage billing/ }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "billing-member-recovery");
  status = billingStatus({ price: null });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(paywall.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(paywall.getByRole("button", { name: /Subscribe|Start .*trial/ })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Subscription required", exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "billing-price-retry");
  unavailable = true;
  await paywall.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(paywall.getByRole("alert")).toHaveText("Could not refresh billing");
  await captureScreenshot(page, testInfo, "billing-refresh-unavailable");
  unavailable = false;
  status = billingStatus({ access: true, state: "active" });
  await paywall.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(paywall).toHaveCount(0);
  await expect(page.getByText("Chief").first()).toBeVisible();
});
