import { shareDocument } from "./document-export";

export function exportMemoryMarkdown(
  name: "memory.md" | "space-memory.md",
  markdown: string,
  isCurrent: () => boolean,
) {
  return shareDocument(name, markdown, "text/markdown", isCurrent);
}
