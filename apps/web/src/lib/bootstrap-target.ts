export function initialBootstrapTarget(pathname: string, desktop: boolean) {
  const appRoute = pathname === "/app" || pathname.startsWith("/app/");
  if (!appRoute && !(desktop && pathname === "/")) return null;
  if (!appRoute) return { botId: undefined };
  const segments = pathname.split("/");
  if (segments[2] === "g") {
    const groupId = decodeSegment(segments[3]);
    return groupId ? { botId: undefined, groupId } : { botId: undefined };
  }
  if (segments[2] === "artifacts" || segments[2] === "board") return { botId: undefined };
  return { botId: decodeSegment(segments[2]) };
}

function decodeSegment(encoded: string | undefined) {
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}
