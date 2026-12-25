import { createHash } from "node:crypto";
import type { BotWorkbench, LiveSnapshot } from "@rakazo/contracts";
import { BOT_COLORS, isBotAvatarValue } from "@rakazo/contracts";
import { isToolActivityBlock, resolveGazeAvatar } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import { readWorkbench } from "../router/workbench.js";

export type Broadcast = {
  spaceId: string;
  userId: string;
  botIds: string[];
  spaceName: string;
};

// Broadcast ordinary prose only. Withhold the entire field, including surrounding
// context and continuation lines, rather than trying to edit a credential in place.
const sensitive = [
  /password|passwd|passphrase|credential|private.?key|secret|api[ _-]?key|token|bearer|cookie|authorization|session.?id|access.?key|密码|验证码|口令|密钥|私钥|助记词|令牌|凭据|身份证|银行卡|授权码|邀请码|账号|账户|access[ _-]?code|otp\b|ssh-|pwd\b|pin\s*[:=]|database_url/i,
  /@|:\/\/|www\.|localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\w-]+\.)+(?:com|org|net|io|dev|ai|cn|bot|internal|local)\b/i,
  /(?:^|[\s"'(：:])(?:[a-z]:[\\/]|~?\/[\w.~-]+\/)|\/(?:Users|home|tmp|root|var|etc|private|opt|mnt|app|workspace)\/|\\\\|---+BEGIN|~~~|\x60{3}/im,
  /\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]+|[\w+/=-]{24,}|(?:\d[\s()-]*){7,}/i,
];

export function safeText(value: string): string {
  if (!value || value.length > 4000) return "…";
  const text = value.replace(/(?!\n|\t)[\p{Cc}\p{Cf}]/gu, "").trim();
  const normalized = text.normalize("NFKC");
  if (sensitive[0]!.test(normalized.replace(/\s/g, ""))) return "…";
  return sensitive.some((pattern) => pattern.test(normalized)) ? "…" : text;
}

export function plainText(blocks: unknown, botReply = false): string | null {
  if (!Array.isArray(blocks)) return null;
  const lines: string[] = [];
  for (const block of blocks) {
    // A final answer can share a message with a tool trace. Only allow
    // text following the last activity. Unknown companions veto the row.
    if (botReply && block && isToolActivityBlock(block)) {
      lines.length = 0;
      continue;
    }
    if (
      block?.kind !== "text" ||
      typeof block.text !== "string" ||
      !Object.keys(block).every((k) => k === "kind" || k === "text")
    )
      return null;
    lines.push(block.text);
  }
  return lines.length ? safeText(lines.join("\n")) : null;
}

const key = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const ref = (value?: string) => (value ? key(value) : undefined);

export function publicFloor(raw: BotWorkbench, allowed: Set<string>): BotWorkbench {
  const bots = raw.bots.filter((b) => allowed.has(b.id));
  const ids = new Set(bots.map((b) => b.id));
  const items = raw.items.filter((i) => ids.has(i.botId));
  const exchanges = raw.exchanges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return {
    dayStart: raw.dayStart,
    timezone: raw.timezone,
    bots: bots.map((b) => ({
      id: key(b.id),
      name: safeText(b.name),
      color:
        isBotAvatarValue(b.color) && b.color.startsWith("#")
          ? b.color.includes("::")
            ? b.color
            : `${b.color}::shape_${resolveGazeAvatar(b.id).shapeIndex}`
          : BOT_COLORS[0],
    })),
    items: items.map((i) => ({
      id: key(i.id),
      botId: key(i.botId),
      title: safeText(i.title),
      status: i.status,
      notes: "",
    })),
    questions: [],
    exchanges: exchanges.map((e) => ({
      id: key(e.id),
      from: key(e.from),
      to: key(e.to),
      kind: e.kind,
      at: e.at,
      itemId: ref(e.itemId),
      sourceItemId: ref(e.sourceItemId),
      requestId: ref(e.requestId),
      waiting: e.waiting,
      initiator: e.initiator,
      text: safeText(e.text),
    })),
  };
}

export async function readLive(prisma: PrismaClient, config: Broadcast): Promise<LiveSnapshot> {
  const { spaceId, userId, spaceName, botIds } = config;
  if (!spaceId || !userId || !spaceName || !botIds.length || botIds.length > 10)
    throw new Error("Invalid broadcast");
  const scope = { spaceId, userId };
  return runAsTenant(scope, async () => {
    const authorized = () =>
      prisma.spaceMember.findFirst({
        where: { ...scope, role: "owner", space: { name: spaceName, deletionClaimId: null } },
        select: { id: true },
      });
    if (!(await authorized())) throw new Error("Broadcast closed");
    const threads = await prisma.thread.findMany({
      where: {
        ...scope,
        groupId: null,
        externalConversationId: null,
        botId: { in: botIds },
        bot: { ...scope, archivedAt: null },
      },
      select: { id: true, botId: true },
    });
    const allowed = new Set(threads.flatMap((t) => (t.botId ? [t.botId] : [])));
    const raw = await readWorkbench(prisma, scope, "Asia/Shanghai");
    const floor = publicFloor(raw, allowed);
    const visible = new Set(floor.bots.map((b) => b.id));
    const messages = await Promise.all(
      threads.map(async (thread) => {
        const botId = thread.botId;
        if (!botId || !visible.has(key(botId))) return [];
        const rows = await prisma.message.findMany({
          where: {
            threadId: thread.id,
            thread: { ...scope, botId, groupId: null, externalConversationId: null },
            OR: [
              { role: "user", authorUserId: userId, botId: null, runId: null },
              { role: "bot", botId, authorUserId: null },
            ],
          },
          select: { id: true, role: true, blocks: true, createdAt: true },
          orderBy: { seq: "desc" },
          take: 50,
        });
        return rows.reverse().flatMap((row) => {
          const text = plainText(row.blocks, row.role === "bot");
          return text
            ? [
                {
                  id: key(row.id),
                  botId: key(botId),
                  owner: row.role === "user",
                  at: row.createdAt.toISOString(),
                  text,
                },
              ]
            : [];
        });
      }),
    );
    const running = await prisma.run.findMany({
      where: {
        ...scope,
        botId: { in: [...allowed] },
        threadId: { in: threads.map((t) => t.id) },
        status: { in: ["queued", "running"] },
      },
      select: { botId: true },
      distinct: ["botId"],
    });
    if (!(await authorized())) throw new Error("Broadcast closed");
    return {
      floor,
      messages: messages.flat(),
      active: running.flatMap((r) => (r.botId ? [key(r.botId)] : [])),
      waiting: raw.questions
        .filter((q) => allowed.has(q.botId))
        .map((q) => ({ botId: key(q.botId), itemId: ref(q.itemId ?? undefined) })),
    };
  });
}
