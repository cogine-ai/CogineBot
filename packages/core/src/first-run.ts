import type { MessageBlock } from "@rakazo/contracts";

export const modelConnectionPrompt =
  "I need a model to help with your requests. Connect one here to get started.";

export const modelConnectionBlocks: MessageBlock[] = [
  { kind: "text", text: modelConnectionPrompt },
  { kind: "first_run_action", action: "connect_model" },
];
