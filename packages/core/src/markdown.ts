import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import type { Data, Processor } from "unified";
import { unified } from "unified";
import { CJK_LINK_PUNCTUATION } from "./search.js";

type Extension = NonNullable<Data["micromarkExtensions"]>[number];
type Rule = Exclude<NonNullable<Extension["text"]>[string], unknown[] | undefined>;

// Treat punctuation as whitespace only while GFM scans a bare URL. Splitting
// the resulting link node later would lose any Markdown swallowed by the URL.
function boundAutolink(rule: Rule): Rule {
  if (rule.name !== "protocolAutolink" && rule.name !== "wwwAutolink") return rule;

  const tokenize: Rule["tokenize"] = function (effects, ok, nok) {
    let original: number | null = null;
    let done = false;
    type State = typeof ok;
    type Attempt = typeof effects.attempt;

    // Micromark expects the original code when *any* parser returns control,
    // including GFM's nested domain, path and trailing punctuation checks.
    function resume(state: State, final = false): State {
      return () => {
        done = final;
        return state(original);
      };
    }
    function wrap(run: Attempt): Attempt {
      return (part, success, failure) => {
        if (!("tokenize" in part) || typeof part.tokenize !== "function")
          return run(part, success, failure);
        const start = part.tokenize;
        const tokenize: Rule["tokenize"] = function (_inner, accept, reject) {
          return start.call(this, scoped, resume(accept), resume(reject));
        };
        return run({ ...part, tokenize }, success, failure);
      };
    }

    const scoped = { ...effects, attempt: wrap(effects.attempt), check: wrap(effects.check) };
    let state = rule.tokenize.call(this, scoped, resume(ok, true), resume(nok, true));
    const next: State = (code) => {
      original = code;
      const boundary =
        code !== null && code > 127 && CJK_LINK_PUNCTUATION.includes(String.fromCharCode(code));
      const step = state(boundary ? 32 : code);
      if (done || !step) return step;
      state = step;
      return next;
    };
    return next;
  };
  return { ...rule, tokenize };
}

export function remarkCjkLinks(this: Processor) {
  for (const extension of this.data().micromarkExtensions ?? []) {
    const rules = extension.text;
    if (!rules) continue;
    for (const char of "HhWw") {
      const code = char.charCodeAt(0);
      const entry = rules[code];
      if (entry)
        rules[code] = Array.isArray(entry) ? entry.map(boundAutolink) : boundAutolink(entry);
    }
  }
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkLinks);

export function parseMarkdown(markdown: string) {
  return parser.parse(markdown);
}
