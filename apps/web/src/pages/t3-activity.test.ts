import type { T3SessionEntry } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { groupT3Activity, t3CommandParts } from "./t3-activity";

function activity(position: number, kind: T3SessionEntry["kind"], text: string): T3SessionEntry {
  return {
    position,
    kind,
    text,
    failed: false,
    active: false,
    title: null,
    updatedAt: null,
    more: null,
  };
}

it("groups commands across empty events without removing meaningful activity", () => {
  const entries = [
    activity(0, "command", "wc -l examples.txt"),
    activity(1, "event", "[]"),
    { ...activity(2, "command", "cat missing.txt"), failed: true },
    { ...activity(3, "event", ""), title: "Approval requested" },
    activity(4, "command", "cat examples.txt"),
  ];
  const grouped = groupT3Activity(entries);
  expect(grouped.map(({ kind }) => kind)).toEqual(["commands", "entry", "commands"]);
  expect(grouped[0]).toMatchObject({ entries: [entries[0], entries[2]] });
  expect(grouped[1]).toMatchObject({ entry: entries[3] });
});

it("displays the inner command and preserves multiline output", () => {
  expect(t3CommandParts("/bin/zsh -lc ' /bin/zsh --version'\nfirst line\nsecond line")).toEqual({
    command: " /bin/zsh --version",
    output: "first line\nsecond line",
  });
  expect(t3CommandParts("$ wc -l examples.txt")).toEqual({
    command: "wc -l examples.txt",
    output: "",
  });
});

it("preserves failures and active events even without output", () => {
  const failed = { ...activity(0, "event", "[]"), failed: true };
  const active = { ...activity(1, "event", ""), active: true };
  expect(groupT3Activity([failed, active])).toMatchObject([{ entry: failed }, { entry: active }]);
});
