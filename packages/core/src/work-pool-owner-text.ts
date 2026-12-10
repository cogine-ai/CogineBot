import { parseMarkdown } from "./markdown.js";
import { plainTextFromMarkdown } from "./markdown-plain.js";

export type WorkPoolReferenceKey = {
  repository: string;
  type: "issue" | "pull";
  number: number;
};

export type WorkPoolReference = WorkPoolReferenceKey & { title: string };

export function githubWorkReference(value: string): WorkPoolReferenceKey | undefined {
  const url = URL.parse(value);
  if (url?.origin !== "https://github.com" || url.username || url.password) return;
  const target = /^\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*)(?:\/|$)/i.exec(url.pathname);
  if (!target) return;
  const number = Number(target[3]);
  if (number > 2147483647) return;
  return {
    repository: target[1]!.toLowerCase(),
    type: target[2]!.toLowerCase() === "pull" ? "pull" : "issue",
    number,
  };
}

export function workPoolReferenceId(reference: WorkPoolReferenceKey): string {
  return `${reference.repository}:${reference.type}:${reference.number}`;
}

function referenceLabel(reference: WorkPoolReference) {
  const title = plainTextFromMarkdown(reference.title)
    .replace(/https?:\/\/\S+|(?:\bPR\s+)?#\d+\b/gi, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return title ? `${reference.type === "pull" ? "PR " : ""}#${reference.number} ${title}` : "";
}

export function workPoolOwnerTitle(reference: WorkPoolReference | undefined): string | undefined {
  return reference && (referenceLabel(reference) || undefined);
}

const shorthand =
  /(?<![\w/])(?:(?<repo>[\w.-]+\/[\w.-]+)\s*)?(?:(?<type>pull request|PR|issue)\s*)?#(?<number>[1-9]\d*)\b/gi;
const escapeLabel = (label: string) => label.replace(/[\\[\]*_`~<>]/g, "\\$&");

/** Resolve only trusted references. Unknown links keep their destination in details. */
export function workPoolOwnerText(
  input: string,
  references: readonly WorkPoolReference[],
  repository: string | undefined,
  plain = false,
): { text: string; links: string[] } {
  const byKey = new Map(references.map((reference) => [workPoolReferenceId(reference), reference]));
  const links = new Set<string>();
  const edits: Array<{ from: number; to: number; replacement: string }> = [];
  function shortReferences(text: string): string {
    let end = 0;
    let output = "";
    for (const match of text.matchAll(shorthand)) {
      if (match.index < end) continue;
      const { repo, type, number } = match.groups!;
      const targetRepo = repo?.toLowerCase() ?? repository;
      const target = {
        repository: targetRepo ?? "",
        type: type && !/^issue$/i.test(type) ? ("pull" as const) : ("issue" as const),
        number: Number(number),
      };
      const named = byKey.get(workPoolReferenceId(target));
      const label = named && referenceLabel(named);
      output += text.slice(end, match.index) + (label ? (plain ? label : escapeLabel(label)) : "");
      end = match.index + match[0].length;
      if (label) {
        const title = label.slice(label.indexOf(" ", label.indexOf("#")) + 1);
        const existing = text.slice(end).match(/^\s*/)?.[0] ?? "";
        if (text.slice(end + existing.length).startsWith(title))
          end += existing.length + title.length;
      }
    }
    return output + text.slice(end);
  }
  type Node = ReturnType<typeof parseMarkdown>["children"][number];
  function visit(node: Node | (Node & { children: Node[] })) {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined) return;
    if (node.type === "link") {
      const target = githubWorkReference(node.url);
      if (!target) return;
      const href = new URL(node.url).href;
      const named = byKey.get(workPoolReferenceId(target));
      const label = named && referenceLabel(named);
      if (plain || !label) links.add(href);
      edits.push({
        from,
        to,
        replacement: label ? (plain ? label : `[${escapeLabel(label)}](<${href}>)`) : "",
      });
      return;
    }
    if (node.type === "text" || node.type === "inlineCode") {
      const before = input.slice(from, to);
      const replacement = shortReferences(before);
      if (replacement !== before) edits.push({ from, to, replacement });
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child as Node);
  }
  for (const node of parseMarkdown(input).children) visit(node);
  let text = "";
  let end = 0;
  for (const edit of edits) {
    text += input.slice(end, edit.from) + edit.replacement;
    end = edit.to;
  }
  text = (text + input.slice(end)).trim();
  return { text: plain ? plainTextFromMarkdown(text).trim() : text, links: [...links] };
}

export function workPoolDetailsLinks(urls: Iterable<string>): string {
  const links = [...new Set(urls)].flatMap((value) => {
    const url = URL.parse(value);
    if (url?.origin !== "https://github.com" || url.username || url.password) return [];
    return [`[Work item details](<${url.href}>)`];
  });
  return links.join("\n");
}
