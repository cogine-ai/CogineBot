import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { disabledBuiltinToolSet, MessageBlock } from "@rakazo/contracts";
import { memoryWriteNeedsApproval, redactSecrets } from "@rakazo/core";
import { IsolationError, recordUsage, requireMemberGrant, teamDefinition } from "@rakazo/db";
import { builtinAgentTools } from "../builtin-tools.js";
import type { ExecutorDeps } from "../executor.js";
import { renderAgentMemoryContext } from "../memory-context.js";
import { appendMemoryFact, correctMemoryFact, RememberCorrectionInput } from "../memory-tools.js";
import { inferScript } from "../scripted-runtime.js";
import {
  botRoleOf,
  loadCurrentTurnImages,
  missingTurnImagesInstruction,
  requiresConfirmedImageInput,
  runIdentityInstruction,
  userTurnInstructions,
} from "./model-request.js";

function messageText(blocks: MessageBlock[]) {
  return blocks
    .map((block) =>
      block.kind === "text"
        ? block.text
        : block.kind === "file" || block.kind === "image"
          ? `[Attachment: ${block.name}]`
          : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** Build a private turn from an explicit set of inputs. No creator session or shared provider. */
export async function executeMemberTurn(
  deps: ExecutorDeps,
  run: {
    id: string;
    userId: string;
    spaceId: string;
    botId: string;
    threadId: string;
    sourceMessageId: string | null;
    memberGrant: string | null;
  },
  resolveModel: (viewer: { spaceId: string; userId: string }) => Promise<AgentRunRequest["model"]>,
  runLease: { owner: string; fence: number },
  signal: AbortSignal,
  control: {
    beforeDispatch: () => Promise<boolean>;
    onWork: () => void;
    quotaResume?: AgentRunRequest["quotaResume"];
  },
) {
  const { userId, spaceId, botId, threadId, memberGrant: grant, id: runId, sourceMessageId } = run;
  if (!grant || !sourceMessageId) throw new IsolationError();
  const context = { userId, spaceId, botId, runId, operationId: runId, traceId: runId, signal };
  const authorize = async () => {
    signal.throwIfAborted();
    if ((await requireMemberGrant(deps.prisma, context, threadId, grant)) !== botId)
      throw new IsolationError();
  };
  await authorize();
  const [definition, source, model, memory] = await Promise.all([
    deps.prisma.bot.findFirstOrThrow({
      where: { id: botId, spaceId, teamAccessKey: { not: null }, archivedAt: null },
      select: {
        teamProfile: true,
        name: true,
        title: true,
        role: true,
        description: true,
        instructions: true,
        disabledBuiltinTools: true,
      },
    }),
    deps.prisma.message.findFirstOrThrow({
      where: { id: sourceMessageId, threadId, authorUserId: userId, role: "user" },
      select: { seq: true, blocks: true },
    }),
    resolveModel({ userId, spaceId }),
    deps.memory.read({ scope: "bot", botId }, context),
  ]);
  const bot = teamDefinition(definition);
  const blocks = MessageBlock.array().parse(source.blocks);
  const previous = await deps.prisma.message.findMany({
    where: { threadId, seq: { lt: source.seq }, role: { in: ["user", "bot"] } },
    orderBy: { seq: "desc" },
    take: 40,
    select: { role: true, blocks: true },
  });
  const prior = previous.reverse().map((m) => ({
    role: m.role,
    blocks: MessageBlock.array().parse(m.blocks),
  }));
  const attachmentHistory = prior.some((m) =>
    m.blocks.some(
      (b) => b.kind === "image" || b.kind === "file" || (b.kind === "text" && b.attachmentContext),
    ),
  );
  const history: AgentRunRequest["history"] = prior.map((m) => ({
    role: m.role === "user" ? "user" : "assistant",
    content: messageText(m.blocks),
  }));
  const disabled = disabledBuiltinToolSet(bot.disabledBuiltinTools);
  const tools = builtinAgentTools
    .filter(
      (t) =>
        !disabled.has(t.name) &&
        (t.name === "remember" || (deps.artifacts && t.name === "read_file")),
    )
    .map((t) =>
      t.name === "read_file"
        ? {
            ...t,
            description: "Read a UTF-8 attachment in this private chat by its exact file name.",
          }
        : t,
    );
  const offered = new Set(tools.map((tool) => tool.name));
  for (const tool of builtinAgentTools) if (!offered.has(tool.name)) disabled.add(tool.name);
  let readAttachment = blocks.some((block) => block.kind === "image");
  const executeTool: NonNullable<AgentRunRequest["executeTool"]> = async (
    name,
    args,
    executionId,
  ) => {
    await authorize();
    if (!offered.has(name)) throw new IsolationError();
    control.onWork();
    if (name === "read_file" && deps.artifacts && typeof args.path === "string") {
      const file = await deps.prisma.artifact.findFirstOrThrow({
        where: { spaceId, userId, botId, memberThreadId: threadId, name: args.path },
        orderBy: { createdAt: "desc" },
        select: { storageKey: true, size: true },
      });
      if (file.size > 128 * 1024) throw new Error("Attachment is too large for text preview.");
      const data = await deps.artifacts.get(file.storageKey, context);
      await authorize();
      readAttachment = true;
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    }
    if (name !== "remember" || typeof args.content !== "string" || !args.content.trim())
      throw new IsolationError();
    // After an attachment, only save facts supplied directly in the new user message.
    const fact = args.content.trim();
    if (
      await memoryWriteNeedsApproval(
        name,
        async () =>
          readAttachment ||
          (attachmentHistory && !blocks.some((b) => b.kind === "text" && b.text.includes(fact))),
      )
    )
      throw new IsolationError();
    const path = typeof args.path === "string" ? args.path : "MEMORY.md";
    const correction =
      args.correction === undefined ? null : RememberCorrectionInput.parse(args).correction;
    const current = (await deps.memory.read({ scope: "bot", botId, path }, context)).documents[0];
    const expectedRevision = current?.revision ?? 0;
    if (correction && correction.expectedRevision !== expectedRevision)
      throw new Error("Saved fact changed. Review the current memory.");
    const before = current?.content ?? "";
    const content = correction
      ? correctMemoryFact(before, correction.original, args.content)
      : appendMemoryFact(before, args.content);
    if (content === undefined) throw new Error("Saved fact changed. Review the current memory.");
    const saved = await deps.memory.commit(
      {
        scope: "bot",
        botId,
        path,
        content,
        memberChat: { threadId, grant },
        sourceRunId: runId,
        sourceThreadId: threadId,
        expectedRevision,
        runLease,
        runApproval: { tool: "remember" },
        idempotencyKey: `${runId}:${executionId}`,
      },
      context,
    );
    return { path, revision: saved.revision };
  };
  const onUsage: NonNullable<AgentRunRequest["onUsage"]> = async (event) => {
    await recordUsage(deps.prisma, event, {
      spaceId,
      userId,
      botId,
      runId,
      operationId: runId,
      parentRunId: runId,
    });
  };
  const currentTurnImages = await loadCurrentTurnImages(deps, blocks, context, threadId);
  const instructions = userTurnInstructions({
    botInstructions: runIdentityInstruction(bot, "user", { includeProfile: true }),
    role: botRoleOf(bot.role),
    silentReplyAllowed: false,
    redactedMemoryContext: renderAgentMemoryContext(
      memory.documents.map((doc) => ({ ...doc, scope: "bot" as const })),
      deps.secrets,
    ),
    groupContext: undefined,
    messagingContext: undefined,
    redactedScratchpadContext: undefined,
    // Private member chats do not inject compacted summaries or recalled semantic memory;
    // keeping this constant prevents Turn 1 -> Turn 2 systemPrompt cache invalidation.
    hasHistoricalContext: false,
    computerInstruction: "Only use the tools provided for this private chat.",
    workspaceInstruction: "",
    agentEnvironmentInstruction: undefined,
    botDirectory: undefined,
    pluginLine: undefined,
    agentSkillsLine: undefined,
    taughtSkillsLine: undefined,
    disabledBuiltinTools: disabled,
  })
    .filter(Boolean)
    .join("\n\n");
  await authorize();
  const scripted = deps.runtime.describe().capabilities.scripted;
  let text = "";
  if (!(await control.beforeDispatch())) return null;
  for await (const event of deps.runtime.run(
    {
      botId,
      threadId,
      runId,
      sourceMessageId,
      quotaResume: control.quotaResume,
      model: {
        ...model,
        authorize: async () => {
          await model.authorize?.();
          await authorize();
        },
      },
      instructions,
      history,
      prompt: [messageText(blocks), missingTurnImagesInstruction(blocks, currentTurnImages)]
        .filter(Boolean)
        .join("\n\n"),
      currentRunRequiresImageInput: requiresConfirmedImageInput(blocks),
      tools,
      currentTurnImages,
      onUsage,
      executeTool: scripted ? undefined : executeTool,
    },
    context,
  )) {
    if (event.type === "text") text += event.text;
    if (event.type === "done" && event.text) text = event.text;
    if (text) control.onWork();
    if (scripted && event.type === "tool")
      await executeTool(event.name, event.args, event.executionId);
    if (event.type === "usage" && !event.accounted) await onUsage(event);
  }
  await authorize();
  if (scripted) {
    for (const [index, turn] of inferScript(messageText(blocks)).entries()) {
      for (const [i, mem] of (turn.memory ?? []).entries()) {
        if (mem.scope === "bot")
          await executeTool(
            "remember",
            { path: mem.path, content: attachmentHistory ? messageText(blocks) : mem.content },
            `memory-${index}-${i}`,
          );
      }
    }
  }
  if (!text.trim()) throw new Error("No private chat reply.");
  return {
    outcome: "completed" as const,
    blocks: [
      {
        kind: "text" as const,
        text: redactSecrets(text, deps.secrets),
        ...(readAttachment && { attachmentContext: true as const }),
      },
    ],
    markUnread: true,
  };
}
