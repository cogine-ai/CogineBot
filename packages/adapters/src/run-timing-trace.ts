import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export function isRunTimingTraceEnabled(): boolean {
  return process.env.RUN_TIMING_TRACE === "1";
}

function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

export function emitTimingTraceRecord(record: Record<string, unknown>): void {
  if (!isRunTimingTraceEnabled()) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), ...record });
  process.stdout.write(`[RUN_TIMING_TRACE] ${line}\n`);
  const traceFile = process.env.RUN_TIMING_TRACE_FILE?.trim();
  if (!traceFile) return;
  void mkdir(path.dirname(traceFile), { recursive: true })
    .then(() => appendFile(traceFile, `${line}\n`, "utf8"))
    .catch(() => undefined);
}

export interface RunTimingPayloadSnapshot {
  model_provider: string;
  model_id: string;
  thinking_level: string | null;
  context_strategy: string | undefined;
  system_chars: number;
  volatile_chars?: number;
  prompt_chars: number;
  history_msgs: number;
  history_chars: number;
  tool_count: number;
  tool_schema_chars: number;
  connected_plugins: number;
  discovered_tools: number;
}

export interface RunTimingToolEntry {
  name: string;
  duration_ms: number;
  result_chars: number;
  status: "ok" | "error" | "paused";
}

export interface RunTimingTracer {
  readonly enabled: boolean;
  setMeta(patch: Record<string, unknown>): void;
  mark(phase: string, durationMs: number): void;
  startTimer(phase: string): () => number;
  markFirst(name: string): void;
  markModelStart(snapshot: RunTimingPayloadSnapshot): void;
  markModelEnd(): void;
  recordUsage(usage: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    model?: string;
    provider?: string;
  }): void;
  recordTool(entry: RunTimingToolEntry): void;
  inc(counter: string, by?: number): void;
  finish(outcome: string, extra?: Record<string, unknown>): void;
}

const NOOP_TRACER: RunTimingTracer = {
  enabled: false,
  setMeta() {},
  mark() {},
  startTimer() {
    return () => 0;
  },
  markFirst() {},
  markModelStart() {},
  markModelEnd() {},
  recordUsage() {},
  recordTool() {},
  inc() {},
  finish() {},
};

export function createRunTimingTracer(initial: {
  runId: string;
  botId: string;
  threadId: string;
  trigger: string;
  fence: number;
  runCreatedAtMs?: number;
  sourceCreatedAtMs?: number;
}): RunTimingTracer {
  if (!isRunTimingTraceEnabled()) return NOOP_TRACER;
  const startedWallMs = Date.now();
  const startedPerf = performance.now();
  let modelStartPerf: number | undefined;
  let modelEndPerf: number | undefined;
  let finished = false;
  const meta: Record<string, unknown> = {
    kind: "run.trace",
    run_id: initial.runId,
    bot_id: initial.botId,
    thread_id: initial.threadId,
    trigger: initial.trigger,
    fence: initial.fence,
  };
  const phases: Record<string, number> = {};
  const milestones: Record<string, number> = {};
  const counters: Record<string, number> = {};
  const toolCalls: RunTimingToolEntry[] = [];
  let payload: RunTimingPayloadSnapshot | undefined;
  const usage = {
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };

  if (initial.runCreatedAtMs !== undefined) {
    phases.queue_wait_ms = roundMs(Math.max(0, startedWallMs - initial.runCreatedAtMs));
  }
  if (initial.sourceCreatedAtMs !== undefined && initial.runCreatedAtMs !== undefined) {
    phases.pre_run_wait_ms = roundMs(
      Math.max(0, initial.runCreatedAtMs - initial.sourceCreatedAtMs),
    );
  }

  return {
    enabled: true,
    setMeta(patch) {
      Object.assign(meta, patch);
    },
    mark(phase, durationMs) {
      phases[phase] = roundMs((phases[phase] ?? 0) + Math.max(0, durationMs));
    },
    startTimer(phase) {
      const t0 = performance.now();
      return () => {
        const dt = Math.max(0, performance.now() - t0);
        phases[phase] = roundMs((phases[phase] ?? 0) + dt);
        return dt;
      };
    },
    markFirst(name) {
      if (milestones[name] !== undefined) return;
      const now = performance.now();
      milestones[name] = roundMs(now - startedPerf);
      if (modelStartPerf !== undefined) {
        milestones[`${name}_after_model_start`] = roundMs(now - modelStartPerf);
      }
    },
    markModelStart(snapshot) {
      modelStartPerf = performance.now();
      phases.setup_total_ms = roundMs(modelStartPerf - startedPerf);
      payload = snapshot;
    },
    markModelEnd() {
      if (modelEndPerf !== undefined) return;
      modelEndPerf = performance.now();
      if (modelStartPerf !== undefined) {
        phases.runtime_loop_ms = roundMs(modelEndPerf - modelStartPerf);
      }
    },
    recordUsage(u) {
      usage.turns += 1;
      usage.input_tokens += u.inputTokens ?? 0;
      usage.output_tokens += u.outputTokens ?? 0;
      usage.cache_read_tokens += u.cacheReadTokens ?? 0;
      usage.cache_write_tokens += u.cacheWriteTokens ?? 0;
    },
    recordTool(entry) {
      toolCalls.push({
        ...entry,
        duration_ms: roundMs(entry.duration_ms),
      });
    },
    inc(counter, by = 1) {
      counters[counter] = (counters[counter] ?? 0) + by;
    },
    finish(outcome, extra) {
      if (finished) return;
      finished = true;
      const endPerf = performance.now();
      const endWallMs = Date.now();
      if (modelEndPerf !== undefined) {
        phases.finalize_ms = roundMs(endPerf - modelEndPerf);
      }
      const executionWallMs = roundMs(endPerf - startedPerf);
      const totalFromUserMs =
        initial.sourceCreatedAtMs !== undefined
          ? roundMs(Math.max(0, endWallMs - initial.sourceCreatedAtMs))
          : initial.runCreatedAtMs !== undefined
            ? roundMs(Math.max(0, endWallMs - initial.runCreatedAtMs))
            : executionWallMs;
      const toolTotalMs = roundMs(toolCalls.reduce((sum, item) => sum + item.duration_ms, 0));
      emitTimingTraceRecord({
        ...meta,
        outcome,
        execution_wall_ms: executionWallMs,
        total_from_user_ms: totalFromUserMs,
        tool_total_ms: toolTotalMs,
        phases,
        milestones,
        payload,
        usage,
        counters,
        tool_calls: toolCalls,
        ...(extra ?? {}),
      });
    },
  };
}
