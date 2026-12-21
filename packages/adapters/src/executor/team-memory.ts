import { escapePromptData, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readTeamContext } from "@rakazo/db";
import { byteLength, truncateUtf8 } from "../utf8.js";

function fitNote(note: string) {
  const content = escapePromptData(note);
  const limit = 16384;
  if (byteLength(content) <= limit) return content;
  const gap = "\n[… omitted …]\n";
  // Every & in the escaped content starts an entity. Drop partial entities at either cut.
  const start = truncateUtf8(content, limit / 2).replace(/&[a-z]*$/, "");
  const end = truncateUtf8(content, limit - byteLength(start + gap), "end");
  const beforeEnd = content.length - end.length - 1;
  const splitEntity = content.lastIndexOf("&", beforeEnd) > content.lastIndexOf(";", beforeEnd);
  return start + gap + (splitEntity ? end.slice(end.indexOf(";") + 1) : end);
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
        `<${scope}_memory revision="${note.revision}">\n${fitNote(redactSecrets(note.content, secrets))}\n</${scope}_memory>`,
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
