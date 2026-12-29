import type { SkillPlaybook, TaughtSkill } from "@rakazo/contracts";
import { computerInputForDomKey, formatSkillRunPrompt } from "@rakazo/core";
import type { ComputerKeyboardCommand } from "./computer-keyboard";

export function draftFields(skill: Pick<TaughtSkill, "name" | "goal" | "playbook">) {
  const { playbook } = skill;
  return {
    ...playbook,
    name: skill.name || skill.goal.slice(0, 80),
    inputs: playbook.inputs.join("\n"),
    steps: playbook.steps.join("\n"),
  };
}

export type TeachingFields = ReturnType<typeof draftFields>;

export function draftInput({ name, inputs, steps, ...text }: TeachingFields): {
  name: string;
  playbook: SkillPlaybook;
} {
  const lines = (value: string) =>
    value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  return { name: name.trim(), playbook: { ...text, inputs: lines(inputs), steps: lines(steps) } };
}

export function routineFromSkill(skill: TaughtSkill, botId: string, skillId: string) {
  if (skill.botId !== botId || skill.id !== skillId || skill.status !== "saved") return undefined;
  const name = skill.name || skill.goal.slice(0, 80);
  return { name: name.slice(0, 80), prompt: formatSkillRunPrompt(name, skill.playbook) };
}

export type TeachingInput =
  | {
      kind: "pointer";
      payload: {
        x: number;
        y: number;
        type: "click" | "down" | "move" | "up";
        button: "left" | "right";
      };
    }
  | { kind: "scroll"; payload: { direction: "up" | "down"; amount: number } }
  | { kind: "key"; payload: { key: string } }
  | { kind: "clipboard"; payload: { text: string; sensitive?: true } };

export function keyboardInputs(command: ComputerKeyboardCommand): TeachingInput[] {
  if (command.type === "text") return [{ kind: "clipboard", payload: { text: command.text } }];
  if (command.type === "backspace")
    return Array.from({ length: command.count }, () => ({
      kind: "key",
      payload: { key: "Backspace" },
    }));
  const key =
    command.type === "char" ? command.text : command.name === "Return" ? "Enter" : command.name;
  if (!command.control) return [{ kind: "key", payload: { key } }];
  const mapped = computerInputForDomKey(key);
  return [{ kind: "key", payload: { key: `ctrl+${mapped.kind === "key" ? mapped.key : key}` } }];
}

// A queued edit depends on every preceding edit. Stop the sequence on a
// missed input and never let Stop finalize ahead of an in-flight gesture.
export function recordingQueue(send: (input: TeachingInput) => Promise<void>, failed: () => void) {
  let open = true;
  let tail = Promise.resolve();
  return {
    add(input: TeachingInput) {
      tail = tail.then(async () => {
        if (!open) return;
        try {
          await send(input);
        } catch {
          if (open) failed();
          open = false;
        }
      });
      return tail;
    },
    drain: async () => {
      await tail;
      return open;
    },
    close() {
      open = false;
    },
  };
}
