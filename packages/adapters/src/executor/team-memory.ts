import { escapePromptData, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readTeamContext } from "@rakazo/db";
import { truncateUtf8 } from "../utf8.js";

export function renderTeamNotes(
  notes: Awaited<ReturnType<typeof readTeamContext>>,
  secrets: string[],
) {
  return (["bot", "space"] as const)
    .flatMap((scope) => {
      const note = notes[scope];
      if (!note?.content) return [];
      return [
        `<${scope}_memory revision="${note.revision}">\n${escapePromptData(truncateUtf8(redactSecrets(note.content, secrets), 16384))}\n</${scope}_memory>`,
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
