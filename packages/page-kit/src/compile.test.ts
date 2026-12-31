import { afterEach, describe, expect, it } from "vitest";
import { pageViewerCode, refreshPageSources } from "./compile.js";
import { useSource } from "./kit/theme.js";
import { checkPageSource } from "./validate.js";

/** Runs viewer code the way the runtime's factory does, with only `exports` and `require`. */
function run(code: string) {
  const exports: { default?: () => unknown } = {};
  new Function("exports", "require", "React", code)(exports, () => ({}), {
    createElement: (type: unknown, props: unknown) => ({ type, props }),
  });
  return exports;
}

const sources = (globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources;
afterEach(() => {
  (globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources = sources;
});

describe("refreshPageSources", () => {
  const stamp = "2026-01-05T00:00:00.000Z";
  const layout = "\r\nexport default function App() { return 1; }\r\n";
  const header =
    '\uFEFF /* page-sources\r\n{"sales":{"value":1,"widget":"total"},"stock":{"snapshot":[2],"asOf":"old"},"manual":false}\r\n*/';

  it("replaces only requested snapshots, retaining metadata and the exact layout", () => {
    const snapshot = ["*/\nthrow new Error(); /*", "$&", null, { value: 3 }];
    const next = refreshPageSources(header + layout, { sales: snapshot, manual: null }, stamp);
    expect(next.startsWith("\uFEFF /* page-sources\r\n")).toBe(true);
    expect(next.slice(next.indexOf("*/") + 2)).toBe(layout);
    expect(run(pageViewerCode(next)).default!()).toBe(1);
    expect(useSource("sales")).toMatchObject({ value: snapshot, asOf: stamp });
    expect(useSource("manual")).toMatchObject({ value: null, asOf: stamp });
    expect(useSource("stock")).toMatchObject({ value: [2], asOf: "old" });
    expect(next).toContain('"widget":"total"');
  });

  it("rejects missing declarations, invalid JSON and any unknown id before saving", () => {
    expect(() => refreshPageSources(layout, { sales: 2 }, stamp)).toThrow(/page-sources/);
    expect(() => refreshPageSources("/* page-sources\n{bad}\n*/", { sales: 2 }, stamp)).toThrow(
      /JSON/,
    );
    for (const id of ["typo", "__proto__", "constructor"]) {
      expect(() => refreshPageSources(header, { sales: 2, [id]: 1 }, stamp)).toThrow(/declared/);
    }
  });
});

describe("pageViewerCode", () => {
  it("declares the page's sources before it runs, keeping its line numbers and strict mode", () => {
    const code = pageViewerCode(
      '/* page-sources\n{"sales":{"rows":[1,2]}}\n*/\nexport default function App() {\n  undeclared = 1;\n}\n',
    );
    const exports = run(code);
    expect((globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources).toEqual({
      sales: { rows: [1, 2] },
    });
    // Strict like the source's own module code: the stray assignment throws, from line 5.
    expect(() => exports.default!()).toThrow(ReferenceError);
    expect(code.split("\n")[4]).toContain("undeclared = 1");
  });

  it("turns a page it cannot run into code that throws the reason", () => {
    const badSources = pageViewerCode("/* page-sources\n{oops}\n*/\nexport default 1;");
    const nonObjectSources = pageViewerCode("/* page-sources\n[]\n*/\nexport default 1;");
    const badSyntax = pageViewerCode("export default function App( {");
    expect(() => run(badSources)).toThrow(
      "The page-sources comment at the top of the page is not valid JSON.",
    );
    expect(() => run(nonObjectSources)).toThrow(
      "The page-sources comment at the top of the page must contain a JSON object keyed by source id.",
    );
    expect(() => run(badSyntax)).toThrow(/Unexpected token/);
  });

  it("preserves source ids and nested snapshot keys as JSON data in saved viewer code", () => {
    const source =
      '/* page-sources\n{"__proto__":{"snapshot":{"__proto__":{"units":2},"note":"<tag>\\n\\"quoted\\""}}}\n*/\n' +
      'const JSON = "page local";\nexport default function App() { return JSON; }';
    const checked = checkPageSource(source);
    if (!checked.ok) throw new Error(checked.errors.join("\n"));
    expect(run(checked.code).default!()).toBe("page local");

    const snapshot = useSource("__proto__").value as Record<string, unknown>;
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(snapshot, "__proto__")?.value).toEqual({ units: 2 });
    expect(snapshot.note).toBe('<tag>\n"quoted"');
  });
});
