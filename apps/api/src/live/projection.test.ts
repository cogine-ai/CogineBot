import { expect, it } from "vitest";
import { plainText, safeText } from "./projection.js";

it("only publishes standalone dialogue, never tools or attachment companions", () => {
  expect(plainText([{ kind: "text", text: "A draft is ready" }])).toBe("A draft is ready");
  for (const block of [
    { kind: "text", text: "private", pageContext: {} },
    { kind: "ask", text: "private" },
    { kind: "reasoning", text: "private" },
    { kind: "tool", text: "private" },
    { kind: "text", text: "private", pageCardFallbackFor: {} },
  ])
    expect(plainText([block])).toBeNull();
  expect(
    plainText([
      { kind: "text", text: "summary" },
      { kind: "file", name: "private" },
    ]),
  ).toBeNull();
});
it("withholds the entire message for common secrets, private identifiers, paths and links", () => {
  for (const text of [
    "api_key=abc",
    "password: demo",
    "user@example.test",
    "请看 https://example.test/a",
    "Use /Users/example/demo",
    "验证码 123456",
    "Bearer abc",
    "sk-test-1234567890123",
    "192.168.0.1",
    "私钥是 hello",
    "token\u200b: xyz",
    "cookie=example",
    "13800138000",
    "C:\\Users\\demo",
    "-----BEGIN PRIVATE KEY-----",
    "token=demo\nnext line",
  ])
    expect(safeText(text)).toBe("…");
  expect(safeText("帮我做一个番茄钟")).toBe("帮我做一个番茄钟");
});
it("keeps only public reply prose after bot activity and rejects mixed attachments", () => {
  const activity = [
    { kind: "steps", steps: [{ input: "private" }] },
    { kind: "progress", activity: true, text: "private" },
  ];
  const mixed = [...activity, { kind: "text", text: "地图做好了，可以试听。" }];
  expect(plainText(mixed, true)).toBe("地图做好了，可以试听。");
  expect(plainText(mixed, false)).toBeNull();
  expect(plainText(activity, true)).toBeNull();
  expect(plainText([...mixed, { kind: "file" }], true)).toBeNull();
  expect(plainText([...mixed, { kind: "text", text: "密码是 demo" }], true)).toBe("…");
  expect(
    plainText([...activity, { kind: "text", text: "private", pageContext: {} }], true),
  ).toBeNull();
});
