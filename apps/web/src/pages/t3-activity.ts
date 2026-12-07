import type { T3SessionEntry } from "@rakazo/contracts";

type T3Activity =
  | { kind: "commands"; entries: T3SessionEntry[] }
  | { kind: "entry"; entry: T3SessionEntry; showSpeaker: boolean };

export function groupT3Activity(entries: readonly T3SessionEntry[]): T3Activity[] {
  const groups: T3Activity[] = [];
  for (const entry of entries) {
    if (
      entry.kind === "event" &&
      !entry.active &&
      !entry.more &&
      /^(?:\[\s*\])?$/.test(entry.text.trim()) &&
      /^(?:activity|动态|\[\s*\])?$/i.test(entry.title?.trim() ?? "")
    )
      continue;
    const previous = groups.at(-1);
    if (entry.kind === "command") {
      if (previous?.kind === "commands") previous.entries.push(entry);
      else groups.push({ kind: "commands", entries: [entry] });
    } else {
      groups.push({
        kind: "entry",
        entry,
        showSpeaker: previous?.kind !== "entry" || previous.entry.kind !== entry.kind,
      });
    }
  }
  return groups;
}

export function t3CommandParts(text: string) {
  const end = text.indexOf("\n");
  const firstLine = (end === -1 ? text : text.slice(0, end)).trim().replace(/^\$\s+/, "");
  const script = /^\/bin\/zsh\s+-lc\s+(.+)$/.exec(firstLine)?.[1];
  const command = script ? script.replace(/^(['"])(.*)\1$/, "$2") : firstLine;
  return { command, output: end === -1 ? "" : text.slice(end + 1) };
}
