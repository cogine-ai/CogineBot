import { terminalSocketUrl } from "@rakazo/contracts";
import { embeddableScreenUrl } from "./computer";
import type { ComputerKeyboardCommand } from "./computer-keyboard";

/** Only a control URL issued by the screen proxy can open a terminal. */
export function mobileTerminalUrl(value: string | null, base: string) {
  const resolved = embeddableScreenUrl(value, base);
  if (!resolved) return null;
  const url = new URL(resolved);
  if (
    url.username ||
    url.password ||
    (new URL(base).protocol === "https:" && url.protocol !== "https:") ||
    !/^\/novnc\/session\/control\/[^/]+\/[^/]*$/.test(url.pathname) ||
    url.searchParams.get("view_only") !== "false"
  )
    return null;
  return terminalSocketUrl(resolved, base);
}

const arrows = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D" };

export function terminalInput(command: ComputerKeyboardCommand): string {
  switch (command.type) {
    case "text":
      return command.text;
    case "backspace":
      return "\x7f".repeat(command.count);
    case "char": {
      if (!command.control) return command.text;
      if (command.text === " ") return "\0";
      if (command.text === "?") return "\x7f";
      const key = command.text.toUpperCase().charCodeAt(0);
      return key >= 64 && key <= 95 ? String.fromCharCode(key - 64) : "";
    }
    case "key": {
      switch (command.name) {
        case "Escape":
          return "\x1b";
        case "Tab":
          return "\t";
        case "Return":
          return "\r";
        case "Backspace":
          return command.control ? "\x08" : "\x7f";
        default:
          return (command.control ? "\x1b[1;5" : "\x1b[") + arrows[command.name];
      }
    }
  }
}
