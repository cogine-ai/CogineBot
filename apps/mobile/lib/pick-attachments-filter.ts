import type { AttachmentMimeType } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";

export type PickedAttachment = {
  id: string;
  name: string;
  mimeType: AttachmentMimeType;
  contentBase64: string;
  size?: number;
  previewUri?: string;
};

export type PickSkip = { name: string; reason: string };
export type PickResult = { attachments: PickedAttachment[]; skipped: PickSkip[] };

let attachmentSequence = 0;

export function filterPickedAttachments(
  candidates: Array<{
    name: string;
    mimeType: string | null;
    size: number;
    contentBase64: string;
    previewUri?: string;
  }>,
): PickResult {
  const attachments: PickedAttachment[] = [];
  const skipped: PickSkip[] = [];
  for (const candidate of candidates) {
    if (candidate.size > ATTACHMENT_MAX_BYTES) {
      skipped.push({ name: candidate.name, reason: "over 10 MiB" });
      continue;
    }
    if (!candidate.mimeType) {
      skipped.push({ name: candidate.name, reason: "unsupported type" });
      continue;
    }
    attachments.push({
      id:
        globalThis.crypto?.randomUUID?.() ??
        `attachment-${Date.now().toString(36)}-${++attachmentSequence}`,
      name: candidate.name,
      mimeType: candidate.mimeType as AttachmentMimeType,
      contentBase64: candidate.contentBase64,
      size: candidate.size,
      previewUri: candidate.previewUri,
    });
  }
  return { attachments, skipped };
}
