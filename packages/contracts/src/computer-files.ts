export const MAX_COMPUTER_TEXT_FILE_BYTES = 2 * 1024 * 1024;

/** Image formats supported by the computer workspace viewers. */
export function computerImageMimeType(path: string) {
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  switch (extension) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    default:
      return undefined;
  }
}
