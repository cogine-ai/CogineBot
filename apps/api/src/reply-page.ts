import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { normalizePageTitle, PAGE_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import type { ReplyPageBlock } from "@rakazo/core";
import { replyPageBlocks, textBoundary } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, lockMemberGrant, lockOwnedGroup } from "@rakazo/db";
import { checkPageSource } from "@rakazo/page-kit/validate";
import { visibleBotReply } from "./thread-message-pages.js";
import { assertPrivateBotMode, resolveChatTarget } from "./thread-target.js";

// Insert user-visible strings as literals only. Parse objects as JSON so keys like
// "__proto__" stay data and chart contents can never become authored page code.
function literal(text: string) {
  return JSON.stringify(text)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function buildReplyPage(blocks: readonly ReplyPageBlock[]) {
  const first = blocks[0];
  if (!first) throw new ORPCError("BAD_REQUEST");
  const lead = first.kind === "text" ? first.text.trim().split(/\r?\n/, 1)[0]! : "";
  const heading = lead.replace(/^#{1,6}\s+/, "").replace(/^\*\*(.+)\*\*$/, "$1");
  const chart = blocks.find((block) => block.kind === "chart");
  const plotTitle = typeof chart?.spec.title === "string" ? chart.spec.title : chart?.name;
  const label = normalizePageTitle(heading || plotTitle || "") || "Reply";
  const title = label.slice(0, textBoundary(label, PAGE_TITLE_MAX_LENGTH)).trim();
  const content: string[] = [];
  for (const block of blocks) {
    if (block.kind === "chart") {
      const payload = JSON.stringify({ spec: block.spec, data: block.data });
      content.push(`<Section><Plot {...JSON.parse(${literal(payload)})} /></Section>`);
      continue;
    }
    const text =
      block === first && label === title && (lead.startsWith("#") || lead.length <= 80)
        ? block.text.trim().slice(lead.length).trim()
        : block.text.trim();
    if (text)
      content.push(`<div style={{whiteSpace:"pre-wrap"}}><Text>{${literal(text)}}</Text></div>`);
  }
  const source = `export default function Reply() {
  return <Page title={${literal(title)}}>
    ${content.join("\n    ")}
  </Page>;
}`;
  const check = checkPageSource(source);
  if (!check.ok)
    throw new ORPCError("BAD_REQUEST", { message: "This reply cannot be saved as a page." });
  return { title, source, code: check.code };
}

export async function createReplyPage(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; messageId: string; includeCharts: boolean },
) {
  const target = await resolveChatTarget(prisma, actor, input);
  return prisma.$transaction(async (tx) => {
    if (target.kind === "group") {
      await lockOwnedGroup(tx, actor, target.groupId);
    } else if (target.memberGrant) {
      await lockMemberGrant(tx, actor, target.threadId, target.memberGrant);
    } else {
      const [thread] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM threads WHERE id=${target.threadId} AND "spaceId"=${actor.spaceId}
          AND "userId"=${actor.userId} AND "botId"=${target.botId} FOR SHARE`;
      if (!thread) throw new IsolationError();
      await assertPrivateBotMode(tx, target.botId);
    }
    const reply = await visibleBotReply(tx, target.threadId, input.messageId);
    const blocks = reply && replyPageBlocks(reply);
    if (!blocks?.length) throw new ORPCError("NOT_FOUND");
    if (blocks.some((block) => block.kind === "chart") !== input.includeCharts)
      throw new ORPCError("CONFLICT", { message: "Confirm the current reply before copying." });
    const version = buildReplyPage(blocks);
    return tx.page.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        // A member's private copy must not be attached to another owner's bot.
        botId: target.kind === "bot" && !target.memberGrant ? target.botId : null,
        groupId: target.kind === "group" ? target.groupId : null,
        title: version.title,
        visibility: "private",
        versions: { create: { version: 1, ...version } },
      },
      select: { id: true },
    });
  });
}
