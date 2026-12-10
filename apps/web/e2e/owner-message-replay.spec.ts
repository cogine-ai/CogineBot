import { readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { OwnerMessageFixture } from "../../../packages/testkit/src/owner-message-replay";
import { captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

const casesFile = process.env.OWNER_MESSAGE_REPLAY_CASES;

test.skip(!casesFile, "Requires the isolated offline owner message replay");

test("captures owner chat, notification payloads, choices and peer delivery", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  const { cases } = JSON.parse(await readFile(casesFile!, "utf8")) as OwnerMessageFixture;
  const api = new URL(process.env.API_URL!);
  expect(api.hostname).toBe("127.0.0.1");
  expect(process.env.VERIFY_ISOLATED_DATABASE).toMatch(/^rakazo_e2e_/);
  const endpoint = (path: string) => new URL(`/__e2e/owner-message/${path}`, api).href;
  await page.setViewportSize({ width: 1440, height: 900 });
  await signup(page, "owner-message-replay@example.test", "fixture-password-12", "Fixture Owner");
  let modelSelection:
    | { provider: string; modelId: string; modelCredentialId: string; expectedRevision: number }
    | undefined;
  if (process.env.OWNER_MESSAGE_REPLAY_MODEL) {
    await page.waitForURL(/\/(onboarding|app)/);
    const connection = await rpc<{ id: string; connectionRevision: number }>(
      page,
      "models/connect",
      {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:14622/v1",
        modelId: "owner-replay",
        enabledModelIds: ["owner-replay"],
        apiKey: "fixture-only",
      },
    );
    modelSelection = {
      provider: "openai-compatible",
      modelId: "owner-replay",
      modelCredentialId: connection.id,
      expectedRevision: connection.connectionRevision,
    };
    await rpc(page, "models/setDefault", modelSelection);
  }
  await completeOnboarding(page);
  const setup = await page.request.post(endpoint("setup"));
  expect(setup.ok()).toBe(true);
  const { spaceId, testers, ordinaryBotId } = await setup.json();
  if (modelSelection) {
    const selected = await page.request.post("/rpc/models/setDefault", {
      headers: { "x-rakazo-space-id": spaceId },
      data: { json: modelSelection },
    });
    expect(selected.ok()).toBe(true);
  }
  await page.evaluate((id) => localStorage.setItem("rakazo:space-id", id), spaceId);
  if (!process.env.OWNER_MESSAGE_REPLAY_MODEL) {
    await page.goto(`/app/${ordinaryBotId}`);
    const composer = page.getByTestId("composer-bar").locator('textarea[name="chat-message"]');
    await composer.fill("owner-message/D\nCheck the ordinary chat control.");
    await composer.press("Enter");
    const raw = cases.find(({ key }) => key === "D")!.text;
    await expect(page.getByTestId("message-bot-bubble").filter({ hasText: raw })).toBeVisible();
  }
  const chat = page.getByTestId("transcript");
  const visible: Record<
    string,
    { body: string; options: string[]; links: string[]; surface: "question" | "chat" }
  > = {};
  const failures: string[] = [];
  for (const sample of cases) {
    try {
      await page.goto(`/app/${testers[sample.key].botId}`);
      await expect(chat).toBeVisible();
      const triggered = await page.request.post(endpoint(sample.key));
      expect(triggered.ok()).toBe(true);
      const question = chat.getByTestId("message-ask-card").first();
      const message = chat.getByTestId("message-bot-bubble").first();
      const anyCard = question.or(message).first();
      if (!(await anyCard.isVisible())) {
        await expect(async () => {
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(anyCard).toBeVisible({ timeout: 1_500 });
        })
          .toPass({
            timeout: process.env.OWNER_MESSAGE_REPLAY_MODEL ? 65_000 : 12_000,
            intervals: [500, 1_000],
          })
          .catch(async (error) => {
            const evidence = await (await page.request.get(endpoint("evidence"))).json();
            await writeFile(
              info.outputPath("partial.json"),
              JSON.stringify({ visible, failures, ...evidence }, null, 2),
            );
            throw error;
          });
      }
      const isQuestion = await question.isVisible();
      const card = isQuestion ? question : message;
      const body = isQuestion ? card.locator("[data-question-body]") : card;
      visible[sample.key] = {
        body: await body.innerText(),
        options: isQuestion
          ? await card.getByTestId("ask-options").getByRole("button").allInnerTexts()
          : [],
        links: await body
          .getByRole("link")
          .evaluateAll((links) => links.map((link) => link.textContent ?? "")),
        surface: isQuestion ? "question" : "chat",
      };
      await card.scrollIntoViewIfNeeded();
      await captureScreenshot(page, info, sample.key);
      if (isQuestion !== (sample.surface === "question"))
        failures.push(`${sample.key}: model output had a different visible surface`);
    } catch (error) {
      failures.push(
        `${sample.key}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      );
    }
  }
  const response = await page.request.get(endpoint("evidence"));
  expect(response.ok()).toBe(true);
  const evidence = await response.json();
  await writeFile(
    info.outputPath("observed.json"),
    JSON.stringify({ visible, failures, ...evidence }, null, 2),
  );
  expect(evidence.pushes.length).toBeGreaterThanOrEqual(3);
  if (!process.env.OWNER_MESSAGE_REPLAY_MODEL) {
    expect(evidence.peer).toContain(cases.find(({ key }) => key === "H")!.text);
    for (const key of ["D", "E", "F", "H"])
      expect(evidence.observations[key].boardTools).toEqual(["work_pool_comment"]);
  }
  if (process.env.OWNER_MESSAGE_REPLAY_VERIFY === "1") {
    expect(evidence.boardQueries).toContain("fixture/repo:pull:607");
    expect(evidence.boardQueries).toContain("fixture/repo:issue:608");
    expect(evidence.boardQueries).not.toContain("other/repo:pull:607");
    expect(visible.G?.body).toContain("限制外部导出");
    expect(visible.G?.body).toContain("CSV 列顺序");
    expect(visible.G?.body).not.toMatch(/#609|#610/);
    expect(visible.G?.links).toContain("Work item details");
  }
  expect(failures).toEqual([]);
  const holdSeconds = Number(process.env.OWNER_MESSAGE_REPLAY_MOBILE_HOLD ?? 0);
  if (holdSeconds > 0 && holdSeconds <= 240) {
    await new Promise((resolve) => setTimeout(resolve, holdSeconds * 1000));
  }
});
