import { expect, it, vi } from "vitest";
import { errorText } from "./user-error";

vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray) => `translated: ${parts.join("")}`,
}));

it("localizes a routine cron rejection even if the server changes its wording", () => {
  const error = Object.assign(new Error("Invalid schedule"), {
    code: "BAD_REQUEST",
    data: { reason: "invalid_routine_cron" },
  });
  expect(errorText(error)).toBe("translated: Enter a valid cron expression.");
});

it("recognizes the previous server's cron error without relabeling other failures", () => {
  const message = "Enter a valid cron expression.";
  const legacy = Object.assign(new Error(message), { code: "BAD_REQUEST" });
  expect(errorText(legacy)).toBe(`translated: ${message}`);
  expect(errorText(Object.assign(legacy, { data: { reason: "other" } }))).toBe(message);
  expect(errorText(Object.assign(new Error(message), { code: "CONFLICT" }))).toBe(message);
  expect(errorText(new Error("Start time must be in the future."))).toBe(
    "Start time must be in the future.",
  );
});
