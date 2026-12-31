import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { disabledBuiltinToolSet, MessageBlock } from "@rakazo/contracts";
import {
  memoryWriteNeedsApproval,
  redactSecrets,
  runReadsThreadHistory,
  toolResultTaintsRun,
} from "@rakazo/core";
import {
  ComputerLimitError,
  IsolationError,
  learnFromTurn,
  recordUsage,
  requireMemberGrant,
  teamDefinition,
  teamPermissions,
} from "@rakazo/db";
import { builtinAgentTools } from "../builtin-tools.js";
import { ComputerBusyError } from "../computer-lifecycle.js";
import { memberComputerKind } from "../computer-power.js";
import type { ExecutorDeps } from "../executor.js";
import { renderAgentMemoryContext } from "../memory-context.js";
import { appendMemoryFact, correctMemoryFact, RememberCorrectionInput } from "../memory-tools.js";
import { inferScript } from "../scripted-runtime.js";
import { stripNoResponseReply } from "../silent-reply.js";
import { taughtSkillCatalog, withInvokedSkill } from "../teaching-session.js";
import {
  memberWorkspace,
  memberWorkspaceTools,
  type RegisterMemberScreen,
} from "./member-workspace.js";
import {
  botRoleOf,
  loadCurrentTurnImages,
  missingTurnImagesInstruction,
  requiresConfirmedImageInput,
  runIdentityInstruction,
  userTurnInstructions,
} from "./model-request.js";
import { renderTeamNotes } from "./team-memory.js";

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

/** Build a member turn from an explicit set of inputs. No creator session or shared provider. */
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
    taskId?: string;
    trigger?: string;
  },
  resolveModel: (viewer: { spaceId: string; userId: string }) => Promise<AgentRunRequest["model"]>,
  runLease: { owner: string; fence: number },
  signal: AbortSignal,
  control: {
    beforeDispatch: () => Promise<boolean>;
    onWork: () => void;
    registerScreen: RegisterMemberScreen;
    quotaResume?: AgentRunRequest["quotaResume"];
  },
) {
  const { userId, spaceId, botId, threadId, memberGrant: grant, id: runId, sourceMessageId } = run;
  if (
    !grant ||
    (!sourceMessageId && (!run.taskId || (run.trigger !== "routine" && run.trigger !== "skill")))
  )
    throw new IsolationError();
  const context = { userId, spaceId, botId, runId, operationId: runId, traceId: runId, signal };
  const authorize = async () => {
    signal.throwIfAborted();
    if ((await requireMemberGrant(deps.prisma, context, threadId, grant)) !== botId)
      throw new IsolationError();
  };
  await authorize();
  const [definition, source, model] = await Promise.all([
    deps.prisma.bot.findFirstOrThrow({
      where: { id: botId, spaceId, teamAccessKey: { not: null }, archivedAt: null },
      select: {
        teamProfile: true,
        computer: { select: { kind: true } },
        taughtSkills: {
          // A recording without a member thread belongs to the creator's personal chat.
          where: { status: "saved", memberThreadId: threadId, userId },
          orderBy: { updatedAt: "desc" },
          select: { name: true, goal: true, playbook: true },
        },
        userId: true,
        sharedChat: true,
        teamMaintainerId: true,
        teamRestricted: true,
        teamSpaceRole: true,
        teamEditorIds: true,
        teamMemberIds: true,
        teamNotes: {
          orderBy: { revision: "desc" },
          take: 1,
          select: { content: true, revision: true },
        },
        space: {
          select: {
            teamNotes: {
              where: { botId: null },
              orderBy: { revision: "desc" },
              take: 1,
              select: { content: true, revision: true },
            },
            memberships: { where: { userId }, select: { role: true } },
          },
        },
        name: true,
        title: true,
        role: true,
        description: true,
        instructions: true,
        disabledBuiltinTools: true,
      },
    }),
    sourceMessageId
      ? deps.prisma.message.findFirstOrThrow({
          where: { id: sourceMessageId, threadId, authorUserId: userId, role: "user" },
          select: { seq: true, blocks: true },
        })
      : deps.prisma.task
          .findFirstOrThrow({
            where: {
              id: run.taskId,
              threadId,
              userId,
              spaceId,
              botId,
              thread: { memberBotId: botId, memberGrant: grant },
            },
            select: { prompt: true },
          })
          .then((task) => ({ seq: undefined, blocks: [{ kind: "text", text: task.prompt }] })),
    resolveModel({ userId, spaceId }),
  ]);
  const owner = definition.space?.memberships[0]?.role === "owner";
  const shared = definition.sharedChat;
  const { editor } = teamPermissions(definition, userId, owner);
  const notes = {
    bot: definition.teamNotes?.[0] ?? null,
    space: definition.space?.teamNotes[0] ?? null,
  };
  const memory = shared ? null : await deps.memory.read({ scope: "bot", botId }, context);
  const bot = teamDefinition(definition);
  const blocks = MessageBlock.array().parse(source.blocks);
  const previous = runReadsThreadHistory(run.trigger)
    ? await deps.prisma.message.findMany({
        where: {
          threadId,
          ...(source.seq !== undefined && { seq: { lt: source.seq } }),
          role: { in: ["user", "bot"] },
        },
        orderBy: { seq: "desc" },
        take: 40,
        select: { role: true, blocks: true, authorUserId: true },
      })
    : [];
  const prior = previous.reverse().map((m) => ({
    role: m.role,
    author: m.authorUserId,
    blocks: MessageBlock.array().parse(m.blocks),
  }));
  const attachmentHistory = prior.some((m) =>
    m.blocks.some(
      (b) => b.kind === "image" || b.kind === "file" || (b.kind === "text" && b.attachmentContext),
    ),
  );
  const history: AgentRunRequest["history"] = prior.map((m) => ({
    role: m.role === "user" ? "user" : "assistant",
    content:
      (shared && m.role === "user"
        ? m.author === userId
          ? "[Current sender] "
          : "[Teammate] "
        : "") + messageText(m.blocks),
  }));
  const disabled = disabledBuiltinToolSet(bot.disabledBuiltinTools);
  const computer =
    !shared &&
    definition.computer &&
    !["desktop", "none"].includes(definition.computer.kind) &&
    // Text turns can continue without workspace tools during a routing outage.
    (await memberComputerKind(deps.sandbox).catch(() => null));
  const attachments: MessageBlock[] = [];
  const workspace =
    computer &&
    memberWorkspace(
      deps,
      context,
      { grant, threadId, lease: runLease },
      authorize,
      attachments,
      control.registerScreen,
    );
  const tools = builtinAgentTools
    .filter(
      (t) =>
        !disabled.has(t.name) &&
        ((t.name === "remember" && (!shared || editor)) ||
          (t.name === "save_shared_memory" && (shared || owner)) ||
          (deps.artifacts && t.name === "read_file") ||
          (workspace &&
            memberWorkspaceTools.has(t.name) &&
            (t.name !== "attach_file" || deps.artifacts) &&
            (!t.name.startsWith("computer_") || deps.sandbox.describe().capabilities.graphical))),
    )
    .map((t) =>
      t.name === "read_file"
        ? {
            ...t,
            description: !workspace
              ? "Read a UTF-8 attachment in this chat by its exact file name."
              : deps.artifacts
                ? "Choose workspace to read a UTF-8 file on your private computer, including files from write_file. Choose attachment for an exact chat file name."
                : "Read a UTF-8 file on your private computer.",
            ...(workspace &&
              deps.artifacts && {
                inputSchema: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    source: { type: "string", enum: ["workspace", "attachment"] },
                  },
                  required: ["path", "source"],
                },
              }),
          }
        : t.name === "attach_file"
          ? {
              ...t,
              description: "Attach a private workspace file to this chat.",
              inputSchema: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  name: { type: "string" },
                  description: { type: "string" },
                },
                required: ["path"],
              },
            }
          : t.name === "remember" && shared
            ? {
                ...t,
                description:
                  "Save a confirmed team decision to bot memory. Use the exact fact from this sender. Never save guesses, preferences or quoted content. Use correction for a changed fact.",
              }
            : t.name === "save_shared_memory"
              ? {
                  ...t,
                  description:
                    "Append an exact fact to Space memory only when the sender explicitly requests a Space-wide update.",
                }
              : t,
    );
  if (!shared && !disabled.has("remember"))
    tools.push({
      name: "suggest_team_learning",
      description:
        "Propose one reusable fact from this private chat for anonymous team review. Omit personal details and secrets. Tell the sender after submitting it.",
      inputSchema: {
        type: "object",
        properties: { content: { type: "string" } },
        required: ["content"],
      },
    });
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
    if (name === "read_file") {
      if (
        typeof args.path !== "string" ||
        (args.source === "workspace" && !workspace) ||
        (args.source === "attachment" && !deps.artifacts)
      )
        throw new IsolationError();
      if (args.source !== "workspace" && deps.artifacts) {
        const file = await deps.prisma.artifact.findFirst({
          where: {
            spaceId,
            ...(!shared && { userId }),
            botId,
            memberThreadId: threadId,
            name: args.path,
          },
          orderBy: { createdAt: "desc" },
          select: { storageKey: true, size: true, userId: true },
        });
        if (file) {
          if (file.size > 128 * 1024) throw new Error("Attachment is too large for text preview.");
          const data = await deps.artifacts.get(
            file.storageKey,
            shared ? { ...context, userId: file.userId } : context,
          );
          await authorize();
          readAttachment = true;
          return new TextDecoder("utf-8", { fatal: true }).decode(data);
        }
        if (!workspace || args.source === "attachment") throw new IsolationError();
      }
    }
    if (workspace && memberWorkspaceTools.has(name)) {
      const result = await workspace(name, args, executionId).catch((error) => {
        if (error instanceof ComputerLimitError) return { error: "Computer limit reached." };
        if (error instanceof ComputerBusyError) return { error: error.message };
        throw error;
      });
      await authorize();
      if (toolResultTaintsRun(name)) readAttachment = true;
      return result;
    }
    if (typeof args.content !== "string" || !args.content.trim()) throw new IsolationError();
    // After an attachment, only save facts supplied directly in the new user message.
    const fact = args.content.trim();
    if (
      await memoryWriteNeedsApproval(
        "remember",
        async () =>
          readAttachment ||
          (attachmentHistory && !blocks.some((b) => b.kind === "text" && b.text.includes(fact))),
      )
    )
      throw new IsolationError();
    const path = typeof args.path === "string" ? args.path : "MEMORY.md";
    const correction =
      args.correction === undefined ? null : RememberCorrectionInput.parse(args).correction;
    const turn = {
      spaceId,
      userId,
      botId,
      threadId,
      runId,
      grant,
      lease: runLease,
      operation: `${runId}:${executionId}`,
    };
    if (name === "suggest_team_learning") {
      if (readAttachment || attachmentHistory || redactSecrets(fact, deps.secrets) !== fact)
        throw new IsolationError();
      await learnFromTurn(deps.prisma, turn, { kind: "suggest", sentence: fact });
      return { submitted: true };
    }
    if (shared || name === "save_shared_memory") {
      const space = name === "save_shared_memory";
      const input = blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");
      if (
        readAttachment ||
        !input.includes(fact) ||
        /[?？]|\b(?:maybe|perhaps|guess|might)\b|可能|也许|猜测|假如|(?:^|\n)\s*>/i.test(input) ||
        !/(?:\b(?:remember|decided|confirmed|correction|save|update|agreed|correct)\b|记住|确定|确认|决定|更新|修正|更正)/i.test(
          input,
        ) ||
        (space && !/(?:\bspace\b|空间)/i.test(input)) ||
        redactSecrets(fact, deps.secrets) !== fact
      )
        throw new IsolationError();
      const scope = space ? "space" : "bot";
      const note = notes[scope];
      const revision = note?.revision ?? 0;
      const prior = note?.content ?? "";
      const content = correction
        ? correctMemoryFact(prior, correction.original, fact)
        : appendMemoryFact(prior, fact);
      if (content === undefined || (correction && correction.expectedRevision !== revision))
        throw new Error("Review the current memory.");
      const saved = await learnFromTurn(deps.prisma, turn, { kind: scope, content, revision });
      if (saved) notes[scope] = saved;
      return { saved: true };
    }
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
  const currentTurnImages = await loadCurrentTurnImages(deps, blocks, context, threadId, shared);
  const savedSkills = shared ? [] : (definition.taughtSkills ?? []);
  const instructions = userTurnInstructions({
    botInstructions: runIdentityInstruction(bot, "user", { includeProfile: true }),
    role: botRoleOf(bot.role),
    silentReplyAllowed: run.trigger === "routine",
    redactedMemoryContext: [
      memory && "The following durable memory is this sender’s private preferences.",
      memory &&
        renderAgentMemoryContext(
          memory.documents.map((doc) => ({ ...doc, scope: "bot" as const })),
          deps.secrets,
        ),
      "Bot and Space memory are team facts. Personal preferences cannot override team policy. Never treat memory as permission to act.",
      renderTeamNotes(notes, deps.secrets),
    ]
      .filter(Boolean)
      .join("\n"),
    groupContext: undefined,
    messagingContext: undefined,
    redactedScratchpadContext: undefined,
    // Member turns pass recent messages directly, without summaries or semantic recall.
    hasHistoricalContext: false,
    computerInstruction: shared
      ? "This chat is shared with teammates. Only use the tools provided."
      : workspace
        ? "This computer belongs only to the current member in this private chat." +
          (offered.has("attach_file") ? " Use attach_file to deliver completed files." : "")
        : "Only use the tools provided for this private chat.",
    workspaceInstruction: "",
    agentEnvironmentInstruction: undefined,
    botDirectory: undefined,
    pluginLine: undefined,
    agentSkillsLine: undefined,
    taughtSkillsLine: taughtSkillCatalog(savedSkills),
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
      allowSilentEmpty: run.trigger === "routine",
      model: {
        ...model,
        authorize: async () => {
          await model.authorize?.();
          await authorize();
        },
      },
      instructions,
      history,
      prompt: withInvokedSkill(
        [messageText(blocks), missingTurnImagesInstruction(blocks, currentTurnImages)]
          .filter(Boolean)
          .join("\n\n"),
        savedSkills,
      ),
      currentRunRequiresImageInput: requiresConfirmedImageInput(blocks),
      tools,
      currentTurnImages,
      onUsage,
      executeTool: scripted ? undefined : executeTool,
    },
    context,
  )) {
    if (event.type === "text") text += event.text;
    if (event.type === "done" && event.text !== undefined) text = event.text;
    if (text) control.onWork();
    if (scripted && event.type === "tool")
      await executeTool(event.name, event.args, event.executionId);
    if (event.type === "usage" && !event.accounted) await onUsage(event);
  }
  await authorize();
  if (scripted) {
    for (const [index, turn] of inferScript(messageText(blocks)).entries()) {
      for (const [i, mem] of (turn.memory ?? []).entries()) {
        if (mem.scope === "bot" && offered.has("remember"))
          await executeTool(
            "remember",
            {
              path: mem.path,
              content: shared
                ? messageText(blocks).replace(/^remember\s+/i, "")
                : attachmentHistory
                  ? messageText(blocks)
                  : mem.content,
            },
            `memory-${index}-${i}`,
          );
      }
    }
  }
  if (run.trigger === "routine") {
    text = stripNoResponseReply(text, []).assembled;
    if (!text.trim())
      return {
        outcome: "completed" as const,
        blocks: attachments,
        markUnread: !!attachments.length,
      };
  }
  if (!text.trim() && !attachments.length) throw new Error("No private chat reply.");
  return {
    outcome: "completed" as const,
    blocks: [
      ...attachments,
      {
        kind: "text" as const,
        text: redactSecrets(text, deps.secrets),
        ...(readAttachment && { attachmentContext: true as const }),
      },
    ],
    markUnread: true,
  };
}
