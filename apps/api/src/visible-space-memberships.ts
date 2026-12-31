import { IsolationError } from "@rakazo/db";

export function visibleSpaceMemberships<
  T extends {
    spaceId: string;
    organizationId: string;
    member: { role: string };
    space: { isDefault: boolean; createdByUserId: string | null };
  },
>(joined: T[], currentSpaceId: string, userId: string): T[] {
  const currentMembership = joined.find((membership) => membership.spaceId === currentSpaceId);
  if (!currentMembership) throw new IsolationError();
  // Invited guests can switch back home. Other organizations keep their own navigation.
  const home = joined.find(({ space }) => space.isDefault && space.createdByUserId === userId);
  const includeGuests =
    currentMembership.member.role === "guest" ||
    currentMembership.organizationId === home?.organizationId;
  return joined.filter(
    ({ organizationId, member }) =>
      organizationId === currentMembership.organizationId ||
      (includeGuests && (member.role === "guest" || organizationId === home?.organizationId)),
  );
}
