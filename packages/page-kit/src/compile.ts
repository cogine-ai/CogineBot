import { transform } from "sucrase";
import { parse } from "sucrase/dist/parser/index.js";
import { TokenType } from "sucrase/dist/parser/tokenizer/types.js";
import { identifierName } from "./component-scope.js";

/** Page JSX to a CommonJS body. The save check compiles once and keeps the viewer code. */
export function compilePageSource(
  source: string,
  { tokens } = parse(source, true, false, false),
): string {
  const jsx = tokens.some((token) => token.type === TokenType.jsxTagStart);
  let reactFactory: string | undefined;
  if (jsx) {
    const names = new Set<string>();
    for (const token of tokens) {
      if (token.type === TokenType.name || token.type === TokenType.jsxName)
        names.add(identifierName(source.slice(token.start, token.end)));
    }
    reactFactory = "__pageKitReact";
    for (let suffix = 1; names.has(reactFactory); suffix++)
      reactFactory = `__pageKitReact${suffix}`;
  }
  const { code } = transform(source, {
    transforms: ["jsx", "imports"],
    jsxRuntime: "classic",
    ...(reactFactory && {
      jsxPragma: `${reactFactory}.createElement`,
      jsxFragmentPragma: `${reactFactory}.Fragment`,
    }),
    production: true,
    filePath: "page.jsx",
  });
  // Capture the viewer's React outside the author's lexical scope. Explicit React reads
  // and imports keep their original meaning; only the compiler's factory uses this alias.
  return reactFactory ? `((${reactFactory})=>{${code}\n})(React);` : code;
}

const SOURCES_PRAGMA = /^\uFEFF?\s*\/\*(?!\*)[ \t]*page-sources[ \t]*\r?\n([\s\S]*?)\*\//;

export function hasPageSourceDeclaration(source: string): boolean {
  return SOURCES_PRAGMA.test(source);
}

function sourceDeclaration(source: string) {
  const match = SOURCES_PRAGMA.exec(source);
  if (!match) return undefined;
  const json = match[1]!;
  let declared: unknown;
  try {
    declared = JSON.parse(json);
  } catch {
    throw new Error("The page-sources comment at the top of the page is not valid JSON.");
  }
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) {
    throw new Error(
      "The page-sources comment at the top of the page must contain a JSON object keyed by source id.",
    );
  }
  return { json, end: match[0].length, records: declared as Record<string, unknown> };
}

/** Replace only declared snapshots. The caller supplies one stable time for approval and replay. */
export function refreshPageSources(
  source: string,
  data: Record<string, unknown>,
  asOf: string,
): string {
  const declaration = sourceDeclaration(source);
  if (!declaration)
    throw new Error("The page needs a page-sources declaration before it can be refreshed.");
  const { records, json, end } = declaration;
  for (const [id, snapshot] of Object.entries(data)) {
    if (!Object.hasOwn(records, id))
      throw new Error("Use only source ids declared in this page's page-sources comment.");
    const record = records[id];
    const metadata =
      record && typeof record === "object" && !Array.isArray(record)
        ? ({ ...record } as Record<string, unknown>)
        : {};
    // useSource prefers the legacy value field over snapshot.
    delete metadata.value;
    records[id] = { ...metadata, snapshot, asOf };
  }
  // Keep data inside its comment even when a string contains a closing delimiter.
  const encoded = JSON.stringify(records).replaceAll("*/", "*\\/");
  const start = end - 2 - json.length;
  return (
    source.slice(0, start + json.length - json.trimStart().length) +
    encoded +
    source.slice(start + json.trimEnd().length)
  );
}

export function declaredSources(source: string): string {
  const declaration = sourceDeclaration(source);
  if (!declaration) return "";
  const { json } = declaration;
  // Parse the embedded JSON as data so "__proto__" stays an own key, not a prototype setter.
  return `globalThis.__rakazoPageSources=globalThis.JSON.parse(${JSON.stringify(json.trim())});`;
}

/**
 * The page as the viewer runs it, compiled here so the viewer ships without the compiler. Its
 * sources are declared on the first line, so error line numbers still match the source, and a
 * page that cannot compile becomes code that throws, which the viewer shows as the page's error.
 */
export function pageViewerCode(source: string, compiled?: string): string {
  try {
    return `"use strict";${declaredSources(source)}${compiled ?? compilePageSource(source)}`;
  } catch (error) {
    return `throw new Error(${JSON.stringify(error instanceof Error ? error.message : String(error))});`;
  }
}
