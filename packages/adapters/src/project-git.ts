import type { AdapterContext, ProjectCommandRequest } from "@rakazo/adapter-kit";
import { connectorAccountRevision } from "./connector-account-binding.js";
import type { NativeOAuthStore } from "./native-connectors/oauth.js";

export type ProjectGitAuth = Pick<NativeOAuthStore, "githubRepositories" | "githubReadToken">;

// Only standalone commands can cross the offline project boundary. Never forward shell text.
export function parseProjectGit(command: string, cwd?: string) {
  const line = command.trim();
  const clone =
    /^git clone https:\/\/github\.com\/([a-zA-Z0-9-]+)\/([a-zA-Z0-9_][a-zA-Z0-9_.-]*?)(?:\.git)?$/.exec(
      line,
    );
  if (clone && (!cwd || cwd === "." || cwd === "/workspace"))
    return {
      operation: "clone" as const,
      fullName: `${clone[1]}/${clone[2]}`,
      directory: clone[2]!,
    };
  const update =
    /^git(?: -C ([a-zA-Z0-9_][a-zA-Z0-9_.-]*))? (fetch(?: origin)?|pull --ff-only)$/.exec(line);
  if (!update) return;
  const directory = update[1] ?? cwd?.replace(/^\/workspace\//, "").replace(/\/+$/, "");
  if (!directory || (update[1] && cwd && cwd !== "." && cwd !== "/workspace")) return;
  return {
    operation: update[2]!.startsWith("fetch") ? ("fetch" as const) : ("pull" as const),
    directory,
  };
}

export async function authorizeProjectGit(
  request: NonNullable<ReturnType<typeof parseProjectGit>>,
  auth: ProjectGitAuth,
  initial: AdapterContext,
  current: AdapterContext,
): Promise<NonNullable<ProjectCommandRequest["git"]>> {
  const accounts = (ctx: AdapterContext) =>
    ctx.connectedConnections?.filter(
      (row) => row.connectorId === "native" && row.externalId === "github",
    ) ?? [];
  const original = accounts(initial);
  const live = accounts(current);
  const account = live[0];
  if (
    original.length !== 1 ||
    live.length !== 1 ||
    !account?.revision ||
    connectorAccountRevision(original[0]!) !== connectorAccountRevision(account)
  )
    throw new Error("Select one connected GitHub App account for this task.");
  const listing = await auth.githubRepositories(account.id, current);
  const repo = listing?.repositories.find((row) => row.id === listing.selectedId);
  if (
    !repo ||
    (request.fullName && repo.fullName.toLowerCase() !== request.fullName.toLowerCase()) ||
    (request.operation !== "clone" && repo.fullName.split("/")[1] !== request.directory)
  )
    throw new Error("Select the matching working repository in GitHub integrations.");
  const token = await auth.githubReadToken(account.id, repo.id, current, account.revision);
  return { operation: request.operation, fullName: repo.fullName, accessToken: token.accessToken };
}
