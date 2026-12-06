import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, openIntegrations, signup } from "./helpers";

test("advanced GraphQL install shows Add GraphQL in MCP, OpenAPI, GraphQL, Executor, Treg order", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `graphql-source-${stamp}@rakazo.test`, "password12", `GraphQL ${stamp}`);
  await completeOnboarding(page);

  await openIntegrations(page);
  await expect(page.getByPlaceholder("Search apps")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Add GraphQL", exact: true })).toBeHidden();
  await page.getByTestId("integration-add-menu").click();
  const menu = page.getByRole("menu");
  for (const [index, name] of [
    "Add MCP server",
    "Add OpenAPI",
    "Add GraphQL",
    "Add Executor",
    "Add Treg",
  ].entries()) {
    await expect(menu.getByRole("menuitem").nth(index)).toHaveText(name);
  }
  await captureScreenshot(page, testInfo, "01-graphql-advanced-order");
  await menu.getByRole("menuitem", { name: "Add GraphQL", exact: true }).click();
  await page.getByPlaceholder("Display name").fill("Browser GraphQL");
  await page
    .getByPlaceholder("https://example.com/graphql")
    .fill("https://graphql.example.test/graphql");
  await page.getByRole("button", { name: "Verify and add", exact: true }).click();
  await expect(
    page.getByText(/GRAPHQL · https:\/\/graphql\.example\.test\/graphql · no auth/),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "02-graphql-installed");
});
