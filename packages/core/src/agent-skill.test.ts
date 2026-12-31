import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  buildSkillMd,
  expandSkillReferencesInPrompt,
  extractForcedSkillName,
  extractRoutineSkillMentions,
  findSkillByName,
  formatSkillsCatalogInstruction,
  hasRoutineSkillReference,
  mergeBuiltinSkills,
  normalizeSkillFilePath,
  parseSkillMd,
  readSkillMarkdownReferences,
  rewriteRoutineSkillMentions,
  skillCatalogLine,
} from "./agent-skill.js";

function standardFrontmatter(content: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content);
  if (!match) throw new Error("Expected frontmatter fences");
  return parseYaml(`${match[1]}\n`) as Record<string, unknown>;
}

function readSkill(content: string) {
  const parsed = parseSkillMd(content);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

// Compare both readers with the original values, including after two subsequent saves.
function checkSaves(frontmatter: Record<string, unknown>, description = "Preserve saved values") {
  const name = "Fidelity recipe";
  const body = "# Body\n";
  const expected = { name, description, ...frontmatter };
  let content = buildSkillMd({ name, description, body, frontmatter });
  for (let save = 1; save <= 3; save++) {
    expect(content).not.toMatch(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Checks forbidden YAML output codepoints deliberately.
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ud800-\udfff\ufffe\uffff]/u,
    );
    expect(standardFrontmatter(content), `YAML save ${save}`).toEqual(expected);
    const parsed = readSkill(content);
    expect(parsed, `SKILL.md save ${save}`).toEqual({
      name,
      description,
      body,
      frontmatter: expected,
    });
    if (save < 3) content = buildSkillMd(parsed);
  }
}

describe("built-in skill merging", () => {
  it("uses the same normalized names for catalog precedence and prompt expansion", () => {
    const builtin = {
      name: "Interrogate",
      description: "Builtin review",
      content: "Builtin instructions",
      source: "builtin" as const,
      readOnly: true,
    };
    const saved = {
      ...builtin,
      name: " Interrogate ",
      content: "Saved instructions",
      source: "user" as const,
      readOnly: false,
    };
    const skills = mergeBuiltinSkills<typeof builtin | typeof saved>([builtin], [saved]);
    expect(skills).toEqual([saved]);
    expect(findSkillByName(skills, " INTERROGATE ")).toBe(saved);
    for (const prompt of ["/Interrogate\nreview this", "Use @Interrogate to review this"]) {
      const expanded = expandSkillReferencesInPrompt(prompt, skills);
      expect(expanded).toContain("Saved instructions");
      expect(expanded).not.toContain("Builtin instructions");
      expect(expanded).not.toContain("@Interrogate");
    }
    expect(mergeBuiltinSkills([builtin], [])).toEqual([builtin]);
    const other = { ...builtin, name: "Agenda" };
    expect(mergeBuiltinSkills<typeof builtin | typeof saved>([builtin, other], [saved])).toEqual([
      other,
      saved,
    ]);
    expect(findSkillByName([{ name: " " }], " ")).toBeUndefined();
  });
});

const SAMPLE = `---
name: Daily standup
description: Prepare a concise standup update from recent work. Use when the user asks for standup notes or a status summary.
compatibility: optional-extra
allowed-tools: [shell, read_file]
long-desc: >-
  Folded description that spans
  multiple lines with strip chomping.
literal: |+
  Keep trailing newlines

  And blank lines.
---

# Daily standup

1. Scan recent commits and open tasks.
2. Summarize wins, plans, and blockers.
`;

describe("parseSkillMd", () => {
  it("preserves a hand-written recipe across field order, line endings and a save", () => {
    const fields = [
      "name: 2026",
      "description: 'Editor''s notes: draft'",
      "allowed-tools: [read,edit]",
      "options:\n  Mode: Fast\n  mode: false\n  retry_count: -2",
    ];
    const body = "  Keep **indentation**.\n\n---\n\nNext step.\n";
    for (const newline of ["\n", "\r\n"]) {
      for (const order of [fields, [...fields].reverse()]) {
        const header = order.join("\n");
        const input = `\uFEFF---\n# Notes\n${header}\n---\n\n${body}`.replaceAll("\n", newline);
        const parsed = readSkill(input);
        expect(parsed.frontmatter).toStrictEqual(parseYaml(header));
        expect(parsed.name).toBe("2026");
        expect(parsed.body).toBe(body.replaceAll("\n", newline));
        const saved = buildSkillMd(parsed);
        const expected = { ...parsed.frontmatter, name: parsed.name };
        expect(standardFrontmatter(saved)).toStrictEqual(expected);
        expect(readSkill(saved)).toStrictEqual({ ...parsed, frontmatter: expected });
      }
    }
  });

  it("accepts a closing fence at end of file with no body or trailing newline", () => {
    expect(readSkill("---\nname: Brief\ndescription: Summarize the day\n---")).toMatchObject({
      name: "Brief",
      description: "Summarize the day",
      body: "",
    });
  });

  it.each(["|", "|-", "|+", ">", ">-", ">+"])(
    "uses standard empty block chomping for %s before another field or the closing fence",
    (indicator) => {
      // The same empty block appears before a key and just before the fence.
      for (const count of [0, 1, 2, 3]) {
        const block = indicator + "\n  ".repeat(count);
        const content = `---\nname: Empty\ndescription: Blank\na: ${block}\nz: ${block}\n---\nbody`;
        const value = indicator.endsWith("+") ? "\n".repeat(count) : "";
        expect(standardFrontmatter(content)).toMatchObject({ a: value, z: value });
        expect(parseSkillMd(content)).toMatchObject({ frontmatter: { a: value, z: value } });
      }
    },
  );

  it("parses name, description, body, and extra frontmatter keys", () => {
    const parsed = readSkill(SAMPLE);
    expect(parsed.name).toBe("Daily standup");
    expect(parsed.description).toContain("standup");
    expect(parsed.body).toContain("# Daily standup");
    expect(parsed.frontmatter.compatibility).toBe("optional-extra");
    expect(parsed.frontmatter["allowed-tools"]).toEqual(["shell", "read_file"]);
    expect(String(parsed.frontmatter["long-desc"])).toBe(
      "Folded description that spans multiple lines with strip chomping.",
    );
    expect(String(parsed.frontmatter.literal)).toContain("Keep trailing newlines");
    expect(String(parsed.frontmatter.literal).endsWith("\n")).toBe(true);
  });

  it("parses block scalar indicators with chomping and indent hints", () => {
    const doc = `---
name: Folded
description: >-
  Multi-line description
  that folds.
notes: |+
  Keep trailing newlines.


indent: |2
  Indented block
chomp-indent: |-2
  Chomp then indent
---

# Body
`;
    const parsed = readSkill(doc);
    expect(parsed.description).toBe("Multi-line description that folds.");
    expect(parsed.frontmatter.notes).toBe("Keep trailing newlines.\n\n\n");
    expect(parsed.frontmatter.indent).toBe("Indented block\n");
    expect(parsed.frontmatter["chomp-indent"]).toBe("Chomp then indent");
  });

  it("preserves more-indented lines inside folded scalars", () => {
    const content = `---
name: Fold indent
description: Folded with indented fragment
adjacent: >
  Intro line
  continues here
    more indented
    also indented
  outro line
list: >
  paragraph one
  still one

    - list item
    - two

  paragraph two
code: >
  before
    code block
    line two
  after
---
`;
    expect(parseSkillMd(content)).toMatchObject({
      frontmatter: {
        adjacent: "Intro line continues here\n  more indented\n  also indented\noutro line\n",
        list: "paragraph one still one\n\n  - list item\n  - two\n\nparagraph two\n",
        code: "before\n  code block\n  line two\nafter\n",
      },
    });
  });

  it("keeps typed list items in order across comments and a save", () => {
    const imported = readSkill(`---
# Imported from the editor
name: Checklist
description: Confirm the next steps
steps:
  - 2
  - -1.5
  - true
  - "true"
  - 2
  - false
# End of the list
owner-id: "007"
options: [auto, 0, false]
---
Run
`);
    const expected = {
      name: "Checklist",
      description: "Confirm the next steps",
      steps: [2, -1.5, true, "true", 2, false],
      "owner-id": "007",
      options: ["auto", 0, false],
    };
    expect(imported.frontmatter).toEqual(expected);
    const saved = buildSkillMd(imported);
    expect(standardFrontmatter(saved)).toEqual(expected);
    expect(readSkill(saved)).toEqual(imported);
  });

  it.each([" invalid: value", "missing colon", "bad key: value"])(
    "rejects a malformed frontmatter line %j",
    (line) => {
      expect(parseSkillMd(`---\nname: Test\ndescription: Valid\n${line}\n---\n`)).toHaveProperty(
        "error",
      );
    },
  );

  it("requires name and description", () => {
    expect(parseSkillMd("---\nname: x\n---\nbody")).toEqual({
      error: "SKILL.md frontmatter requires description.",
    });
    expect(parseSkillMd("---\ndescription: x\n---\nbody")).toEqual({
      error: "SKILL.md frontmatter requires name.",
    });
    expect(parseSkillMd("no frontmatter")).toMatchObject({ error: expect.any(String) });
  });

  it("rejects overlong names", () => {
    const name = "N".repeat(81);
    expect(parseSkillMd(`---\nname: ${name}\ndescription: ok\n---\nbody`)).toEqual({
      error: "Skill name must be at most 80 characters.",
    });
  });
});

const fields = { name: "Agenda", description: "Plan a meeting", body: "First draft" };

describe("buildSkillMd", () => {
  it.each([0, 1, 2, 3])(
    "exports standards-compatible block values with %i trailing newlines across repeated builds",
    (trailingNewlines) => {
      const suffix = "\n".repeat(trailingNewlines);
      const blocks = {
        blank: suffix,
        detail: `First: preserve this\n\n  indented step\nLast line${suffix}`,
        indented: `  first\n\n    second${suffix}`,
        leading: `\n\n  first\n    second${suffix}`,
      };
      // Exercise adjacent keys and each last-key shape without a separate matrix of singletons.
      checkSaves({ ...blocks, z: blocks.blank });
      checkSaves({ detail: blocks.detail });
      checkSaves({ indented: blocks.indented });
      checkSaves({ leading: blocks.leading });
    },
  );

  it("preserves asymmetric padding, apostrophes and repeated steps for both YAML readers", () => {
    const frontmatter = {
      prefix: "  Notes",
      suffix: "Notes ",
      separator: "\tNotes",
      owner: { team: "O'Connell", tags: ["one", "one", false] },
      steps: ["read", "revise", "read", 1, 1, true],
    };
    checkSaves(frontmatter);
  });

  it("trims fields before applying inclusive limits on export and import", () => {
    const name = "n".repeat(80);
    const description = "d".repeat(2000);
    const text = buildSkillMd({ name: ` ${name} `, description: ` ${description} `, body: "" });
    expect(parseSkillMd(text)).toMatchObject({
      name,
      description,
      frontmatter: { name, description },
    });
    expect(() => buildSkillMd({ ...fields, description: `${description}!` })).toThrow(/2000/);
    expect(parseSkillMd(text.replace(description, `${description}!`))).toHaveProperty("error");
    for (const blank of [{ name: " " }, { description: "\t" }]) {
      expect(() => buildSkillMd({ ...fields, ...blank })).toThrow();
    }
  });

  it("round-trips and preserves extra keys", () => {
    const parsed = readSkill(SAMPLE);
    const rebuilt = buildSkillMd(parsed);
    const again = readSkill(rebuilt);
    expect(again).toEqual(parsed);
  });

  it("round-trips keep-chomp and strip-chomp block scalars", () => {
    const doc = `---
name: Chomp
description: Round-trip chomp
notes: |+
  Keep trailing newlines.


strip: |-
  No trailing newline
clip: |
  One trailing newline
---

# Body
`;
    const parsed = readSkill(doc);
    expect(parsed.frontmatter.notes).toBe("Keep trailing newlines.\n\n\n");
    expect(parsed.frontmatter.strip).toBe("No trailing newline");
    expect(parsed.frontmatter.clip).toBe("One trailing newline\n");
    const rebuilt = buildSkillMd(parsed);
    const again = readSkill(rebuilt);
    expect(again).toEqual(parsed);
  });

  it("keeps an indented first line and thematic breaks in the Markdown body", () => {
    const body = "    sample code\n\n---\n\nNotes\n";
    expect(readSkill(buildSkillMd({ ...fields, body })).body).toBe(body);
  });

  it("orders extra keys consistently and gives edited fields precedence", () => {
    const frontmatter = { version: 3, description: "Old", author: "Jo", name: "Old" };
    const content = buildSkillMd({ ...fields, frontmatter });
    expect(content).toBe(
      "---\nname: Agenda\ndescription: Plan a meeting\nauthor: Jo\nversion: 3\n---\n\nFirst draft",
    );
    expect(frontmatter).toEqual({ version: 3, description: "Old", author: "Jo", name: "Old" });
  });

  it("rejects overlong structured names", () => {
    expect(() => buildSkillMd({ name: "N".repeat(81), description: "ok", body: "body" })).toThrow(
      /at most 80 characters/,
    );
  });
});

describe("skill file references", () => {
  it("separates local document targets from link labels, prose and code", () => {
    const body = [
      "Read [`label`](./manual.md) and `notes.md`.",
      "![icon](media/icon.svg) [`label` and **`spec.md`**][spec] [local](file:notes.md)",
      "![cover][pic] [site](https://example.org/) [here](#top) [cdn](//cdn.example.org)",
      "",
      "[spec]: docs/spec.md",
      "[pic]: media/cover.png",
      "[pic]: ignored.png",
      "[unused]: dead.png",
      "",
      "~~~",
      "cat notes.md",
      "~~~",
    ].join("\n");
    const refs = readSkillMarkdownReferences(body);
    expect(refs.links).toEqual([
      "./manual.md",
      "media/icon.svg",
      "file:notes.md",
      "docs/spec.md",
      "media/cover.png",
    ]);
    expect(refs.inlineCode).toEqual(["notes.md"]);
    expect(refs.code).toEqual(["cat notes.md"]);
    expect(refs.prose.join("")).toContain("Read ");
    expect(refs.prose.join("")).not.toContain("site");
  });

  it("normalizes one relative prefix and bounds the stored path", () => {
    const path = `docs/${"a".repeat(2043)}`;
    expect(normalizeSkillFilePath(`./${path}`)).toBe(path);
    expect(normalizeSkillFilePath("Q/Plan.md")).toBe("Q/Plan.md");
    expect(normalizeSkillFilePath("notes/.archive/Q1 plan.md")).toBe("notes/.archive/Q1 plan.md");
    const paths = [
      "a/../b",
      "a/./b",
      "a/",
      `${path}x`,
      "",
      "/a",
      "././a",
      "../a",
      "a//b",
      "a\\b",
      "file:a",
      "a%20b",
      "a#b",
      "a?b",
      "a\tb",
      "a\x7f",
    ];
    for (const invalid of paths) {
      expect(normalizeSkillFilePath(invalid), invalid).toBeUndefined();
    }
  });
});

const skill = { ...fields, source: "user" as const, readOnly: false, content: "Prepare" };

describe("skill prompt helpers", () => {
  it("resolves the same skill across catalog order, rename and repeated expansion", () => {
    const name = "Équipe Sync";
    const target = { ...skill, name, content: "  Review.\n  Keep notes.  " };
    const other = { ...skill, name: `${name} Archive` };
    const request = "Send the minutes.\n\n  Keep the appendix.";
    const mention = `@${name} ${request}`;
    const expected = `Use skill: ${name}\n\n${target.content.trim()}\n\n${request}`;
    expect(hasRoutineSkillReference(mention)).toBe(true);
    for (const catalog of [
      [other, target],
      [target, other],
    ]) {
      expect(findSkillByName(catalog, name.toLowerCase())).toBe(target);
      const names = catalog.map((entry) => entry.name);
      expect(extractRoutineSkillMentions(mention, names)).toEqual([name]);
      for (const input of [
        mention,
        `/${name}\n${request}`,
        `Use skill: /${name}\n${request}`,
        expected,
      ]) {
        expect(expandSkillReferencesInPrompt(input, catalog)).toBe(expected);
      }
    }
    const renamed = rewriteRoutineSkillMentions(mention, new Map([[name, "Sync"]]));
    expect(renamed).toEqual({ names: [name], prompt: `@Sync ${request}` });
    expect(expandSkillReferencesInPrompt(renamed.prompt, [{ ...target, name: "Sync" }])).toBe(
      expected.replace(name, "Sync"),
    );
  });

  it("distinguishes embedded text, settings and complete forced instructions", () => {
    expect(hasRoutineSkillReference("mail@Agenda")).toBe(false);
    expect(hasRoutineSkillReference("「@Agenda」")).toBe(true);
    expect(extractForcedSkillName("Open notes/Agenda")).toBeNull();
    expect(extractForcedSkillName("/Chat Settings")).toBeNull();
    expect(extractForcedSkillName(`/${"a".repeat(81)}`)).toBeNull();
    const limit = "a".repeat(80);
    expect(extractForcedSkillName(`/${limit}`)).toEqual({ name: limit, rest: "" });
    for (const newline of ["\n", "\r\n"]) {
      const repeat = `Use skill: Agenda${newline}${newline}Prepare\r\nContinue`;
      expect(expandSkillReferencesInPrompt(repeat, [skill])).toBe(repeat);
    }
    expect(expandSkillReferencesInPrompt("/agenda\nPrepared notes\nSend by noon", [skill])).toBe(
      "Use skill: Agenda\n\nPrepare\n\nPrepared notes\nSend by noon",
    );
  });

  it("keeps unknown requests intact and skips repeated fallback names", () => {
    const unknown = "  /Missing\nAsk a@Agenda, @AgendaPro or @Agenda-draft to help.";
    expect(expandSkillReferencesInPrompt(unknown, [skill])).toBe(unknown);
    const prompt = "@Team Sync and then, @team sync, @Budget.";
    for (const catalog of [undefined, []]) {
      expect(extractRoutineSkillMentions(prompt, catalog)).toEqual(["Team Sync", "Budget"]);
    }
    expect(extractRoutineSkillMentions("@Team Sync and then, @Other", ["Team Sync and"])).toEqual([
      "Team Sync and",
    ]);
  });

  it("keeps an unknown slash command and expands valid mentions in the remaining text", () => {
    const expanded = expandSkillReferencesInPrompt("/Missing\nRun @Agenda today", [skill]);
    expect(expanded).toContain("Prepare");
    expect(expanded).toContain("/Missing\nRun today");
    expect(expanded).not.toContain("@Agenda");
  });

  it("keeps catalog priority for equally long names in the expanded prompt", () => {
    const skills = [
      { ...skill, name: "Draft", content: "Write the report." },
      { ...skill, name: "Audit", content: "Check the figures." },
    ];
    const prompt = expandSkillReferencesInPrompt("Run @Audit and @Draft", skills);
    expect(prompt).toContain("Write the report.");
    expect(prompt).toContain("Check the figures.");
    expect(prompt.indexOf("Write the report.")).toBeLessThan(prompt.indexOf("Check the figures."));
  });

  it("extracts forced /Name and Use skill: Name", () => {
    expect(extractForcedSkillName("/Daily standup\nplease")).toEqual({
      name: "Daily standup",
      rest: "please",
    });
    expect(extractForcedSkillName("Use skill: Weekly review")).toEqual({
      name: "Weekly review",
      rest: "",
    });
    expect(extractForcedSkillName("/Settings: General")).toBeNull();
  });

  it("extracts @skill mentions from routine prompts", () => {
    expect(extractRoutineSkillMentions("Run @Daily standup, then post to Slack")).toEqual([
      "Daily standup",
    ]);
    expect(extractRoutineSkillMentions("ping @everyone then @Weekly review")).toEqual([
      "Weekly review",
    ]);
  });

  it.each([":", ";", "!", "?"])("expands a routine skill before %s", (mark) => {
    const skill = {
      name: "Briefing",
      description: "Summary",
      source: "user" as const,
      readOnly: false,
      content: "Summarize this week.",
    };
    const prompt = `@Briefing${mark} keep mailbox@Briefing and @BriefingExtra`;
    expect(extractRoutineSkillMentions(`@Briefing${mark} write`)).toEqual(["Briefing"]);
    expect(expandSkillReferencesInPrompt(prompt, [skill])).toBe(
      `Use skill: Briefing\n\nSummarize this week.\n\n${prompt.slice(9)}`,
    );
  });

  it("selects only the longest catalog name within Chinese punctuation", () => {
    const skills = ["日报", "日报 模板", "Review (v2)"].map((name) => ({
      name,
      description: name,
      source: "user" as const,
      readOnly: false,
      content: `Instructions for ${name}.`,
    }));
    const prompt = "执行“@日报 模板”，然后运行《@review (V2)》。保留 mailbox@日报。";
    expect(
      extractRoutineSkillMentions(
        prompt,
        skills.map((skill) => skill.name),
      ),
    ).toEqual(["Review (v2)", "日报 模板"]);
    const expanded = expandSkillReferencesInPrompt(prompt, skills);
    expect(expanded).toBe(
      "Use skill: Review (v2)\n\nInstructions for Review (v2).\n\n" +
        "Use skill: 日报 模板\n\nInstructions for 日报 模板.\n\n" +
        "执行“”，然后运行《》。保留 mailbox@日报。",
    );
    expect(expandSkillReferencesInPrompt(expanded, skills)).toBe(expanded);
  });

  it("rewrites a batch once and protects unchanged longer references", () => {
    const renames = new Map([
      ["日报", "周报"],
      ["周报", "月报"],
      ["日报 模板", "日报 模板"],
      ["Review", "Check"],
      ["Review notes", "Review notes"],
    ]);
    const prompt =
      "先（@日报 模板），运行「@日报」和 @周报；再执行 @日报。保留 @REVIEW NOTES 及 @REVIEW。email@日报";
    expect(rewriteRoutineSkillMentions(prompt, renames).prompt).toBe(
      "先（@日报 模板），运行「@周报」和 @月报；再执行 @周报。保留 @REVIEW NOTES 及 @Check。email@日报",
    );
  });

  it("preserves established Unicode case matching for catalog names", () => {
    expect(
      extractRoutineSkillMentions("@ς tools @µ @ſtatus", ["Σ", "Σ tools", "μ", "Status"]),
    ).toEqual(["Σ tools", "μ"]);
    expect(
      rewriteRoutineSkillMentions(
        "@ς tools, @Σ.",
        new Map([
          ["Σ", "Daily"],
          ["Σ tools", "Σ tools"],
        ]),
      ).prompt,
    ).toBe("@ς tools, @Daily.");
  });

  it("uses the literal spelling before a shared legacy case equivalent", () => {
    const prompt = "Use @σ and @ς.";
    const renames = new Map([
      ["σ", "First"],
      ["ς", "Second"],
    ]);
    expect(extractRoutineSkillMentions(prompt, [...renames.keys()])).toEqual(["σ", "ς"]);
    expect(rewriteRoutineSkillMentions(prompt, renames).prompt).toBe("Use @First and @Second.");
    expect(
      expandSkillReferencesInPrompt(
        prompt,
        [...renames.entries()].map(([name, content]) => ({
          name,
          content,
          description: name,
          source: "user",
          readOnly: false,
        })),
      ),
    ).toContain("Use skill: ς\n\nSecond");
  });

  it("keeps the exact skill when a stored expansion is processed again", () => {
    const skills = ["İ", "i\u0307"].map((name, index) => ({
      name,
      description: name,
      content: `Instruction ${index}.`,
      source: "user" as const,
      readOnly: false,
    }));
    const prepared = expandSkillReferencesInPrompt("@i\u0307", skills);
    expect(prepared).toBe("Use skill: i\u0307\n\nInstruction 1.");
    expect(expandSkillReferencesInPrompt(prepared, skills)).toBe(prepared);
  });

  it("removes adjacent repeats without changing unrelated formatting", () => {
    const prompt =
      "\t@日报 @日报  Keep  this indent\r\n\r\n    code   sample\r\nRun @日报 and @日报 模板.";
    const result = rewriteRoutineSkillMentions(
      prompt,
      new Map([
        ["日报", null],
        ["日报 模板", null],
      ]),
    );
    expect(result.names).toEqual(["日报 模板", "日报"]);
    expect(result.prompt).toBe("\tKeep  this indent\r\n\r\n    code   sample\r\nRun and .");
  });

  it("preserves paragraph breaks between removed mentions", () => {
    const input = "Start @Agenda\n\n@Agenda  Finish";
    expect(rewriteRoutineSkillMentions(input, new Map([["Agenda", null]])).prompt).toBe(
      "Start\n\nFinish",
    );
  });

  it.each(["\u2028", "\u2029"])("keeps indentation after Unicode line breaks", (lineBreak) => {
    expect(
      rewriteRoutineSkillMentions(`Header${lineBreak}\t@日报  Read`, new Map([["日报", null]]))
        .prompt,
    ).toBe(`Header${lineBreak}\tRead`);
  });

  it("expands forced and mentioned skills into the prompt", () => {
    const skills = [
      {
        name: "Daily standup",
        description: "standup",
        source: "user" as const,
        readOnly: false,
        content: SAMPLE,
      },
    ];
    const forced = expandSkillReferencesInPrompt("/Daily standup\nfocus on blockers", skills);
    expect(forced).toContain("Use skill: Daily standup");
    expect(forced).toContain(SAMPLE.trim());
    expect(forced).toContain("focus on blockers");

    const mentioned = expandSkillReferencesInPrompt("Run @Daily standup then email me", skills);
    expect(mentioned).toContain("Use skill: Daily standup");
    expect(mentioned).toContain("then email me");
    expect(mentioned).not.toMatch(/@Daily standup/i);

    // Fire-time expand then run-time expand must not duplicate the body.
    const again = expandSkillReferencesInPrompt(mentioned, skills);
    expect(again).toBe(mentioned);
    expect(again.split(SAMPLE.trim()).length - 1).toBe(1);

    const twice = expandSkillReferencesInPrompt(
      "Run @Daily standup then repeat @Daily standup",
      skills,
    );
    expect(twice).not.toMatch(/@Daily standup/i);
    expect(twice.split(SAMPLE.trim()).length - 1).toBe(1);
    expect(expandSkillReferencesInPrompt(twice, skills)).toBe(twice);
  });
});

describe("skill catalog", () => {
  it("limits both name and description by code point", () => {
    const name = "Team  ".padEnd(79, "a");
    const description = "😀".repeat(119);
    const full = { ...skill, name: `${name}b`, description: `${description}b` };
    const expected = `- ${full.name}: ${full.description}`;
    expect(skillCatalogLine(full)).toBe(expected);
    expect(formatSkillsCatalogInstruction([full])?.split("\n")).toContain(expected);
    expect(skillCatalogLine({ name: `${name}ab`, description: `${description}ab` })).toBe(
      `- ${name}…: ${description}…`,
    );
    expect(skillCatalogLine({ name: "😀".repeat(81), description: "Review" })).toBe(
      `- ${"😀".repeat(79)}…: Review`,
    );
  });

  it("counts separators and ellipses without splitting UTF-8 characters", () => {
    const item = { ...skill, name: "A\nB", description: "  😀\t  next " };
    const line = "- A B: 😀 next";
    expect(skillCatalogLine(item)).toBe(line);
    const preview = (maxBytes: number) =>
      formatSkillsCatalogInstruction([item, item], { maxBytes })!
        .split("\n")
        .filter((s) => s.startsWith("- "));
    expect(preview(0)).toEqual([]);
    expect(preview(Buffer.byteLength("- A B: 😀…") - 1)).toEqual(["- A B: …"]);
    expect(preview(Buffer.byteLength("- A B: 😀…"))).toEqual(["- A B: 😀…"]);
    expect(preview(2 * Buffer.byteLength(line))).toEqual([line]);
    expect(preview(2 * Buffer.byteLength(line) + 1)).toEqual([line, line]);
  });

  it("enforces the byte budget on verbose skill catalogs and guides discovery via find_tool", () => {
    const verboseSkills = Array.from({ length: 40 }, (_, index) => ({
      id: `skill-${index + 1}`,
      name: `Plugin Skill ${String(index + 1).padStart(2, "0")}`,
      description: `Detailed operational playbook number ${index + 1} `.repeat(20),
      source: "plugin" as const,
      readOnly: true,
    }));
    const instruction = formatSkillsCatalogInstruction(verboseSkills)!;
    const bulletBlock = instruction
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .join("\n");
    expect(Buffer.byteLength(bulletBlock, "utf8")).toBeLessThanOrEqual(2_400);
    expect(instruction).toContain('find_tool (with query or group="skills")');
    expect(instruction).toContain("omitted.");
  });

  it("describes how to read available skills", () => {
    const line = formatSkillsCatalogInstruction([
      {
        name: "Daily standup",
        description: "Prepare standup notes",
        source: "user",
        readOnly: false,
      },
    ]);
    expect(line).toContain("- Daily standup: Prepare standup notes");
    expect(line).toContain("skill_read");
    expect(line).not.toContain("Prefer matching skills");
  });

  it.each([1, 49, 50, 51, 200, 201])(
    "reports the complete %s-skill directory while keeping its original 50-entry preview",
    (total) => {
      const entries = Array.from({ length: total }, (_, index) => ({
        name: `Skill ${String(index + 1).padStart(3, "0")}`,
        description: `Description ${index + 1}`,
        source: "user" as const,
        readOnly: false,
        content: `Private recipe body ${index + 1}`,
      }));
      const original = JSON.stringify(entries);
      const shown = Math.min(total, 50);
      const instruction = formatSkillsCatalogInstruction(entries)!;
      expect(instruction).toContain(
        `Skill catalog: ${total} total; ${shown} shown; ${total - shown} omitted.`,
      );
      expect(instruction.match(/^- Skill .*$/gm)).toEqual(
        entries.slice(0, shown).map((entry) => `- ${entry.name}: ${entry.description}`),
      );
      expect(instruction).not.toContain("Private recipe body");
      if (total > 50) {
        expect(instruction).not.toContain("- Skill 051:");
        expect(instruction).toContain("skillsQuery");
        expect(instruction).toContain("skillsOffset");
        expect(instruction).toContain("skillsLimit");
      } else {
        expect(instruction).not.toContain("skillsOffset");
      }
      expect(instruction).toContain("skillId");
      expect(JSON.stringify(entries)).toBe(original);
    },
  );

  it("keeps the empty directory silent and explicit omitted-skill expansion intact", () => {
    expect(formatSkillsCatalogInstruction([])).toBeUndefined();
    const entries = Array.from({ length: 201 }, (_, index) => ({
      name: `Recipe ${index + 1}`,
      description: `Metadata ${index + 1}`,
      source: "user" as const,
      readOnly: false,
      content: `Exact body ${index + 1}\n\nKeep spacing.\n`,
    }));
    formatSkillsCatalogInstruction(entries);
    for (const number of [51, 200, 201]) {
      const forced = expandSkillReferencesInPrompt(`/Recipe ${number}\nContinue`, entries);
      expect(forced).toContain(`Exact body ${number}\n\nKeep spacing.`);
      expect(forced).toContain("Continue");
      expect(expandSkillReferencesInPrompt(forced, entries)).toBe(forced);
    }
  });

  it("does not direct a run to a disabled catalog tool", () => {
    const entries = Array.from({ length: 201 }, (_, index) => ({
      name: `Recipe ${index + 1}`,
      description: "Discoverable recipe",
      source: "user" as const,
      readOnly: false,
    }));
    const instruction = formatSkillsCatalogInstruction(entries, { catalogAvailable: false })!;
    expect(instruction).toContain("201 total; 50 shown; 151 omitted");
    expect(instruction).not.toContain("task_catalog");
    expect(instruction).not.toContain("skillsOffset");
    expect(instruction).toContain("exact skillId");
    expect(instruction.match(/^- Recipe /gm)).toHaveLength(50);
  });

  it("includes complete selectable IDs in the preview when catalog discovery is disabled", () => {
    const entries = [
      {
        id: 'first:"quoted"]\\line\n😀',
        name: "Shared",
        description: "First recipe",
        source: "user" as const,
        readOnly: false,
      },
      {
        id: "second-id",
        name: " Shared ",
        description: "Second recipe",
        source: "plugin" as const,
        readOnly: true,
      },
    ];
    const original = JSON.stringify(entries);
    const enabled = formatSkillsCatalogInstruction(entries)!;
    const disabled = formatSkillsCatalogInstruction(entries, { catalogAvailable: false })!;
    for (const entry of entries) {
      expect(disabled).toContain(
        `- ${entry.name} [skillId: ${JSON.stringify(entry.id)}]: ${entry.description}`,
      );
      expect(enabled).toContain(`- ${entry.name}: ${entry.description}`);
      expect(enabled).not.toContain(entry.id);
    }
    const printed = [...disabled.matchAll(/\[skillId: ("(?:\\.|[^"\\])*")\]/g)].map((match) =>
      JSON.parse(match[1]!),
    );
    expect(printed).toEqual(entries.map((entry) => entry.id));
    expect(disabled).not.toContain("task_catalog");
    expect(JSON.stringify(entries)).toBe(original);
  });
});

describe("saved skill scalar and array fidelity", () => {
  it.each([
    { raw: String.raw`"Say \"go\""`, expected: 'Say "go"' },
    { raw: String.raw`"C:\\fixtures\\one"`, expected: "C:\\fixtures\\one" },
    { raw: String.raw`"tab\tvalue"`, expected: "tab\tvalue" },
    { raw: String.raw`"\u96ea"`, expected: "雪" },
    { raw: "'it''s here'", expected: "it's here" },
  ])("decodes imported quoted metadata $raw", ({ raw, expected }) => {
    const content = `---\nname: Fidelity recipe\ndescription: Preserve saved values\ndetail: ${raw}\n---\n# Body\n`;
    expect(standardFrontmatter(content).detail).toBe(expected);
    const parsed = readSkill(content);
    expect(parsed.frontmatter.detail).toBe(expected);
  });

  it.each([
    { raw: String.raw`"C:\path"`, expected: String.raw`C:\path` },
    { raw: "'", expected: "'" },
    { raw: '"', expected: '"' },
  ])("retains legacy nonstandard quoted metadata $raw", ({ raw, expected }) => {
    const parsed = readSkill(
      `---\nname: Fidelity recipe\ndescription: Preserve saved values\ndetail: ${raw}\n---\nbody`,
    );
    expect(parsed.frontmatter.detail).toBe(expected);
  });

  const values = [
    "[agenda]",
    "1.10",
    "010",
    "-2.5",
    "true",
    "false",
    '"quoted start',
    "'quoted start",
    '"',
    "'",
    "",
    " leading",
    "trailing ",
    "  padded  ",
    String.raw`C:\fixture, "quoted"`,
    "tab\tvalue, comma",
    "first\nsecond",
    "First: retain this",
    "\n\n",
    "first\n  \nsecond",
    "first\n\t\nsecond",
    "first\n \t ",
    " \nfirst",
    0,
    -2.5,
    true,
    false,
    [],
    ["a,b", "", String.raw`C:\fixture`, 'say "go"', "line\nbreak"],
    [0, -2.5, 1e21, 1e-7],
    [true, false],
    ["1.10", "true", "", 2, true, false],
  ];
  it.each(values.map((value) => ({ value })))(
    "preserves top-level and one-level metadata $value through three saves",
    ({ value }) => {
      checkSaves({ detail: value, metadata: { detail: value, enabled: true } });
    },
  );

  it.each([
    'Use when the user says "ship it", then deploy.',
    String.raw`Paths like C:\fixtures, #fixture`,
    "Tabs\tand, commas",
    '"quoted" start',
  ])("keeps the description %j across repeated saves", (description) => {
    checkSaves({}, description);
  });

  const jsonControls = [
    { label: "CR", char: "\r" },
    { label: "CRLF", char: "\r\n" },
    { label: "LF", char: "\n" },
    { label: "tab", char: "\t" },
    { label: "backspace", char: "\b" },
    { label: "form feed", char: "\f" },
    { label: "NUL", char: "\0" },
    { label: "vertical tab", char: "\v" },
    { label: "unit separator", char: "\x1f" },
    { label: "next line", char: "\u0085" },
    { label: "line separator", char: "\u2028" },
    { label: "paragraph separator", char: "\u2029" },
    { label: "DEL", char: "\u007f" },
    { label: "C1 start", char: "\u0080" },
    { label: "C1 end", char: "\u009f" },
    { label: "noncharacter FFFE", char: "\ufffe" },
    { label: "noncharacter FFFF", char: "\uffff" },
    { label: "lone high surrogate", char: "\ud800" },
    { label: "lone low surrogate", char: "\udc00" },
    { label: "astral Unicode", char: "😀" },
  ];
  it.each(jsonControls)(
    "keeps decoded JSON controls: $label in scalar, map and array values",
    ({ char }) => {
      const detail = `first${char}second`;
      const multiline = `${detail}\nthird`;
      checkSaves({
        detail,
        multiline,
        metadata: { detail, multiline },
        values: [detail, multiline],
      });
    },
  );

  const whitespaceBlockCases = [
    "|2-",
    "|2",
    "|2+",
    ">2-",
    ">2",
    ">2+",
    "|-",
    "|",
    "|+",
    ">-",
    ">",
    ">+",
  ].flatMap((header) =>
    [
      ["  first", "    ", "  second"],
      ["  first", "  \t", "  second"],
      [header.includes("2") ? "    " : "  ", "  first", "    "],
      ["  \t", "  first", "  \t"],
      ["  first", "  \tcode", "  second"],
      ["  \t"],
      ["", "  \t", ""],
      ["  \t", "  \t"],
      ["  \u00a0"],
      ["  \u2003"],
      ["  \ufeff"],
      ["  \u3000"],
    ].map((lines, variant) => ({ header, lines, variant })),
  );
  it.each(whitespaceBlockCases)(
    "retains block content whitespace for $header variant $variant",
    ({ header, lines }) => {
      let content = [
        "---",
        "name: Whitespace recipe",
        "description: Preserve content whitespace",
        `detail: ${header}`,
        ...lines,
        "---",
        "body",
      ].join("\n");
      const expected = standardFrontmatter(content);
      for (let edit = 0; edit < 3; edit += 1) {
        const parsed = readSkill(content);
        expect(parsed.frontmatter).toEqual(expected);
        content = buildSkillMd(parsed);
        expect(standardFrontmatter(content)).toEqual(expected);
      }
    },
  );

  const arrayWhitespaceCases = [" ", "\t", " \t "].flatMap((padding) =>
    [[], [1, true], ["a,b", "", false, 2]].map((values) => ({ padding, values })),
  );
  it.each(arrayWhitespaceCases)(
    "preserves JSON arrays with whitespace $padding around $values",
    ({ padding, values }) => {
      const raw = `${padding}${JSON.stringify(values)}${padding}`;
      const content = `---
name: Array recipe
description: Preserve typed arrays
values: ${raw}
metadata:
  values: ${raw}
---
body`;
      const expected = {
        name: "Array recipe",
        description: "Preserve typed arrays",
        values,
        metadata: { values },
      };
      expect(standardFrontmatter(content)).toEqual(expected);
      let saved = content;
      for (let edit = 0; edit < 3; edit += 1) {
        const parsed = readSkill(saved);
        expect(parsed.frontmatter).toEqual(expected);
        saved = buildSkillMd(parsed);
      }
    },
  );

  it.each(["[shell, read_file]", "[null]", "[1e400]", '[{"value":1}]'])(
    "retains scoped legacy whitespace handling for unsupported array %s",
    (raw) => {
      let content = `---\nname: Legacy recipe\ndescription: Preserve legacy values\nvalues: ${raw} \t\nmetadata:\n  values: ${raw} \t\n---\nbody`;
      for (let edit = 0; edit < 3; edit += 1) {
        const parsed = readSkill(content);
        expect(parsed.frontmatter.values).toBe(raw);
        expect(parsed.frontmatter.metadata).toEqual({ values: raw });
        content = buildSkillMd(parsed);
      }
    },
  );

  it.each(["Deploy the app", "don't panic"])(
    "keeps plain description %j unquoted",
    (description) => {
      expect(buildSkillMd({ name: "Fidelity recipe", description, body: "body" })).toContain(
        `description: ${description}\n`,
      );
    },
  );

  it.each([
    { raw: "[shell, read_file]", expected: ["shell", "read_file"] },
    { raw: "[1e400]", expected: ["1e400"] },
    { raw: "[null]", expected: ["null"] },
    { raw: '[{"value":1}]', expected: ['{"value":1}'] },
    { raw: "[[1]]", expected: ["[1]"] },
  ])("retains the scoped legacy array fallback for $raw", ({ raw, expected }) => {
    const parsed = readSkill(
      `---\nname: Fidelity recipe\ndescription: Preserve saved values\nvalues: ${raw}\nmetadata:\n  values: ${raw}\n---\nbody`,
    );
    expect(parsed.frontmatter.values).toEqual(expected);
    expect(parsed.frontmatter.metadata).toEqual({ values: raw });
  });

  it("retains legacy overflow normalization without introducing null", () => {
    const parsed = readSkill(
      `---\nname: Fidelity recipe\ndescription: Preserve saved values\nvalues: [${"9".repeat(400)}]\n---\nbody`,
    );
    expect(parsed.frontmatter.values).toEqual([Number.POSITIVE_INFINITY]);
    const again = readSkill(buildSkillMd(parsed));
    expect(again.frontmatter.values).toEqual(["Infinity"]);
  });
});
