import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { loadStoredModelSecret } from "../model-selection.js";
import type { StoredModelSecret } from "../pi-oauth.js";
import { parseModelSecret, secretValuesToRedact } from "../pi-oauth.js";
import type { ResolvedImageTarget } from "./routing.js";
import { resolveImageTargetFromSecret } from "./routing.js";

export interface ResolveRunImageTargetInput {
  prisma: Pick<PrismaClient, "spaceMember" | "userModelCredential" | "secret">;
  secretStore: Pick<SecretStore, "load">;
  userId: string;
  spaceId: string;
  activeProvider: string;
  activeModelId: string;
  activeCredentialId: string | null;
  activeStoredSecret?: StoredModelSecret;
  activeApiKey?: string;
  activeBaseUrl?: string;
  activeHeaders?: Record<string, string>;
  activeAuthorize?: () => Promise<void>;
  registerSecrets?: (values: string[]) => void;
}

/**
 * Resolve the image generation target for a run:
 * 1. Explicit Space-level image model choice (`space_members.imageModel*`) if set;
 * 2. Otherwise ("Use current connection"), zero-config reuse of the run's admitted model connection.
 * Never silently hops to an unrelated credential the user did not select.
 */
export async function resolveRunImageTarget(
  input: ResolveRunImageTargetInput,
): Promise<ResolvedImageTarget | null> {
  let member: {
    imageModelProvider: string | null;
    imageModelId: string | null;
    imageModelCredentialId: string | null;
  } | null = null;
  if (typeof input.prisma.spaceMember?.findUnique === "function") {
    try {
      member = await input.prisma.spaceMember.findUnique({
        where: {
          spaceId_userId: {
            spaceId: input.spaceId,
            userId: input.userId,
          },
        },
        select: {
          imageModelProvider: true,
          imageModelId: true,
          imageModelCredentialId: true,
        },
      });
    } catch {
      return null;
    }
  }

  if (member?.imageModelCredentialId && member.imageModelProvider && member.imageModelId) {
    if (member.imageModelCredentialId === input.activeCredentialId && input.activeStoredSecret) {
      return resolveImageTargetFromSecret({
        provider: member.imageModelProvider,
        requestedModelId: member.imageModelId,
        credentialId: input.activeCredentialId,
        secret: input.activeStoredSecret,
        costOwner: "user",
      });
    }

    const credential = await input.prisma.userModelCredential.findFirst({
      where: {
        id: member.imageModelCredentialId,
        userId: input.userId,
      },
      select: {
        id: true,
        provider: true,
        secretId: true,
      },
    });
    if (!credential) return null;
    const loaded = await loadStoredModelSecret(
      input.prisma,
      input.secretStore,
      input.userId,
      credential.secretId,
    ).catch(() => null);
    if (loaded?.status !== "loaded") return null;
    let secret: StoredModelSecret;
    try {
      secret = parseModelSecret(loaded.plaintext);
    } catch {
      return null;
    }
    input.registerSecrets?.(secretValuesToRedact(secret));
    return resolveImageTargetFromSecret({
      provider: credential.provider,
      requestedModelId: member.imageModelId,
      credentialId: credential.id,
      secret,
      costOwner: "user",
    });
  }

  return resolveImageTargetFromSecret({
    provider: input.activeProvider,
    activeChatModelId: input.activeModelId,
    credentialId: input.activeCredentialId,
    secret: input.activeStoredSecret,
    apiKey: input.activeApiKey,
    baseUrl: input.activeBaseUrl,
    headers: input.activeHeaders,
    costOwner: input.activeCredentialId ? "user" : "deployment",
    authorize: input.activeAuthorize,
  });
}
