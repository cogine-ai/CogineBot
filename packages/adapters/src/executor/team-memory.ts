import { escapePromptData, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readTeamContext } from "@rakazo/db";
import { byteLength, truncateUtf8 } from "../utf8.js";

function fitNote(content: string) {
  const limit = 16384;
  if (byteLength(content) <= limit) return content;
  const gap = "\n[… omitted …]\n";
  const start = truncateUtf8(content, limit / 2);
  return start + gap + truncateUtf8(content, limit - byteLength(start + gap), "end");
}

export function renderTeamNotes(
  notes: Awaited<ReturnType<typeof readTeamContext>>,
  secrets: string[],
) {
  return (["bot", "space"] as const)
    .flatMap((scope) => {
      const note = notes[scope];
      if (!note?.content) return [];
      return [
        `<${scope}_memory revision="${note.revision}">\n${escapePromptData(fitNote(redactSecrets(note.content, secrets)))}\n</${scope}_memory>`,
      ];
    })
    .join("\n");
}

export async function ownerTeamNotes(
  prisma: PrismaClient,
  bot: {
    id: string;
    spaceId: string;
    userId: string;
    teamAccessKey?: string | null;
    sharedChat?: boolean;
  },
  secrets: string[],
) {
  if (bot.sharedChat) return "";
  const notes = await readTeamContext(prisma, bot, bot.teamAccessKey ? bot.id : undefined);
  return renderTeamNotes(notes, secrets);
}
