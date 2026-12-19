// @vitest-environment jsdom
import { GITHUB_APP_SETUP_PATH } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { githubConnectPage } from "./github-connect.js";

it.each([true, false])(
  "keeps the authorization form available while GitHub manages repositories (zh=%s)",
  (zh) => {
    const state = "a".repeat(43);
    const url = `https://github.com/apps/fixture/installations/new?state=${state}`;
    const doc = new DOMParser().parseFromString(
      githubConnectPage(url, state, "nonce", zh),
      "text/html",
    );
    const link = doc.querySelector("a")!;
    expect(link.href).toBe(url);
    expect(link.target).toBe("_blank");
    expect(link.relList.contains("noopener")).toBe(true);
    const form = doc.querySelector("form")!;
    expect(form.closest("details:not([open])")).toBeNull();
    expect(form.getAttribute("action")).toBe(GITHUB_APP_SETUP_PATH);
    expect(new FormData(form).get("state")).toBe(state);
    expect(form.querySelector("input[name=account]:required")).not.toBeNull();
  },
);
