import { ORPCError } from "@orpc/server";
import { expireComputerControl } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  ChatRevisionConflict,
  cancelSpaceInvitations,
  createSpaceInvitation,
  InvitationLimitError,
  IsolationError,
  runAsSystem,
  SpaceLimitError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RouterDeps } from "./shared.js";

export async function membershipAction<T>(
  context: { actor: Actor; sessionId?: string | null },
  fn: (actor: Actor) => Promise<T>,
) {
  if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
  try {
    return await fn(context.actor);
  } catch (error) {
    if (error instanceof ChatRevisionConflict)
      throw new ORPCError("CONFLICT", { message: error.message });
    if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
    if (error instanceof InvitationLimitError) throw new ORPCError("TOO_MANY_REQUESTS");
    if (error instanceof SpaceLimitError)
      throw new ORPCError("BAD_REQUEST", { message: error.message });
    throw error;
  }
}

// Start revocation after commit. The expiry reconciler also sees these leases after a restart.
export async function revokeDepartedControl(deps: RouterDeps, spaceId: string, userId: string) {
  await runAsSystem("release the departing member's expired screen leases", async () => {
    const computers = await deps.prisma.computer.findMany({
      where: {
        spaceId,
        userId,
        controlHolder: "none",
        controlBotId: null,
        controlLeaseId: { not: null },
        controlLeaseExpiresAt: null,
      },
      select: { id: true, controlLeaseId: true },
    });
    await Promise.all(
      computers.map(
        ({ id, controlLeaseId }) =>
          controlLeaseId && expireComputerControl(deps, id, controlLeaseId),
      ),
    );
  }).catch((error) => getLogger().error("departed member screen release", error));
}

// The membership transaction is final even if the optional billing provider is offline.
export async function syncSpaceSeats(deps: RouterDeps, spaceId: string) {
  const { billing } = deps;
  if (!billing) return;
  await runAsSystem("synchronize organization seats after a Space guest changes", async () => {
    const space = await deps.prisma.space.findUnique({
      where: { id: spaceId },
      select: { organizationId: true },
    });
    if (space) await billing.syncSeats(space.organizationId);
  }).catch((error) => getLogger().error("space membership seat sync failed", error));
}

export async function sendSpaceInvitation(
  deps: RouterDeps,
  actor: Actor,
  input: { spaceId: string; email?: string },
) {
  const viewer = { ...actor, spaceId: input.spaceId };
  if (input.email && !deps.email) throw new ORPCError("BAD_REQUEST");
  const { token } = await createSpaceInvitation(deps.prisma, viewer);
  const link = new URL(`/#/join/${token}`, deps.env.webOrigin).href;
  if (input.email && deps.email) {
    try {
      await deps.email.send({
        to: input.email,
        subject: "Invitation to join a Space",
        text:
          "Sign in to review and accept this single-use invitation. Anyone with this link can join. It expires in seven days.\n\n" +
          link,
      });
    } catch {
      await cancelSpaceInvitations(deps.prisma, viewer, token);
      throw new ORPCError("BAD_GATEWAY");
    }
    return { link: null };
  }
  return { link };
}
