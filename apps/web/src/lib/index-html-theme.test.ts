import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { darkTokens, lightTokens } from "@rakazo/ui-tokens";
import { describe, expect, it } from "vitest";
import { applyIndexHtmlTheme } from "../index-html-theme.js";

describe("index.html theme bootstrap", () => {
  const html = applyIndexHtmlTheme(
    readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8"),
    lightTokens.background,
    darkTokens.background,
  );

  it("uses the shared background tokens for theme-color", () => {
    expect(html).toContain(
      `<meta name="theme-color" content="${darkTokens.background.toLowerCase()}" />`,
    );
    expect(html).toContain(
      `theme === "light" ? "${lightTokens.background.toLowerCase()}" : "${darkTokens.background.toLowerCase()}"`,
    );
  });
});
