import { describe, expect, it } from "vitest";
import { observationToolResult } from "./computer-tools.js";
import { toolCallBudgetExceededMessage } from "./pi-agent-tools.js";
import type { LoopGuardStreak } from "./tool-loop.js";
import {
  advanceToolCallLoopGuard,
  hasNonEnglishPromptLanguage,
  inferStopMessageLocale,
  isLoopGuardStopText,
  loopGuardStop,
  loopGuardStopText,
  toolCallStreakLength,
  toolResultFingerprint,
} from "./tool-loop.js";

const answer = (text: string) => toolResultFingerprint({ content: [{ type: "text", text }] });
const failure = (text = "missing script") => toolResultFingerprint(undefined, new Error(text));

/** The call that stops one command repeated with `seen(call)` as each call's answer, if any. */
function identicalStopsAt(seen: (call: number) => string | undefined) {
  let streak = { key: undefined as string | undefined, count: 0 };
  let previous: string | undefined;
  for (let call = 1; call <= 60; call += 1) {
    const result = advanceToolCallLoopGuard(streak, "shell", { command: "cat job.log" }, previous);
    streak = result.streak;
    if (result.stuck) return call;
    previous = seen(call);
  }
  return undefined;
}

/** What a tool returned, fingerprinted as the model reads it: its JSON as text. */
const returned = (value: unknown) =>
  toolResultFingerprint({ content: [{ type: "text", text: JSON.stringify(value) }] });

type Call = { name: string; args: unknown; result: string };

/**
 * The response whose call stops `respond(response)`'s calls, read the way the run loop reads
 * them: each call sees the answer of the streak's last call, and a response's calls finish
 * together before the next response.
 */
function stopsAtResponse(respond: (response: number) => Call[], responses = 60) {
  let streak: LoopGuardStreak = { key: undefined, count: 0 };
  const results = new Map<string, string>();
  let previousResponseResults: string[] = [];
  for (let response = 1; response <= responses; response += 1) {
    const calls = respond(response);
    for (const [index, call] of calls.entries()) {
      const previous = streak.executionId ? results.get(streak.executionId) : undefined;
      const guard = advanceToolCallLoopGuard(
        streak,
        call.name,
        call.args,
        previous,
        response,
        index === 0 ? previousResponseResults : undefined,
      );
      if (guard.streak !== streak)
        streak = { ...guard.streak, executionId: `${response}-${index}` };
      if (guard.stuck) return { response, streak };
    }
    for (const [index, call] of calls.entries()) results.set(`${response}-${index}`, call.result);
    previousResponseResults = calls.map((call) => call.result);
  }
  return { response: undefined, streak };
}

const REWORDED = ["Continuing.", "On it.", "Proceeding with both tasks.", "Still working."];
const progress = (response: number) => `${REWORDED[response % REWORDED.length]} (${response})`;
const silent = returned({ stdout: "", stderr: "", code: 0 });
/** A name without digits, so consecutive inputs never differ only by numbers. */
const word = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(1 + Math.floor(n / 26));

describe("advanceToolCallLoopGuard", () => {
  it("allows a parallel Open Connector batch with distinct action inputs", () => {
    let streak = { key: undefined as string | undefined, count: 0 };

    for (let index = 0; index < 20; index += 1) {
      const result = advanceToolCallLoopGuard(streak, "mcp__open-connector__execute_action", {
        actionId: "records.get",
        input: { recordId: index + 1 },
      });
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("stops six consecutive identical calls that return the same tool error", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stuck = false;

    for (let index = 0; index < 6; index += 1) {
      const result = advanceToolCallLoopGuard(streak, "shell", { command: "npm test" }, failure());
      streak = result.streak;
      stuck = result.stuck;
    }

    expect(stuck).toBe(true);
    expect(streak.count).toBe(6);
  });

  it.each([
    [
      { command: "npm test", cwd: "/workspace" },
      { cwd: "/workspace", command: "npm test" },
    ],
    [
      { input: { command: "npm test", cwd: "/workspace" } },
      { input: { cwd: "/workspace", command: "npm test" } },
    ],
    [
      { actions: [{ kind: "click", ref: "target" }] },
      { actions: [{ ref: "target", kind: "click" }] },
    ],
  ])("stops repeated failures despite object field order: %j", (first, second) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 40; call += 1) {
      const result = advanceToolCallLoopGuard(
        streak,
        "fixture_tool",
        call % 2 ? first : second,
        failure(),
      );
      streak = result.streak;
      if (result.stuck) {
        stoppedAt = call;
        break;
      }
    }
    expect(stoppedAt).toBe(6);
    expect(streak.count).toBe(6);
  });

  it("counts similar text arguments despite reordered fields", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 40; call += 1) {
      const command = `echo noop-${call}`;
      const args = call % 2 ? { command, cwd: "/workspace" } : { cwd: "/workspace", command };
      const result = advanceToolCallLoopGuard(streak, "shell", args, failure());
      streak = result.streak;
      if (result.stuck) {
        stoppedAt = call;
        break;
      }
    }
    expect(stoppedAt).toBe(25);
  });

  it("keeps polling new results when argument fields are reordered", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 60; call += 1) {
      const args =
        call % 2
          ? { command: "cat job.log", cwd: "/workspace" }
          : { cwd: "/workspace", command: "cat job.log" };
      const result = advanceToolCallLoopGuard(streak, "shell", args, answer(`Progress ${call}`));
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("counts reordered identical calls only once in a model response", () => {
    const first = advanceToolCallLoopGuard(
      { key: undefined, count: 0 },
      "shell",
      { command: "npm test", cwd: "/workspace" },
      failure(),
      1,
    );
    const repeated = advanceToolCallLoopGuard(
      first.streak,
      "shell",
      { cwd: "/workspace", command: "npm test" },
      failure(),
      1,
    );
    expect(repeated.streak).toBe(first.streak);
    expect(repeated.stuck).toBe(false);
  });

  it.each([
    [
      [{ ref: "alpha" }, { ref: "beta" }],
      [{ ref: "beta" }, { ref: "alpha" }],
    ],
    [{ field1: "value" }, { field2: "value" }],
  ])("keeps array order and object field names significant: %j", (first, second) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 40; call += 1) {
      const result = advanceToolCallLoopGuard(
        streak,
        "fixture_tool",
        { input: call % 2 ? first : second },
        // A new failure each time, so only matching inputs could make these one run.
        failure(`attempt ${call}`),
      );
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("accepts omitted optional arguments represented by undefined", () => {
    const result = advanceToolCallLoopGuard({ key: undefined, count: 0 }, "ask_user", {
      question: "Continue?",
      options: undefined,
    });
    const repeated = advanceToolCallLoopGuard(result.streak, "ask_user", { question: "Continue?" });
    expect(repeated.streak.count).toBe(2);
    expect(repeated.stuck).toBe(false);
  });

  it("stops calls that differ only by a number in a text argument", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    let calls = 0;
    let stuck = false;

    while (!stuck && calls < 50) {
      calls += 1;
      const result = advanceToolCallLoopGuard(streak, "shell", { command: `echo noop-${calls}` });
      streak = result.streak;
      stuck = result.stuck;
    }

    expect(calls).toBe(25);
    expect(toolCallStreakLength(streak)).toBe(25);
  });

  it("reports the run that stopped it, identical or near-identical, in the stop text", () => {
    const stopText = (command: (call: number) => string) => {
      let streak = { key: undefined as string | undefined, count: 0 };
      for (let call = 1; call < 50; call += 1) {
        const result = advanceToolCallLoopGuard(
          streak,
          "shell",
          { command: command(call) },
          failure(),
        );
        streak = result.streak;
        if (result.stuck) return loopGuardStopText("shell", loopGuardStop(streak)!);
      }
      throw new Error("never stopped");
    };

    expect(stopText(() => "npm test")).toContain(" with the same input 6 times in a row");
    expect(stopText((call) => `echo noop-${call}`)).toContain(
      " with nearly the same input 25 times",
    );
    expect(isLoopGuardStopText(stopText(() => "npm test"))).toBe(true);
    expect(isLoopGuardStopText("An ordinary reply")).toBe(false);
    expect(isLoopGuardStopText(stopText((call) => `echo noop-${call}`))).toBe(true);
  });

  it("keeps the identical stop count when a longer similar streak precedes it", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let call = 1; call <= 10; call += 1) {
      streak = advanceToolCallLoopGuard(streak, "shell", { command: `echo noop-${call}` }).streak;
    }
    for (let call = 0; call < 6; call += 1) {
      streak = advanceToolCallLoopGuard(
        streak,
        "shell",
        { command: "echo noop-11" },
        failure(),
      ).streak;
    }
    expect(loopGuardStopText("shell", loopGuardStop(streak)!)).toContain(
      " with the same input 6 times in a row",
    );
  });

  it.each([
    ["shell", (n: number) => ({ command: `sed -n '${n * 100},${n * 100 + 99}p' big.log` })],
    ["browser_act", (n: number) => ({ actions: [{ kind: "click", ref: `e${n + 2}` }] })],
    ["browser_navigate", (n: number) => ({ url: `https://fixture.test/list?page=${n}` })],
  ])("lets a 12-step %s sequence that differs only by numbers finish", (name, input) => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let step = 1; step <= 12; step += 1) {
      const result = advanceToolCallLoopGuard(streak, name, input(step));
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it("lets a similar run broken by another call start over", () => {
    let streak = { key: undefined as string | undefined, count: 0 };
    for (let index = 0; index < 20; index += 1) {
      const command = index % 5 === 4 ? "pwd" : `echo noop-${index}`;
      const result = advanceToolCallLoopGuard(streak, "shell", { command });
      streak = result.streak;
      expect(result.stuck).toBe(false);
    }
  });

  it.each([
    ["the same failure", () => failure(), 6],
    ["the same answer", () => answer("Still loading"), 25],
    ["an unknown answer", () => undefined, 25],
    ["a new answer each time", (call: number) => answer(`Downloaded ${call * 10}%`), undefined],
    // Only the first switch is new; after that both are known.
    ["alternating failures", (call: number) => failure(call % 2 ? "a" : "b"), 7],
    ["alternating answers", (call: number) => answer(call % 2 ? "a" : "b"), 26],
    // The first failure, from call 5, starts the run the sixth failing call stops.
    ["a failure after four answers", (call: number) => (call <= 4 ? answer("ok") : failure()), 10],
    // Call 20's new answer starts the run over from it, so its 25th repeat stops.
    ["an answer that changes at call 20", (call: number) => answer(call < 20 ? "a" : "b"), 44],
    // A wait with transient errors: the first error starts the run over from call 4.
    ["one error in a wait", (call: number) => (call === 4 ? failure() : answer("pending")), 28],
    [
      "an error every third answer in a wait",
      (call: number) => (call % 3 === 1 && call > 1 ? failure() : answer("pending")),
      28,
    ],
    // A failing exit code can be a wait too (`sleep 30; test -f done`).
    [
      "a failing shell exit code",
      () => toolResultFingerprint({ stdout: "", stderr: "1 test failed", code: 1 }),
      25,
    ],
  ])("stops an identical repeat that got %s at the expected call", (_, seen, stopsAt) => {
    expect(identicalStopsAt(seen)).toBe(stopsAt);
  });

  it.each([
    ["identical", () => "npm test", 6],
    ["digits-only", (call: number) => `cat page-${call}.txt`, 25],
  ])("counts %s calls once per model response", (_, command, limit) => {
    const stopsAt = (response: (call: number) => number) => {
      let streak = { key: undefined as string | undefined, count: 0 };
      for (let call = 1; call <= limit; call += 1) {
        const result = advanceToolCallLoopGuard(
          streak,
          "shell",
          { command: command(call) },
          failure(),
          response(call),
        );
        streak = result.streak;
        if (result.stuck) return call;
      }
      return undefined;
    };

    expect(stopsAt(() => 1)).toBeUndefined();
    expect(stopsAt((call) => call)).toBe(limit);
  });

  it.each([
    [
      "an update that was not posted",
      returned({ ok: true, note: "This update was not posted. Keep working." }),
    ],
    ["a plain acknowledgement", returned({ ok: true })],
    ["the same failure", failure("Messaging is unavailable here.")],
  ])("stops a reworded message that keeps getting %s at the 25th response", (_, result) => {
    for (const perResponse of [1, 2]) {
      const { response, streak } = stopsAtResponse((n) =>
        Array.from({ length: perResponse }, (_, index) => ({
          name: "message_user",
          args: { message: `${progress(n)} ${"part ".repeat(index)}` },
          result,
        })),
      );
      expect(response).toBe(25);
      expect(loopGuardStop(streak)).toEqual({ kind: "same_result", count: 25 });
      const text = loopGuardStopText("Message user", loopGuardStop(streak)!);
      expect(text).toContain("Message user with the same result 25 times in a row");
      expect(isLoopGuardStopText(text)).toBe(true);
    }
  });

  it("stops a tool with varied input that keeps getting the same screen", () => {
    const frame = toolResultFingerprint({ details: { frameId: "frame-a" } });
    const { response } = stopsAtResponse((n) => [
      {
        name: "computer_act",
        args: { actions: [{ kind: "key", text: `ctrl+${"lrt"[n % 3]}` }] },
        result: frame,
      },
    ]);
    expect(response).toBe(25);
  });

  it("does not count a response that also called another tool", () => {
    const ack = returned({ ok: true });
    const { response } = stopsAtResponse((n) => [
      ...(n === 1 ? [{ name: "read_file", args: { path: "a" }, result: returned("a") }] : []),
      { name: "message_user", args: { message: progress(n) }, result: ack },
    ]);
    expect(response).toBe(26);
  });

  it("starts the same-result run over when the answer changes", () => {
    const { response } = stopsAtResponse((n) => [
      { name: "message_user", args: { message: progress(n) }, result: returned({ ok: n > 10 }) },
    ]);
    // Response 11 is the first with a new answer, so it starts the run its 25th response stops.
    expect(response).toBe(35);
  });

  it.each([
    // Success names the file, so each answer is new.
    [
      "write_file across many files",
      (n: number) => [
        {
          name: "write_file",
          args: { path: `src/file-${"abcdefgh"[n % 8]}${n}.ts`, content: "x" },
          result: returned({ ok: true, path: `src/file-${"abcdefgh"[n % 8]}${n}.ts` }),
        },
      ],
    ],
    [
      "several write_file calls per response",
      (n: number) =>
        ["a", "b", "c"].map((name) => ({
          name: "write_file",
          args: { path: `${name}/${n}.md`, content: "x" },
          result: returned({ ok: true, path: `${name}/${n}.md` }),
        })),
    ],
    // Silent commands answer the same whatever they ran, but real work mixes in other tools.
    [
      "silent shell commands between file writes",
      (n: number) =>
        n % 3 === 0
          ? [
              {
                name: "write_file",
                args: { path: `out/${n}.txt` },
                result: returned({ ok: true, path: `out/${n}.txt` }),
              },
            ]
          : [
              {
                name: "shell",
                args: { command: n % 2 ? `mkdir -p out/${"xyz"[n % 3]}` : "touch out/.keep" },
                result: silent,
              },
            ],
    ],
    [
      "silent shell commands in a response with another tool",
      (n: number) => [
        { name: "shell", args: { command: `cp ${word(n)} b` }, result: silent },
        { name: "read_file", args: { path: "b" }, result: returned({ content: `line ${n}` }) },
      ],
    ],
    // A form fill changes the page tree each step.
    [
      "browser_act through a form",
      (n: number) => [
        {
          name: "browser_act",
          args: { actions: [{ kind: "fill", ref: `e${n}`, text: REWORDED[n % 4] }] },
          result: returned({ ok: true, completed: 1, tree: `form with ${n} fields filled` }),
        },
      ],
    ],
    // Each action that changes the screen gives a new frame.
    [
      "computer_act changing the screen",
      (n: number) => [
        {
          name: "computer_act",
          args: { actions: [{ kind: "type", text: REWORDED[n % 4] }] },
          result: toolResultFingerprint({ details: { frameId: `frame-${n}` } }),
        },
      ],
    ],
  ])("lets %s run on", (_, respond) => {
    expect(stopsAtResponse(respond).response).toBeUndefined();
  });

  it("lets 24 responses in a row get the same answer from varied input", () => {
    const { response } = stopsAtResponse(
      (n) => [
        n % 25 === 0
          ? {
              name: "list_files",
              args: { path: "out" },
              result: returned({ path: "out", entries: [] }),
            }
          : { name: "shell", args: { command: `mkdir -p out/${word(n)}` }, result: silent },
      ],
      100,
    );
    expect(response).toBeUndefined();
  });

  it("keeps the input-based stop text when the same answer also reaches the limit", () => {
    const stop = (command: (call: number) => string) => {
      const { response, streak } = stopsAtResponse((n) => [
        { name: "shell", args: { command: command(n) }, result: answer("Still loading") },
      ]);
      expect(response).toBe(25);
      return loopGuardStopText("Shell", loopGuardStop(streak)!);
    };
    expect(stop(() => "cat job.log")).toContain(" with the same input 25 times");
    expect(stop((n) => `cat job-${n}.log`)).toContain(" with nearly the same input 25 times");
  });

  it("fingerprints what the model saw, not timing details", () => {
    expect(toolResultFingerprint({ content: [{ type: "text", text: "ok" }], details: 1 })).toBe(
      toolResultFingerprint({ content: [{ type: "text", text: "ok" }], details: 2 }),
    );
    expect(failure("boom")).not.toBe(failure("bang"));
    expect(toolResultFingerprint({ error: "boom" })).toMatch(/^failed:/);
    expect(answer("boom")).not.toMatch(/^failed:/);
  });

  it("recognizes returned MCP failures and explicit non-Error failures", () => {
    const content = [{ type: "text", text: "No access" }];
    expect(toolResultFingerprint({ content, details: { isError: true, content } })).toMatch(
      /^failed:/,
    );
    expect(toolResultFingerprint({ content, details: { isError: false, content } })).toBe(
      answer("No access"),
    );
    expect(toolResultFingerprint(undefined, "No access")).toBe(failure("No access"));
    expect(toolResultFingerprint(undefined, false)).toMatch(/^failed:/);
  });

  it("returns the same streak for a matching batch in one model response", () => {
    const first = advanceToolCallLoopGuard(
      { key: undefined, count: 0 },
      "shell",
      { command: "echo step-1" },
      undefined,
      1,
    );
    const streak = { ...first.streak, executionId: "first-call" };
    const sameResponse = advanceToolCallLoopGuard(
      streak,
      "shell",
      { command: "echo step-2" },
      failure(),
      1,
    );
    expect(sameResponse).toEqual({ streak, stuck: false });
    expect(sameResponse.streak).toBe(streak);
    expect(
      advanceToolCallLoopGuard(streak, "shell", { command: "echo step-2" }, failure(), 2).streak,
    ).toMatchObject({ count: 1, shapeCount: 2, response: 2 });
  });

  it("keeps independent agent streaks and response counters separate", () => {
    let main: LoopGuardStreak = { key: undefined, count: 0 };
    let helper: LoopGuardStreak = { key: undefined, count: 0 };
    for (let response = 1; response <= 6; response += 1) {
      const mainCall = advanceToolCallLoopGuard(
        main,
        "shell",
        { command: "cat job.log" },
        response === 1 ? undefined : answer(`Downloaded ${response * 10}%`),
        response,
      );
      main = mainCall.streak;
      expect(mainCall.stuck).toBe(false);
      const helperCall = advanceToolCallLoopGuard(
        helper,
        "shell",
        { command: "cat job.log" },
        response === 1 ? undefined : failure(),
        response,
      );
      helper = helperCall.streak;
      expect(helperCall.stuck).toBe(response === 6);
    }
    expect(main.count).toBeLessThan(helper.count);
    expect(helper.count).toBe(6);
  });

  it.each([false, true])(
    "keeps productive same-tool batches running, fixed-first=%s",
    (fixedFirst) => {
      expect(
        stopsAtResponse((response) => {
          const calls = [
            {
              name: "read_file",
              args: { path: `notes/${"new-".repeat(response)}document.md` },
              result: answer(`document ${response}`),
            },
            {
              name: "read_file",
              args: { path: "notes/reference.md" },
              result: answer("unchanged reference"),
            },
          ];
          return fixedFirst ? calls.reverse() : calls;
        }, 40).response,
      ).toBeUndefined();
    },
  );

  it("does not count duplicate results or reordered calls as new batch progress", () => {
    expect(
      stopsAtResponse((response) =>
        Array.from({ length: response % 2 ? 1 : 3 }, () => ({
          name: "message_user",
          args: { message: word(response) },
          result: answer("same acknowledgement"),
        })),
      ).response,
    ).toBe(25);
  });

  it("does not infer a repeated completed response while a batch result is still unknown", () => {
    let streak: LoopGuardStreak = { key: undefined, count: 0 };
    for (let response = 1; response <= 40; response += 1) {
      const next = advanceToolCallLoopGuard(
        streak,
        "read_file",
        { path: word(response) },
        answer("unchanged reference"),
        response,
        [answer("unchanged reference"), undefined],
      );
      expect(next.stuck).toBe(false);
      streak = next.streak;
    }
  });

  it("fingerprints screen results by frame, not capture time", () => {
    const screen = (frameId: string, capturedAt: string, unchangedVisualCount: number) =>
      observationToolResult(
        {
          frameId,
          capturedAt,
          image: new Uint8Array([1]),
          mimeType: "image/png",
          width: 1280,
          height: 800,
        },
        "computer acted",
        frameId,
        { unchangedVisualCount },
      );
    const first = screen("frame-a", "2026-01-01T00:00:00.000Z", 1);
    expect(toolResultFingerprint(first)).toBe(
      toolResultFingerprint(screen("frame-a", "2026-01-01T00:00:05.000Z", 2)),
    );
    expect(toolResultFingerprint(first)).not.toBe(
      toolResultFingerprint(screen("frame-b", "2026-01-01T00:00:05.000Z", 2)),
    );
  });
});

it("stops the same validation failure across changed arguments and allows a correction", () => {
  const seed = { key: undefined, count: 0 };
  const error = "Keep queries and remove query.";
  const first = advanceToolCallLoopGuard(
    seed,
    "search_history",
    { query: "a", queries: ["b"] },
    undefined,
    1,
    undefined,
    error,
  );
  const duplicateInBatch = advanceToolCallLoopGuard(
    first.streak,
    "search_history",
    { query: "c", queries: ["d"] },
    undefined,
    1,
    undefined,
    error,
  );
  const second = advanceToolCallLoopGuard(
    duplicateInBatch.streak,
    "search_history",
    { query: "e", queries: ["f"] },
    undefined,
    2,
    undefined,
    error,
  );
  expect(second.stuck).toBe(false);
  expect(
    advanceToolCallLoopGuard(second.streak, "search_history", { queries: ["f"] }, undefined, 3)
      .stuck,
  ).toBe(false);
  expect(
    advanceToolCallLoopGuard(
      second.streak,
      "search_history",
      { query: "g", queries: ["h"] },
      undefined,
      3,
      undefined,
      error,
    ).stop,
  ).toEqual({ kind: "same_result", count: 3 });
});

describe("desktop GUI and cross-tool computer failure circuit breakers", () => {
  it("stops desktop GUI cycles oscillating across already-seen frames or alternating act/observe", () => {
    const frameA = toolResultFingerprint({ details: { frameId: "frame-a" } });
    const frameB = toolResultFingerprint({ details: { frameId: "frame-b" } });
    const result = stopsAtResponse(
      (response) => [
        {
          name: response % 2 ? "computer_act" : "computer_observe",
          args: { action: "click", x: 100 + response * 17, y: 200 + response * 11 },
          result: response % 2 ? frameA : frameB,
        },
      ],
      30,
    );
    expect(result.response).toBe(15);
    const stop = loopGuardStop(result.streak);
    expect(stop).toEqual({ kind: "same_result", count: 12 });
    expect(isLoopGuardStopText(loopGuardStopText("Computer act", stop!))).toBe(true);
  });

  it("resets the desktop GUI cycle detector after a productive non-GUI tool succeeds, but not on failed non-GUI calls", () => {
    const frameA = toolResultFingerprint({ details: { frameId: "frame-a" } });
    const frameB = toolResultFingerprint({ details: { frameId: "frame-b" } });
    const productive = stopsAtResponse(
      (response) => [
        response % 5 === 0
          ? {
              name: "shell",
              args: { command: `echo step-${response}` },
              result: answer(`ok-${response}`),
            }
          : {
              name: response % 2 ? "computer_act" : "computer_observe",
              args: { action: "click", x: 50 + response * 7, y: 80 + response * 3 },
              result: response % 2 ? frameA : frameB,
            },
      ],
      25,
    );
    expect(productive.response).toBeUndefined();

    // Failed non-GUI calls must NOT wipe desktop GUI cycle memory.
    const failingInterleave = stopsAtResponse(
      (response) => [
        response % 6 === 0
          ? {
              name: "shell",
              args: { command: `bad-${response}` },
              result: failure(`err-${response}`),
            }
          : {
              name: response % 2 ? "computer_act" : "computer_observe",
              args: { action: "click", x: 50 + response * 7, y: 80 + response * 3 },
              result: response % 2 ? frameA : frameB,
            },
      ],
      30,
    );
    expect(failingInterleave.response).toBe(21);
  });

  it("ignores non-frame computer_act acks when tracking revisited desktop frames", () => {
    const ack = returned({ ok: true, completed: 1 });
    const result = stopsAtResponse(
      (response) => [
        {
          name: response % 2 ? "computer_act" : "computer_observe",
          args: { action: "type", text: word(response) },
          result: ack,
        },
      ],
      20,
    );
    expect(result.response).toBeUndefined();
  });

  it("stops rotating computer tools that all fail with the exact same error across consecutive responses", () => {
    const tools = ["computer_observe", "shell", "list_files", "computer_act", "browser_snapshot"];
    const result = stopsAtResponse(
      (response) => [
        {
          name: tools[(response - 1) % tools.length]!,
          args: { attempt: word(response) },
          result: failure("Computer is busy. This tool did not run."),
        },
      ],
      15,
    );
    expect(result.response).toBe(5);
    expect(loopGuardStop(result.streak)).toEqual({ kind: "same_result", count: 4 });
  });

  it("does not false-positive when rotating computer tools hit distinct per-file debugging errors", () => {
    const tools = ["read_file", "read_file", "list_files", "read_file", "write_file"];
    const result = stopsAtResponse(
      (response) => [
        {
          name: tools[(response - 1) % tools.length]!,
          args: { path: `file-${word(response)}.ts` },
          result: failure(`ENOENT: file-${response}.ts`),
        },
      ],
      10,
    );
    expect(result.response).toBeUndefined();
  });

  it("resets the cross-tool computer failure streak after any successful computer call", () => {
    const tools = ["computer_observe", "shell", "list_files", "computer_act"];
    const result = stopsAtResponse(
      (response) => [
        {
          name: tools[(response - 1) % tools.length]!,
          args: { attempt: word(response) },
          result:
            response % 3 === 0
              ? answer(`ok-${response}`)
              : failure("Computer is busy. This tool did not run."),
        },
      ],
      12,
    );
    expect(result.response).toBeUndefined();
  });

  it("localizes loop-guard stop text for Chinese threads while keeping English default", () => {
    expect(inferStopMessageLocale("Please check PR #1", "Chief", "Global Ops")).toBe("en");
    expect(inferStopMessageLocale("请帮我查一下", "Chief")).toBe("zh");
    expect(inferStopMessageLocale("Check status", "毒舌主编")).toBe("zh");
    // Japanese (Kanji + Kana) and Korean must not be forced into Chinese stop text.
    expect(inferStopMessageLocale("毎朝、天気を確認して知らせてください", "Chief")).toBe("en");
    expect(inferStopMessageLocale("매일 날씨를 확인해 주세요", "Chief")).toBe("en");

    expect(hasNonEnglishPromptLanguage("Please check PR #1", "Chief")).toBe(false);
    expect(hasNonEnglishPromptLanguage("Status — ok · 100%", "Chief")).toBe(false);
    expect(hasNonEnglishPromptLanguage("请帮我查一下", "Chief")).toBe(true);
    expect(hasNonEnglishPromptLanguage("毎朝、天気を確認して知らせてください", "Chief")).toBe(true);
    expect(hasNonEnglishPromptLanguage("Vérifier les résultats", "Chief")).toBe(true);

    const zhStop = loopGuardStopText("Read history", { kind: "same_result", count: 3 }, "zh");
    expect(zhStop).toContain("连续 3 次");
    expect(zhStop).toContain("Read history");
    expect(isLoopGuardStopText(zhStop)).toBe(true);

    const enStop = loopGuardStopText("Read history", { kind: "same_result", count: 3 });
    expect(enStop).toContain("I got stuck calling Read history");
    expect(isLoopGuardStopText(enStop)).toBe(true);

    expect(toolCallBudgetExceededMessage(80, "zh")).toContain("80 次");
    expect(toolCallBudgetExceededMessage(80)).toContain("limit of 80 tool calls");
  });
});
