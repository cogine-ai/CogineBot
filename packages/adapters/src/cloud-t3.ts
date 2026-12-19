export function cloudT3Mode(
  setting: string | undefined,
  computer: {
    selected: boolean;
    kind: string;
    mode: string;
    owner: boolean;
    direct: boolean;
    held: boolean;
  },
) {
  if (
    !computer.selected ||
    computer.kind !== "docker" ||
    computer.mode !== "dedicated" ||
    !computer.owner ||
    !computer.direct ||
    computer.held
  )
    return;
  if (setting === "inspect" || setting === "full-access") return setting;
}

export function cloudT3Command(
  command: string,
  botId: string,
  mode: ReturnType<typeof cloudT3Mode>,
) {
  if (!/^cloud-t3(?:\s|$)/.test(command)) {
    if (mode && /(?:&&|[;|\n])\s*cloud-t3(?:\s|$)/.test(command))
      throw new Error(
        "Retry cloud-t3 as a standalone shell call at the project root, without prefixes or quotes around IDs. It is a built-in, not a PATH executable.",
      );
    return;
  }
  if (!mode || !/^[a-zA-Z0-9_-]+$/.test(botId))
    throw new Error("Cloud T3 is disabled for this computer.");
  const match = /^cloud-t3 prepare ([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99})$/.exec(command);
  if (!match)
    throw new Error(
      "Use native T3 MCP tools for projects and threads. Shell only supports cloud-t3 prepare REPO.",
    );
  return ["/usr/local/bin/rakazo-t3", botId, "prepare", match[1]!];
}
