import { LOCAL_T3_OAUTH_POPUP_NAME } from "@rakazo/contracts/connection-popup";
import { describe, expect, it } from "vitest";
import { oauthPopupSessionPreferences, shouldOpenInAppPopup } from "./window-open.js";

const appOrigin = "https://rakazo.example.com";

describe("desktop child windows", () => {
  it("keeps same-origin app routes in Electron", () => {
    expect(shouldOpenInAppPopup(appOrigin, `${appOrigin}/mcp/oauth/callback`, "_blank")).toBe(true);
  });

  it("opens public Page links in the system browser even on the app origin", () => {
    const slug = `plan-${"x".repeat(43)}`;
    expect(shouldOpenInAppPopup(appOrigin, `${appOrigin}/p/${slug}`, "_blank")).toBe(false);
    expect(shouldOpenInAppPopup(appOrigin, `${appOrigin}/%70/${slug}`, "_blank")).toBe(false);
    expect(shouldOpenInAppPopup(appOrigin, `${appOrigin}/pages`, "_blank")).toBe(true);
  });

  it("opens ordinary external links outside Electron", () => {
    expect(
      shouldOpenInAppPopup(appOrigin, "https://github.com/elie222/rakazo/pull/395", "_blank"),
    ).toBe(false);
  });

  it.each([
    "rakazo-model-oauth",
    "rakazo-mcp-oauth",
    "rakazo-sso-oauth",
    "rakazo-app-connect",
    "rakazo-plugin-connect",
  ])("keeps the intentional %s flow in an Electron popup", (frameName) => {
    expect(
      shouldOpenInAppPopup(appOrigin, "https://provider.example.com/authorize", frameName),
    ).toBe(true);
  });

  it("rejects malformed URLs and non-HTTPS third-party targets", () => {
    expect(shouldOpenInAppPopup(appOrigin, "not a url", "rakazo-model-oauth")).toBe(false);
    expect(
      shouldOpenInAppPopup(appOrigin, "http://provider.example.com", "rakazo-model-oauth"),
    ).toBe(false);
  });
});

it("keeps SSO popups sandboxed in the parent session without a privileged preload", () => {
  expect(oauthPopupSessionPreferences("persist:test-server")).toEqual({
    partition: "persist:test-server",
    preload: "",
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
  });
  expect(oauthPopupSessionPreferences(null)).not.toHaveProperty("partition");
  expect(shouldOpenInAppPopup(appOrigin, "http://provider.example.com", "rakazo-sso-oauth")).toBe(
    false,
  );
});

it("allows the named SSO and local T3 blank popups before provider navigation", () => {
  expect(shouldOpenInAppPopup(appOrigin, "about:blank", "rakazo-sso-oauth")).toBe(true);
  expect(shouldOpenInAppPopup(appOrigin, "about:blank", LOCAL_T3_OAUTH_POPUP_NAME)).toBe(true);
  for (const name of ["_blank", "rakazo-mcp-oauth", ""])
    expect(shouldOpenInAppPopup(appOrigin, "about:blank", name)).toBe(false);
  expect(shouldOpenInAppPopup(appOrigin, "about:blank#unsafe", LOCAL_T3_OAUTH_POPUP_NAME)).toBe(
    false,
  );
  expect(
    shouldOpenInAppPopup(
      appOrigin,
      "https://provider.example.com/authorize",
      LOCAL_T3_OAUTH_POPUP_NAME,
    ),
  ).toBe(false);
});

it("allows the Slack OAuth popup to open before asynchronous authorization", () => {
  const frame = "coginebot-slack-oauth";
  expect(shouldOpenInAppPopup(appOrigin, "about:blank", frame)).toBe(true);
  expect(
    shouldOpenInAppPopup(appOrigin, "https://slack.com/oauth/v2/authorize?state=x", frame),
  ).toBe(true);
  expect(shouldOpenInAppPopup(appOrigin, "https://slack.com/apps", frame)).toBe(false);
  expect(
    shouldOpenInAppPopup(appOrigin, "https://outside.example.test/oauth/v2/authorize", frame),
  ).toBe(false);
});
