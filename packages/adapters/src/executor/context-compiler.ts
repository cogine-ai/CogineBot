import { userTurnInstructions } from "./model-request.js";

export type StableSystemPrefixInput = Omit<
  Parameters<typeof userTurnInstructions>[0],
  "botDirectory" | "redactedScratchpadContext" | "redactedTicketContext"
>;

export type VolatileTurnEnvelopeInput = {
  /** Space teammate directory (includes live `in progress` load & changes when bots are added/archived). */
  botDirectory?: string | undefined;
  /** Open Holdings list (changes whenever a holding is created, updated, or closed). */
  redactedScratchpadContext?: string | undefined;
  /** Compact summary of this bot's active schedules (routines) in the current scope. */
  redactedActiveSchedulesContext?: string | undefined;
  /** Open ticket queue snapshot (volatile across runs). */
  redactedTicketContext?: string | undefined;
  /** Compact volatile T3 session roster (timestamp-free, untrusted metadata). */
  redactedT3FleetContext?: string | undefined;
  /** Authoritative peer delegation WaitSet status for `peer_return` wakes. */
  peerWaitSetContext?: string | undefined;
};

export type CompiledRunContext = {
  /** Strictly stable system prompt prefix suitable for cross-run KV cache reuse. */
  instructions: string;
  /**
   * Per-turn volatile runtime context delivered via `AgentRunRequest.volatileContext`
   * (appended only to the final LLM turn message inside Pi runtime, never mutating
   * `systemPrompt`, `history`, `request.prompt`, `ScriptedAgentRuntime`, or `ask_user` recovery).
   */
  volatileContext: string | undefined;
};

/**
 * Layer-1 ContextCompiler: enforces a hard structural boundary between:
 *  1) `instructions` (immutable/stable system prefix + security-authoritative instructions)
 *  2) `volatileContext` (per-turn volatile data snapshots such as teammate directory/load,
 *     open holdings, open tickets, and peer waitset state)
 */
export function compileRunContext(input: {
  stable: StableSystemPrefixInput;
  volatile: VolatileTurnEnvelopeInput;
}): CompiledRunContext {
  const instructions = userTurnInstructions({
    ...input.stable,
    botDirectory: undefined,
    redactedScratchpadContext: undefined,
    redactedTicketContext: undefined,
  })
    .filter((section): section is string => Boolean(section))
    .join("\n\n");

  const volatileSections = [
    input.volatile.botDirectory,
    input.volatile.redactedScratchpadContext,
    input.volatile.redactedActiveSchedulesContext,
    input.volatile.redactedTicketContext,
    input.volatile.redactedT3FleetContext,
    input.volatile.peerWaitSetContext,
  ].filter((section): section is string => Boolean(section?.trim()));

  const volatileContext =
    volatileSections.length > 0
      ? `<rakazo_turn_context>\n${volatileSections.join("\n\n")}\n</rakazo_turn_context>`
      : undefined;

  return { instructions, volatileContext };
}
