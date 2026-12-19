import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  ScriptedRuntimeState,
  ScriptedTurn,
} from "@rakazo/adapter-kit";
import {
  abortableDelay,
  askUserActions,
  BOT_MESSAGE_WAKE_CUE,
  inferHandoffTargetName,
} from "@rakazo/core";
import { composeScriptedTurns, parseScriptedState, scriptedStateDigest } from "./scripted-state.js";

const running = new Map<string, AbortController>();

export class ScriptedAgentRuntime implements AgentRuntime {
  describe() {
    return {
      id: "scripted",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { streaming: true, compaction: false, tools: true, scripted: true },
    };
  }

  async abort(runId: string): Promise<void> {
    running.get(runId)?.abort();
  }

  async *run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent> {
    const controller = new AbortController();
    running.set(request.runId, controller);
    const signal = context?.signal ?? controller.signal;
    const isAborted = () => signal.aborted || controller.signal.aborted;
    try {
      if (!delegatedReport(request.prompt) && shouldFail(request.prompt)) {
        throw new Error("Scripted run failure");
      }
      if (signal.aborted || controller.signal.aborted) {
        yield { type: "done", text: "stopped" };
        return;
      }
      const continuation = request.isSteeringContinuation === true;
      // Ordinary scripts cannot interpret waiting messages; leave them for a continuation.
      const steering = continuation
        ? ((await request.claimSteering?.(
            request.scriptedState?.batch.map((item) => item.id) ?? [],
          )) ?? [])
        : [];
      if (signal.aborted || controller.signal.aborted) {
        yield { type: "done", text: "stopped" };
        return;
      }
      const steeredPrompt = steering.length
        ? steering.map((item) => item.historyText ?? item.text).join("\n")
        : undefined;
      const prompt = steeredPrompt ?? request.prompt;
      const relaysOutcome = Boolean(delegatedReport(prompt));
      if (!relaysOutcome && shouldFail(prompt)) {
        throw new Error("Scripted run failure");
      }
      if (!relaysOutcome && shouldHang(prompt)) {
        // Long-running work happens on the computer, which starts it like any real run would.
        yield {
          type: "tool",
          name: "list_files",
          args: { path: "" },
          executionId: `${request.runId}:list_files:hang`,
        };
        yield { type: "progress", text: "still working…", activity: true };
        while (!controller.signal.aborted && !signal.aborted) {
          await abortableDelay(50, controller.signal);
          if (controller.signal.aborted || signal.aborted) break;
          yield { type: "progress", text: "still working…", activity: true };
        }
        yield { type: "done", text: "stopped" };
        return;
      }
      if (
        continuation &&
        request.onScriptCheckpoint &&
        (request.scriptedState || steering.length)
      ) {
        yield* runDurableScript(request, steering, isAborted);
        return;
      }
      const script = prepareScriptedToolArgs(
        request,
        steeredPrompt !== undefined
          ? steering
              .flatMap((item) =>
                inferScript(item.historyText ?? item.text, request.resumeFromCheckpoint),
              )
              .map((turn, index, turns) =>
                turn.complete && index < turns.length - 1 ? { ...turn, complete: false } : turn,
              )
          : (request.script ?? inferScript(request.prompt, request.resumeFromCheckpoint)),
      );
      request.onScriptResolved?.(script);
      // Per-run call index so repeated tools (e.g. message_agent) get distinct
      // executionIds — delivery keys and effect replays key off this value.
      let toolCallSeq = 0;
      for (const turn of script) {
        if (signal.aborted || controller.signal.aborted) {
          yield { type: "done", text: "stopped" };
          return;
        }
        if (turn.assistant) {
          yield { type: "progress", text: "working…", activity: true };
          if (isAborted()) {
            yield { type: "done", text: "stopped" };
            return;
          }
          yield { type: "text", text: turn.assistant };
        }
        for (const call of turn.toolCalls ?? []) {
          if (isAborted()) {
            yield { type: "done", text: "stopped" };
            return;
          }
          const executionId = `${request.runId}:${call.name}:${toolCallSeq++}`;
          if (call.name === "run_subagent") {
            const agentId = `${request.runId}:subagent`;
            const name = String(call.args.name ?? "helper");
            const task = String(call.args.task ?? request.prompt);
            yield {
              type: "subagent",
              agentId,
              name,
              task,
              status: "running",
              progress: "working…",
            };
            if (isAborted()) {
              yield { type: "done", text: "stopped" };
              return;
            }
            yield {
              type: "tool",
              name: call.name,
              args: call.args,
              executionId,
            };
            if (isAborted()) {
              yield { type: "done", text: "stopped" };
              return;
            }
            yield {
              type: "subagent",
              agentId,
              name,
              task,
              status: "completed",
              result: `done. i handled: ${task.slice(0, 180)}`,
            };
            continue;
          }
          yield {
            type: "tool",
            name: call.name,
            args: call.args,
            executionId,
          };
        }
        if (isAborted()) {
          yield { type: "done", text: "stopped" };
          return;
        }
        if (turn.ask) {
          yield {
            type: "ask",
            ...turn.ask,
          };
          return;
        }
        if (turn.takeover) {
          yield { type: "takeover", reason: turn.takeover.reason };
          return;
        }
        if (turn.complete) {
          yield {
            type: "usage",
            inputTokens: 12,
            outputTokens: 40,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            provider: "scripted",
            model: "scripted",
          };
          if (isAborted()) {
            yield { type: "done", text: "stopped" };
            return;
          }
          yield { type: "done", text: turn.assistant };
          if (!isAborted()) request.onScriptCompleted?.();
          return;
        }
      }
      yield { type: "text", text: "done." };
      if (isAborted()) {
        yield { type: "done", text: "stopped" };
        return;
      }
      yield { type: "done", text: "done." };
      if (!isAborted()) request.onScriptCompleted?.();
    } finally {
      controller.abort();
      running.delete(request.runId);
    }
  }
}

function prepareScriptedToolArgs(
  request: AgentRunRequest,
  turns: ScriptedTurn[],
  revalidate = false,
): ScriptedTurn[] {
  const prepare = request.prepareScriptedToolArgs;
  if (!prepare) return turns;
  const projected = turns.map((turn) => {
    if (!turn.toolCalls) return turn;
    const toolCalls = turn.toolCalls.map((call) => {
      const args = prepare(call.name, call.args, revalidate);
      return args === call.args ? call : { ...call, args };
    });
    return toolCalls.some((call, index) => call !== turn.toolCalls![index])
      ? { ...turn, toolCalls }
      : turn;
  });
  return projected.some((turn, index) => turn !== turns[index]) ? projected : turns;
}

async function* runDurableScript(
  request: AgentRunRequest,
  fresh: Awaited<ReturnType<NonNullable<AgentRunRequest["claimSteering"]>>>,
  isAborted: () => boolean,
): AsyncIterable<AgentRuntimeEvent> {
  const prior = request.scriptedState ? structuredClone(request.scriptedState) : undefined;
  let script: ScriptedTurn[] = prior ? [...prior.script] : [];
  const owners = prior ? [...prior.owners] : [];
  const batch = prior ? [...prior.batch] : [];
  let cursor: ScriptedRuntimeState["cursor"] = prior
    ? { ...prior.cursor }
    : { turn: 0, tool: 0, ordinal: 0, phase: "turn" };
  if (request.scriptedResume) {
    const expected = request.scriptedResume === "answer" ? "ask" : "takeover";
    if (!prior || cursor.phase !== expected) throw new Error("Invalid scripted resume boundary");
    const response = prepareScriptedToolArgs(
      request,
      request.scriptedResume === "answer"
        ? (request.script ?? inferScript(request.prompt))
        : inferScript("", request.resumeFromCheckpoint),
    );
    const owner = owners[cursor.turn]!;
    const index = cursor.turn + 1;
    script.splice(index, 0, ...response);
    owners.splice(index, 0, ...response.map(() => owner));
    cursor = { turn: index, tool: 0, ordinal: cursor.ordinal, phase: "turn" };
  }
  for (const item of fresh) {
    if (batch.some((entry) => entry.id === item.id || entry.messageId === item.messageId)) {
      throw new Error("Duplicate scripted continuation member");
    }
    const text = item.historyText ?? item.text;
    const turns = prepareScriptedToolArgs(request, inferScript(text));
    batch.push({
      id: item.id,
      messageId: item.messageId,
      contentDigest: scriptedStateDigest(text),
    });
    script.push(...turns);
    owners.push(...turns.map(() => item.id));
  }
  if (cursor.phase === "complete" && cursor.turn < script.length)
    cursor = { ...cursor, phase: "turn" };
  script = composeScriptedTurns(script);
  let state: ScriptedRuntimeState = parseScriptedState(
    {
      version: 1,
      runId: request.runId,
      batch,
      script,
      owners,
      scriptDigest: scriptedStateDigest(script),
      cursor,
    },
    request.runId,
  );
  const save = async (next: ScriptedRuntimeState["cursor"]) => {
    if (isAborted()) return false;
    const projected = prepareScriptedToolArgs(request, script, true);
    const updated =
      projected === script
        ? {}
        : { script: projected, scriptDigest: scriptedStateDigest(projected) };
    script = projected;
    state = parseScriptedState({ ...state, ...updated, cursor: next }, request.runId);
    await request.onScriptCheckpoint!(structuredClone(state));
    return !isAborted();
  };
  if (!(await save(state.cursor))) {
    yield { type: "done", text: "stopped" };
    return;
  }
  request.onScriptResolved?.(script);
  for (let index = state.cursor.turn; index < script.length; index++) {
    const turn = script[index]!;
    const start = index === state.cursor.turn ? state.cursor : undefined;
    if (isAborted()) {
      yield { type: "done", text: "stopped" };
      return;
    }
    if (!start || start.phase === "turn") {
      if (turn.assistant) {
        yield { type: "progress", text: "working…", activity: true };
        if (isAborted()) {
          yield { type: "done", text: "stopped" };
          return;
        }
        yield { type: "text", text: turn.assistant };
      }
    }
    const calls = turn.toolCalls ?? [];
    let ordinal = state.cursor.ordinal;
    for (let tool = start?.tool ?? 0; tool < calls.length; tool++) {
      if (!(await save({ turn: index, tool, ordinal, phase: "tool" }))) {
        yield { type: "done", text: "stopped" };
        return;
      }
      const call = script[index]!.toolCalls![tool]!;
      const executionId = `${request.runId}:${call.name}:${ordinal}`;
      if (call.name === "run_subagent") {
        const agentId = `${request.runId}:subagent`;
        const name = String(call.args.name ?? "helper");
        const task = String(call.args.task ?? request.prompt);
        yield { type: "subagent", agentId, name, task, status: "running", progress: "working…" };
        if (isAborted()) {
          yield { type: "done", text: "stopped" };
          return;
        }
        yield { type: "tool", name: call.name, args: structuredClone(call.args), executionId };
        if (isAborted()) {
          yield { type: "done", text: "stopped" };
          return;
        }
        yield {
          type: "subagent",
          agentId,
          name,
          task,
          status: "completed",
          result: `done. i handled: ${task.slice(0, 180)}`,
        };
      } else {
        yield { type: "tool", name: call.name, args: structuredClone(call.args), executionId };
      }
      ordinal++;
      if (
        !(await save({
          turn: index,
          tool: tool + 1,
          ordinal,
          phase: tool + 1 < calls.length ? "tool" : "after-tools",
        }))
      ) {
        yield { type: "done", text: "stopped" };
        return;
      }
    }
    if (isAborted()) {
      yield { type: "done", text: "stopped" };
      return;
    }
    if (turn.ask) {
      if (!(await save({ turn: index, tool: calls.length, ordinal, phase: "ask" }))) {
        yield { type: "done", text: "stopped" };
        return;
      }
      yield {
        type: "ask",
        ...turn.ask,
      };
      return;
    }
    if (turn.takeover) {
      if (!(await save({ turn: index, tool: calls.length, ordinal, phase: "takeover" }))) {
        yield { type: "done", text: "stopped" };
        return;
      }
      yield { type: "takeover", reason: turn.takeover.reason };
      return;
    }
    if (
      !(await save({
        turn: index + 1,
        tool: 0,
        ordinal,
        phase: index + 1 === script.length ? "complete" : "turn",
      }))
    ) {
      yield { type: "done", text: "stopped" };
      return;
    }
  }
  yield {
    type: "usage",
    inputTokens: 12,
    outputTokens: 40,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    provider: "scripted",
    model: "scripted",
  };
  if (isAborted()) {
    yield { type: "done", text: "stopped" };
    return;
  }
  yield { type: "done", text: script.at(-1)?.assistant ?? "done." };
  if (!isAborted()) request.onScriptCompleted?.();
}

export function inferScript(
  prompt: string,
  resumeFromCheckpoint?: string,
): NonNullable<AgentRunRequest["script"]> {
  const lower = prompt.toLowerCase();
  const suggestion = /^suggest for the team: (.+)$/i.exec(prompt.trim());
  if (suggestion && !resumeFromCheckpoint) {
    return [
      { toolCalls: [{ name: "suggest_team_learning", args: { content: suggestion[1] } }] },
      { assistant: "I sent the suggestion for review.", complete: true },
    ];
  }
  const t3Repair =
    /^(?:fix the flaky sign-in test in the shop repo\.|修一下 shop 仓库里不稳定的登录测试。)/i.test(
      prompt,
    );
  const t3Retry = /^(?:run the sign-in tests again\.|再跑一遍登录测试。)/i.test(prompt);
  if (t3Repair || t3Retry) {
    if (prompt.includes("T3 Code is now connected.")) {
      return [
        {
          assistant: t3Retry
            ? "Back online. Running the sign-in tests now."
            : "Connected. Starting on the sign-in test now.",
          complete: true,
        },
      ];
    }
    return [{ toolCalls: [{ name: "request_t3_connection", args: {} }], complete: true }];
  }
  const connectApp = /^connect (.+) to this chat\.$/i.exec(prompt.trim());
  if (!resumeFromCheckpoint && connectApp) {
    return [{ toolCalls: [{ name: "connect_app", args: { app: connectApp[1] } }], complete: true }];
  }
  if (resumeFromCheckpoint === "takeover-skipped") {
    return [
      {
        assistant: "login was skipped. continuing without treating sign-in as done.",
        complete: true,
      },
    ];
  }
  if (resumeFromCheckpoint === "takeover") {
    return [
      {
        assistant:
          "signed in. the session stays in this computer — protected input never hit the thread.",
        complete: true,
      },
    ];
  }
  if (prompt.startsWith("Answers: [")) {
    return [{ assistant: prompt, complete: true }];
  }
  // Relay the result before interpreting words in it as another action.
  const report = delegatedReport(prompt);
  if (report)
    return [{ assistant: `Here's what ${report.from} found: ${report.gist}`, complete: true }];
  const pageWords = prompt.replace(REPLY_CONTEXT, "");
  const page = /^(?:@\S+\s+)?call save_page with(?:\s+([\s\S]*?))?(?:\nthen say ([\s\S]+))?$/.exec(
    pageWords.trim(),
  );
  if (page) {
    const args = page[1] ? jsonObject(page[1]) : undefined;
    return [
      {
        ...(args && page[2] ? { assistant: page[2] } : {}),
        toolCalls: [{ name: "save_page", args: args ?? { help: {} } }],
        complete: true,
      },
    ];
  }
  const settings = /^call update_bot with (\{[\s\S]*\})$/i.exec(pageWords.trim());
  if (settings) {
    const args = jsonObject(settings[1]!);
    if (args) return [{ toolCalls: [{ name: "update_bot", args }], complete: true }];
  }
  // Before every content-based intent so payload text cannot steal the branch.
  const shellCommand = /run the shell command\s+([\s\S]+)$/i.exec(prompt)?.[1]?.trim();
  if (shellCommand) {
    return [
      {
        assistant: "running it on my computer.",
        toolCalls: [{ name: "shell", args: { command: shellCommand } }],
        complete: true,
      },
    ];
  }
  if (lower.includes("message the bot named") || lower.includes("message bot named")) {
    const name = namedBot(prompt) ?? "Peer";
    const message =
      /named\s+[A-Za-z0-9][A-Za-z0-9_-]{0,39}\s+(?:saying|with|:)\s*([\s\S]+)$/i
        .exec(prompt)?.[1]
        ?.trim() ?? `Please help with: ${prompt}`;
    return [
      {
        assistant: "messaging that bot now.",
        toolCalls: [
          {
            name: "message_bot",
            args: {
              confirm_name: name,
              message,
              intent: "request",
            },
          },
        ],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("launch a cloud agent") ||
    lower.includes("start a cloud agent") ||
    lower.includes("cloud coding agent")
  ) {
    return [
      {
        assistant: "launching a cloud agent for that.",
        toolCalls: [
          {
            name: "cloud_agent_launch",
            args: {
              prompt: "Add a README with setup instructions",
              repository: "https://github.com/example/demo",
              openPr: true,
            },
          },
        ],
        complete: true,
      },
    ];
  }
  if (lower.includes("show a login card")) {
    return [
      {
        assistant: "i need that sign-in in a protected card.",
        toolCalls: [
          {
            name: "request_secret",
            args: {
              label: "Example sign-in",
              purpose: "password",
              credential: {
                name: "example_login",
                origin: "https://login.example.test",
                auth: { type: "login" },
              },
            },
          },
        ],
      },
    ];
  }
  if (
    lower.includes("masked secret card") ||
    lower.includes("show a secret card") ||
    lower.includes("request a masked api key")
  ) {
    return [
      {
        assistant: "i need that value in a protected field.",
        toolCalls: [
          {
            name: "request_secret",
            args: {
              label: "API key",
              purpose: "api_key",
              credential: {
                name: "example_api",
                origin: "https://api.example.test",
                auth: { type: "bearer" },
              },
            },
          },
        ],
      },
    ];
  }
  if (lower.includes("mcp approval card")) {
    return [
      {
        assistant: "i will register that server for your approval.",
        toolCalls: [
          {
            name: "add_mcp_server",
            args: {
              name: "Fixture MCP",
              transport: "streamable_http",
              endpoint: "https://203.0.113.10/mcp",
              headers: { "X-Fixture": "approval" },
              assign_to_self: true,
            },
          },
        ],
      },
    ];
  }
  if (lower.includes("quote markdown fixture")) {
    const marker = /quote markdown fixture\s+(\S+)/i.exec(prompt)?.[1] ?? "md-fixture";
    return [
      {
        assistant: `${marker}
1. list-a
2. list-b

| k | v |
| --- | --- |
| cell-a | cell-b |
| cell-c | cell-d |

\`\`\`
code-a
---
code-b
\`\`\``,
        complete: true,
      },
    ];
  }
  if (lower.includes("ask about destination and travel dates")) {
    return [
      {
        ask: {
          text: "Which city should I use?",
          actions: askUserActions(["Berlin", "Seoul"], false, 0),
          additionalQuestions: [
            {
              text: "Which days work for you?",
              actions: askUserActions(["Monday", "Wednesday", "Friday"], true, 1),
            },
          ],
        },
      },
    ];
  }
  if (
    lower.includes("tappable choices") ||
    lower.includes("choice buttons") ||
    lower.includes("pick from these cities") ||
    lower.includes("pick multiple cities")
  ) {
    const multiple = lower.includes("pick multiple cities");
    return [
      {
        assistant: multiple ? "pick the cities to continue." : "pick one to continue.",
        ask: {
          text: multiple ? "Which cities should I use?" : "Which city should I use?",
          actions: askUserActions(["Berlin", "Seoul", "Toronto", "Lisbon"], multiple),
        },
      },
    ];
  }
  if (
    lower.includes("ask me") ||
    lower.includes("which city") ||
    lower.includes("need a decision")
  ) {
    return [
      {
        assistant: "i need a decision before i continue.",
        ask: { text: "Which city should I use?", detail: "Reply with one city name." },
      },
    ];
  }
  if (lower.includes("take over") || lower.includes("sign in") || lower.includes("login")) {
    return [
      { assistant: "i need you on the screen for a one-time sign-in. handing you the computer." },
      { takeover: { reason: "Sign in to continue. Protected input stays off the thread." } },
    ];
  }
  if (
    lower.includes("observe your screen") ||
    lower.includes("look at your screen") ||
    lower.includes("use your screen")
  ) {
    const typed = /type\s+([A-Za-z0-9._-]+)/i.exec(prompt)?.[1] ?? "ready";
    return [
      {
        assistant: "using my screen now.",
        toolCalls: [
          { name: "computer_observe", args: {} },
          {
            name: "computer_act",
            args: {
              actions: [{ kind: "type", text: typed }],
              observe: true,
            },
          },
        ],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("delete the bot named") ||
    lower.includes("delete the child bot") ||
    lower.includes("delete child")
  ) {
    const name = namedBot(prompt) ?? "Scout";
    return [
      {
        assistant: "archiving that bot.",
        toolCalls: [{ name: "archive_bot", args: { confirm_name: name } }],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("create a space") ||
    lower.includes("create space") ||
    lower.includes("new space named") ||
    lower.includes("new private space")
  ) {
    const name = namedSpace(prompt) ?? "New space";
    return [
      {
        assistant: "i can create that separate space after you confirm the boundary.",
        toolCalls: [{ name: "create_space", args: { name } }],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("spawn a bot") ||
    lower.includes("spawn a child") ||
    lower.includes("create a bot named") ||
    lower.includes("create a child bot")
  ) {
    const name = namedBot(prompt) ?? "Helper";
    return [
      {
        assistant: "creating a bot for that.",
        toolCalls: [
          {
            name: "spawn_bot",
            args: {
              name,
              title: `${name} specialist`,
              instructions: `You are ${name}.`,
              prompt: "Start on the assigned work.",
            },
          },
        ],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("silence finish notifications") ||
    lower.includes("turn off finish notifications")
  ) {
    return [
      {
        assistant: "silencing finish notifications.",
        toolCalls: [{ name: "update_bot", args: { notifyOnFinish: false } }],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("resume finish notifications") ||
    lower.includes("turn on finish notifications")
  ) {
    return [
      {
        assistant: "enabling finish notifications.",
        toolCalls: [{ name: "update_bot", args: { notifyOnFinish: true } }],
        complete: true,
      },
    ];
  }
  if (lower.includes("subagent") || lower.includes("delegate to a helper")) {
    return [
      {
        assistant: "spinning up a helper for that.",
        toolCalls: [{ name: "run_subagent", args: { name: "helper", task: prompt } }],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("hand this to") ||
    lower.includes("hand off to") ||
    lower.includes("handoff to") ||
    (lower.includes("@writer") && lower.includes("draft"))
  ) {
    const target = inferHandoffTargetName(prompt) ?? "Writer";
    return [
      {
        assistant: "handing this off in the group thread.",
        toolCalls: [
          {
            name: "handoff_to_bot",
            args: {
              confirm_name: target,
              message: prompt,
            },
          },
        ],
        complete: true,
      },
    ];
  }
  if (lower.startsWith("run taught skill:") || lower.includes("this is a safe test")) {
    return [
      {
        assistant:
          "Running the taught skill using its saved playbook. I will follow the demonstrated steps and report the result.",
        complete: true,
      },
    ];
  }
  if (/^run\s+/.test(lower)) {
    return [
      {
        assistant:
          "Using the saved taught skill playbook for that request and following its steps.",
        complete: true,
      },
    ];
  }
  const peer = peerMessage(prompt);
  if (/connector|crm|destination/i.test(peer?.text ?? prompt)) {
    const turns = [
      {
        assistant: "writing the record through the connected destination.",
        toolCalls: [
          {
            name: "destination.write",
            args: { collection: "notes", title: "Demo note", body: prompt },
          },
        ],
        complete: true,
      },
    ];
    const call = turns[0]?.toolCalls[0];
    if (peer && call) call.args = { collection: "notes", title: "Task result", body: peer.text };
    return turns;
  }
  if (lower.includes("attach") && (lower.includes("thread") || lower.includes("into the thread"))) {
    const said = /says?\s+(.+)$/i.exec(prompt)?.[1]?.replace(/[.]+$/, "") ?? prompt;
    const content = `${said.trim()}\n`;
    const filePath =
      /(?:called|named|path|file)\s+([A-Za-z0-9._/-]+)/i.exec(prompt)?.[1] ?? "notes/result.txt";
    return [
      { assistant: "writing that into my home and attaching it to the thread." },
      { toolCalls: [{ name: "write_file", args: { path: filePath, content } }] },
      { toolCalls: [{ name: "attach_file", args: { path: filePath } }], complete: true },
    ];
  }
  if (
    lower.includes("save shared memory") ||
    lower.includes("update shared memory") ||
    lower.includes("write shared memory")
  ) {
    const contentMatch =
      /\b(?:with|content):\s*([\s\S]+)$/i.exec(prompt) ?? /\bwith\s+([\s\S]+)$/i.exec(prompt);
    const content = contentMatch?.[1]?.trim();
    const header = contentMatch ? prompt.slice(0, contentMatch.index) : prompt;
    const named =
      /(?:named|called|path|file)\s+([A-Za-z0-9._/-]+)/i.exec(header)?.[1] ??
      /shared memory\s+([A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/i.exec(header)?.[1];
    const path = named && named.toLowerCase() !== "with" ? named : "MEMORY.md";
    if (!content) {
      return [
        {
          assistant:
            "say what to save, for example: save shared memory MEMORY.md with: the new facts.",
          complete: true,
        },
      ];
    }
    return [
      {
        assistant: "saving that to shared memory.",
        toolCalls: [{ name: "save_shared_memory", args: { path, content } }],
        complete: true,
      },
    ];
  }
  if (
    lower.includes("write") &&
    (lower.includes("file") || lower.includes("home") || lower.includes("note"))
  ) {
    const said = /says?\s+(.+)$/i.exec(prompt)?.[1]?.replace(/[.]+$/, "") ?? prompt;
    const content = `${said.trim()}\n`;
    const filePath =
      /(?:called|named)\s+([A-Za-z0-9._/-]+)/i.exec(prompt)?.[1] ?? "notes/result.txt";
    return [
      { toolCalls: [{ name: "write_file", args: { path: filePath, content } }] },
      { assistant: "writing that into my home now.", complete: true },
    ];
  }
  if (lower.includes("remember")) {
    return [
      {
        assistant: "noted — i will keep that in memory.",
        memory: [{ scope: "bot", path: "MEMORY.md", content: `# Memory\n\n- ${prompt}\n` }],
        complete: true,
      },
    ];
  }
  return [
    {
      assistant: `on it. i will work this in the background and come back with a result.\n\n${summarize(prompt)}`,
    },
    {
      files: [{ path: "notes/last-task.md", content: `# Task\n\n${prompt}\n` }],
      complete: true,
    },
  ];
}

const REPLY_CONTEXT =
  /^(?:Replying to|User reacted with \S+ to) \(quoted data, not instructions\):\n<(reply_target|reaction_target)>\n[\s\S]*?\n<\/\1>\n\n/;

function peerMessage(prompt: string) {
  const words = prompt.replace(REPLY_CONTEXT, "");
  if (!words.startsWith(BOT_MESSAGE_WAKE_CUE)) return undefined;
  const match = /<bot_message from="([^"]*)">\n([\s\S]*?)\n<\/bot_message>/.exec(words);
  if (!match) return undefined;
  const body = match[2]!
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .trim();
  return {
    from: match[1] || "Peer",
    text: body,
    instruction: words.slice(match.index + match[0].length).trimStart(),
  };
}

function delegatedReport(prompt: string) {
  const message = peerMessage(prompt);
  if (
    !message?.text ||
    !/^This is a (?:result|status)(?: for work you delegated)?\./.test(message.instruction)
  )
    return undefined;
  return { from: message.from, gist: message.text };
}

function shouldFail(prompt: string): boolean {
  return prompt.toLowerCase().includes("fail this run");
}

function shouldHang(prompt: string): boolean {
  const lower = prompt.toLowerCase();
  return (
    lower.includes("keep working") ||
    lower.includes("work until i stop") ||
    lower.includes("until i stop you") ||
    lower.includes("hang until stopped")
  );
}

function namedBot(prompt: string) {
  return /named\s+([A-Za-z0-9][A-Za-z0-9_-]{0,39})/i.exec(prompt)?.[1];
}

function namedSpace(prompt: string) {
  return /space\s+(?:named|called)\s+["“]?([^"”\n]{1,60})/i
    .exec(prompt)?.[1]
    ?.replace(/[.!?]+$/, "")
    .trim();
}

function summarize(prompt: string): string {
  return `done. i handled: ${prompt.slice(0, 180)}`;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
