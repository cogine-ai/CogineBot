import type { TaughtSkill } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  draftFields,
  draftInput,
  keyboardInputs,
  recordingQueue,
  routineFromSkill,
} from "./teaching";

const skill = {
  id: "lesson",
  botId: "scribe",
  name: "Sort",
  goal: "Sort notes",
  status: "saved",
  playbook: {
    whenToUse: "Each day",
    inputs: ["Folder"],
    steps: ["Open", "Sort"],
    howToCheck: "Read back",
    whatToReturn: "Folder",
    approvalBoundaries: "Ask first",
    failureHandling: "Stop",
  },
} as TaughtSkill;

describe("taught skills", () => {
  it("edits the full playbook, keeping the original draft untouched", () => {
    const form = draftFields(skill);
    expect(draftInput(form)).toEqual({ name: skill.name, playbook: skill.playbook });
    form.name = "  Review  ";
    form.steps = " Open \n\n Review ";
    form.inputs = "";
    expect(draftInput(form)).toEqual({
      name: "Review",
      playbook: { ...skill.playbook, inputs: [], steps: ["Open", "Review"] },
    });
    expect(skill.playbook.steps).toEqual(["Open", "Sort"]);
  });
  it("only prepares a new routine from this Bot's saved version", () => {
    expect(routineFromSkill(skill, "scribe", "lesson")).toMatchObject({
      name: "Sort",
      prompt: expect.stringContaining("2. Sort"),
    });
    expect(routineFromSkill(skill, "other", "lesson")).toBeUndefined();
    expect(routineFromSkill(skill, "scribe", "other")).toBeUndefined();
    expect(routineFromSkill({ ...skill, status: "draft" }, "scribe", "lesson")).toBeUndefined();
  });
  it("routes keyboard edits through recording inputs in their original order", () => {
    expect(keyboardInputs({ type: "text", text: "Hello" })).toEqual([
      { kind: "clipboard", payload: { text: "Hello" } },
    ]);
    expect(keyboardInputs({ type: "backspace", count: 2 })).toEqual(
      Array(2).fill({ kind: "key", payload: { key: "Backspace" } }),
    );
    expect(keyboardInputs({ type: "key", name: "Return" })).toEqual([
      { kind: "key", payload: { key: "Enter" } },
    ]);
    expect(keyboardInputs({ type: "char", text: "a", control: true })).toEqual([
      { kind: "key", payload: { key: "ctrl+a" } },
    ]);
  });
  it("drains input before stopping and drops gestures for a closed surface", async () => {
    let resume!: () => void;
    const first = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const send = vi.fn().mockReturnValueOnce(first);
    const queue = recordingQueue(send, vi.fn());
    queue.add({ kind: "key", payload: { key: "Enter" } });
    queue.add({ kind: "scroll", payload: { direction: "down", amount: 2 } });
    const stop = vi.fn();
    const done = queue.drain().then(stop);
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    resume();
    await done;
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledBefore(stop);
    queue.add({ kind: "key", payload: { key: "Tab" } });
    queue.close();
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("reports failed input and does not replay a queued edit after a failure", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline"));
    const failed = vi.fn();
    const queue = recordingQueue(send, failed);
    queue.add({ kind: "key", payload: { key: "Tab" } });
    queue.add({ kind: "key", payload: { key: "Enter" } });
    await queue.drain();
    expect(failed).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
});
