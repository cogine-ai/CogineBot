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
  if (!/^cloud-t3(?:\s|$)/.test(command)) return;
  if (!mode || !/^[a-zA-Z0-9_-]+$/.test(botId))
    throw new Error("Cloud T3 is disabled for this computer.");
  const match =
    /^cloud-t3 (list|show|start|send) ([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99})(?: (.+))?$/.exec(command);
  if (!match || /[\0\r\n]/.test(command) || command.length > 16384)
    throw new Error("Invalid cloud T3 command.");
  const [, op, repo, args] = match;
  const argv = ["/usr/local/bin/rakazo-t3", botId, op!, repo!];
  if (op === "list" && !args) return argv;
  if (op === "show" && args && /^mcp:[a-zA-Z0-9-]+$/.test(args)) return [...argv, args];
  if (mode === "full-access" && args) {
    const input =
      op === "start"
        ? /^([\w][\w.-]*) ([\w][\w./:-]*) (.+)$/.exec(args)
        : op === "send"
          ? /^(mcp:[a-zA-Z0-9-]+) (.+)$/.exec(args)
          : null;
    if (input) return [...argv, ...input.slice(1)];
  }
  throw new Error("Invalid or unauthorized cloud T3 operation.");
}
