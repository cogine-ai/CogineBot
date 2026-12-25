import type { MemoryDocument } from "@rakazo/contracts";

/** The portable Markdown format used by the memory API and both clients. */
export function formatMemoryMarkdown(
  documents: readonly Pick<MemoryDocument, "path" | "content">[],
) {
  return documents.map((doc) => `# ${doc.path}\n\n${doc.content}`).join("\n\n");
}
