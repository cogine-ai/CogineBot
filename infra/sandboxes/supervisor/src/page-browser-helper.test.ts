import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cwd = fileURLToPath(new URL("../../computer/", import.meta.url));
// Only offline helpers belong here. Desktop and retention tests need the computer image.
const suites = [
  ...globSync("test_page_browser*.py", { cwd }).sort(),
  "test_page_secrets.py",
  "test_install_agent_browser.py",
  "test_control_manage.py",
];

it.each(suites)("runs the offline computer checks in %s", (file) => {
  const result = spawnSync("python3", ["-B", "-m", "unittest", file], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
