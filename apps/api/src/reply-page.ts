import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { normalizePageTitle, PAGE_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import type { ReplyPageBlock } from "@rakazo/core";
import { replyPageBlocks, textBoundary } from "@rakazo/core";
import { parseMarkdown } from "@rakazo/core/markdown";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, lockMemberGrant, lockOwnedGroup } from "@rakazo/db";
import { checkPageSource } from "@rakazo/page-kit/validate";
import { visibleBotReply } from "./thread-message-pages.js";
import { assertPrivateBotMode, resolveChatAction } from "./thread-target.js";

// Insert user-visible strings as literals only. Parse objects as JSON so keys like
// "__proto__" stay data and chart contents can never become authored page code.
function literal(text: string) {
  return JSON.stringify(text)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

type CopyPart = ReplyPageBlock | { kind: "code"; text: string };

// The Page text component applies inline Markdown. Keep code out of that second pass.
function splitCode(block: ReplyPageBlock): CopyPart[] {
  if (block.kind !== "text" || !/(?:`{3,}|~{3,}| {4}|\t)/.test(block.text)) return [block];
  const parts: CopyPart[] = [];
  let start = 0;
  const prose = (end: number) => {
    const text = block.text.slice(start, end).trim();
    if (text) parts.push({ kind: "text", text });
  };
  const pending = parseMarkdown(block.text).children.reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
    }
    if (node.type !== "code" || !node.position) continue;
    const from = node.position.start.offset;
    const to = node.position.end.offset;
    if (from === undefined || to === undefined) continue;
    // A nested fence starts after its quote or list marker. Drop that prefix too.
    prose(from - node.position.start.column + 1);
    parts.push({ kind: "code", text: node.value });
    start = to;
  }
  prose(block.text.length);
  return parts;
}

export function buildReplyPage(blocks: readonly ReplyPageBlock[]) {
  const parts = blocks.flatMap(splitCode);
  const first = parts[0];
  if (!first) throw new ORPCError("BAD_REQUEST");
  const lead = first.kind === "text" ? first.text.trim().split(/\r?\n/, 1)[0]! : "";
  const heading = lead.replace(/^#{1,6}\s+/, "").replace(/^\*\*(.+)\*\*$/, "$1");
  const chart = blocks.find((block) => block.kind === "chart");
  const plotTitle = typeof chart?.spec.title === "string" ? chart.spec.title : chart?.name;
  const label = normalizePageTitle(heading || plotTitle || "") || "Reply";
  const title = label.slice(0, textBoundary(label, PAGE_TITLE_MAX_LENGTH)).trim();
  const content: string[] = [];
  for (const block of parts) {
    if (block.kind === "code") {
      content.push(`<pre style={{overflowX:"auto"}}><code>{${literal(block.text)}}</code></pre>`);
      continue;
    }
    if (block.kind === "chart") {
      const payload = JSON.stringify({ spec: block.spec, data: block.data });
      const caption = typeof block.spec.title === "string" ? block.spec.title : block.name;
      // Older importers understand Section and older viewers still render its heading.
      content.push(
        `<Section heading={${literal(caption)}} plot={JSON.parse(${literal(payload)})} />`,
      );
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
  input: {
    botId?: string;
    groupId?: string;
    memberGrant?: string;
    messageId: string;
    includeCharts: boolean;
    clientNonce: string;
  },
) {
  const target = await resolveChatAction(prisma, actor, input);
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
    // The same confirmed operation may be delivered twice after a lost response.
    // Scope its ID to this reader and reply, and repeat the access checks above on every retry.
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          actor.spaceId,
          actor.userId,
          target.threadId,
          input.messageId,
          input.clientNonce,
        ]),
      )
      .digest("hex");
    const page = {
      id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      // A member's private copy must not be attached to another owner's bot.
      botId: target.kind === "bot" && !target.memberGrant ? target.botId : null,
      groupId: target.kind === "group" ? target.groupId : null,
      title: version.title,
      visibility: "private",
    };
    const inserted = await tx.page.createMany({ data: [page], skipDuplicates: true });
    if (inserted.count) {
      await tx.pageVersion.create({ data: { pageId: id, version: 1, ...version } });
    } else {
      // Never reopen a changed or published page as a new private snapshot.
      const sameCopy = await tx.page.findFirst({
        where: {
          ...page,
          currentVersion: 1,
          shareRevision: 0,
          versions: { some: { version: 1, source: version.source } },
        },
        select: { id: true },
      });
      if (!sameCopy) throw new ORPCError("CONFLICT");
    }
    return { id };
  });
}
