import { describe, expect, it } from "vitest";
import {
  COMPUTER_KEYBOARD_SEED,
  commandsForKeyboardChange,
  normalizeComputerKeyboardEdit,
} from "./computer-keyboard";
import { mobileTerminalUrl, terminalInput } from "./computer-terminal";

describe("mobile terminal", () => {
  const base = "https://api.example.test";
  const local = "http://127.0.0.1:5173/novnc/session/control/test-session/vnc.html?view_only=false";
  it("uses the sealed control socket and keeps the API device mapping", () => {
    expect(mobileTerminalUrl(local, "http://dev.example.test:3110")).toBe(
      "ws://dev.example.test:5173/novnc/session/control/test-session/websockify",
    );
    const remote =
      "https://web.example.test/novnc/session/control/test-session/embed.html?view_only=false&path=websockify";
    expect(mobileTerminalUrl(remote, base)).toBe(
      "wss://web.example.test/novnc/session/control/test-session/websockify",
    );
  });
  it.each([
    null,
    "file:///vnc.html",
    local,
    local.replace("http:", "https:").replace("/control/", "/view/"),
    "https://example.test/vnc.html",
    "https://example.test/novnc/session/control/mock/vnc.html?view_only=true",
  ])("does not open a missing or non-control destination", (value) => {
    expect(mobileTerminalUrl(value, base)).toBeNull();
  });
  it.each([
    ["echo A😀", "echo A", "\x7f"],
    ["echo A😀", "echo A😃", "\x7f😃"],
    ["echo A🍊🍎", "echo A", "\x7f\x7f"],
    ["echo A😀B", "echo A😄B", "\x7f\x7f😄B"],
    ["echo A👋🏽", "echo A", "\x7f\x7f"],
    ["echo A𠮷", "echo A", "\x7f"],
  ])("erases complete code points when changing %s to %s", (oldText, newText, expected) => {
    const edit = normalizeComputerKeyboardEdit(
      COMPUTER_KEYBOARD_SEED + oldText,
      COMPUTER_KEYBOARD_SEED + newText,
    );
    const commands = commandsForKeyboardChange(edit.changes, false);
    expect(commands.map(terminalInput).join("")).toBe(expected);
  });

  it("translates native input, edits, arrows and single-use control keys", () => {
    expect(terminalInput({ type: "text", text: "周一 🌤️" })).toBe("周一 🌤️");
    expect(terminalInput({ type: "key", name: "Return" })).toBe("\r");
    expect(terminalInput({ type: "key", name: "Escape" })).toBe("\x1b");
    expect(terminalInput({ type: "key", name: "Tab" })).toBe("\t");
    expect(terminalInput({ type: "backspace", count: 2 })).toBe("\x7f\x7f");
    expect(terminalInput({ type: "key", name: "ArrowUp" })).toBe("\x1b[A");
    expect(terminalInput({ type: "key", name: "ArrowRight", control: true })).toBe("\x1b[1;5C");
    expect(terminalInput({ type: "char", text: "c", control: true })).toBe("\x03");
    expect(terminalInput({ type: "char", text: "D", control: true })).toBe("\x04");
  });
});
