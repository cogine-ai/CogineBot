import { Agent, WebSocket } from "undici";
import { z } from "zod";
import type { CodingExecutionHandle } from "./coding-execution-provider.js";
import { combineSignals } from "./connector-safety.js";
import { assertSafeRemoteUrl, createSafeLookup } from "./remote-mcp.js";
import { withAbort } from "./web-ssrf.js";

const terminalRun = z.object({
  id: z.string(),
  status: z.enum(["completed", "failed", "interrupted", "cancelled", "rolled_back"]),
});
const eventChunk = z.object({
  _tag: z.literal("Chunk"),
  requestId: z.literal("1"),
  values: z.array(z.unknown()),
});
const rpcExit = z.object({
  _tag: z.literal("Exit"),
  requestId: z.literal("1"),
  exit: z.object({ _tag: z.string(), value: z.unknown().optional() }),
});
const threadSnapshot = z.object({
  kind: z.literal("snapshot"),
  projection: z.object({
    thread: z.object({ id: z.string() }),
    runs: z.array(z.unknown()),
  }),
});
const runUpdate = z.object({
  kind: z.literal("event"),
  event: z.object({
    type: z.literal("run.updated"),
    threadId: z.string(),
    runId: z.string(),
    payload: terminalRun,
  }),
});

function containsTerminalRun(value: unknown, handle: CodingExecutionHandle): boolean {
  const update = runUpdate.safeParse(value);
  if (update.success) {
    const { event } = update.data;
    return (
      event.threadId === handle.sessionId &&
      event.runId === handle.runId &&
      event.payload.id === handle.runId
    );
  }
  const snapshot = threadSnapshot.safeParse(value);
  return (
    snapshot.success &&
    snapshot.data.projection.thread.id === handle.sessionId &&
    snapshot.data.projection.runs.some(
      (row) => terminalRun.safeParse(row).data?.id === handle.runId,
    )
  );
}

type T3NativeConnection = {
  endpoint: string;
  /** An environment session scoped to orchestration:read. MCP grants cannot open this socket. */
  accessToken: string;
  allowPrivateEndpoint?: boolean;
};

async function nativeRead(
  connection: T3NativeConnection,
  method: "orchestration.subscribeThread" | "pullRequests.summary" | "pullRequests.checks",
  payload: Record<string, unknown>,
  signal: AbortSignal,
  until?: (value: unknown) => boolean,
): Promise<unknown> {
  const policy = { allowPrivateEndpoint: connection.allowPrivateEndpoint };
  const endpoint = await withAbort(
    assertSafeRemoteUrl(connection.endpoint, undefined, policy),
    signal,
  );
  const socketUrl = new URL("/ws", endpoint.origin);
  socketUrl.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  socketUrl.searchParams.set("orchestrationProtocol", "2");
  const dispatcher = new Agent({ connect: { lookup: createSafeLookup(undefined, policy) } });
  try {
    const socket = new WebSocket(socketUrl.href, {
      headers: { Authorization: `Bearer ${connection.accessToken}` },
      dispatcher,
    });
    try {
      return await withAbort(
        new Promise<unknown>((resolve, reject) => {
          const disconnected = () => reject(new Error("The execution event stream disconnected."));
          socket.addEventListener("error", disconnected, { once: true });
          socket.addEventListener("close", disconnected, { once: true });
          socket.addEventListener(
            "open",
            () => {
              socket.send(
                JSON.stringify({
                  _tag: "Request",
                  id: "1",
                  tag: method,
                  payload,
                  headers: [],
                }),
              );
            },
            { once: true },
          );
          socket.addEventListener("message", (event) => {
            if (typeof event.data !== "string" || Buffer.byteLength(event.data) > 4_000_000) {
              reject(new Error("The execution event stream sent an invalid frame."));
              return;
            }
            let frame: unknown;
            try {
              frame = JSON.parse(event.data);
            } catch {
              reject(new Error("The execution event stream sent an invalid frame."));
              return;
            }
            const chunk = eventChunk.safeParse(frame);
            if (chunk.success) {
              socket.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
              if (until && chunk.data.values.some(until)) resolve(true);
              return;
            }
            const exit = rpcExit.safeParse(frame);
            if (exit.success) {
              if (!until && exit.data.exit._tag === "Success") resolve(exit.data.exit.value);
              else disconnected();
            }
          });
        }),
        signal,
      );
    } finally {
      socket.close();
    }
  } finally {
    await dispatcher.destroy().catch(() => undefined);
  }
}

/** One native subscription followed by an authoritative structured-result read in the adapter. */
export async function observeT3TerminalRun(
  connection: T3NativeConnection,
  handle: CodingExecutionHandle,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = AbortSignal.timeout(25_000);
  try {
    return (
      (await nativeRead(
        connection,
        "orchestration.subscribeThread",
        {
          threadId: handle.sessionId,
          acceptBoundedSnapshot: true,
          acceptDeferredWork: true,
          acceptCompactTurnItems: true,
        },
        combineSignals(signal, deadline),
        (value) => containsTerminalRun(value, handle),
      )) === true
    );
  } catch (error) {
    if (deadline.aborted && !signal.aborted) return false;
    throw error;
  }
}

const prSummary = z.object({
  url: z.string(),
  baseBranch: z.string(),
  headSha: z.string().optional(),
});
const prChecks = z.object({
  checks: z.array(
    z.object({
      status: z.string(),
      url: z.string().nullish(),
      placeholder: z.boolean().optional(),
    }),
  ),
  workflowApprovalsRequired: z.number().optional(),
});

export async function readT3PullRequestCi(
  connection: T3NativeConnection,
  project: { projectId: string; host: string; repository: string },
  pullRequest: { url: string; baseBranch: string; head: string },
  signal: AbortSignal,
) {
  const url = URL.parse(pullRequest.url);
  const match = url?.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.host.toLowerCase() !== project.host.toLowerCase() ||
    !match ||
    match[1]?.toLowerCase() !== project.repository.toLowerCase()
  )
    return "unverified";

  const number = Number(match[2]);
  if (!Number.isSafeInteger(number) || number < 1) return "unverified";
  const ref = { ...project, number, allowStale: false };
  const deadline = combineSignals(signal, AbortSignal.timeout(12_000));
  const headMatches = async () => {
    const summary = prSummary.parse(
      await nativeRead(connection, "pullRequests.summary", ref, deadline),
    );
    return (
      summary.url === pullRequest.url &&
      summary.baseBranch === pullRequest.baseBranch &&
      summary.headSha === pullRequest.head
    );
  };
  if (!(await headMatches())) return "unverified";
  const checks = prChecks.safeParse(
    await nativeRead(connection, "pullRequests.checks", ref, deadline),
  );
  if (!checks.success || !(await headMatches())) return "unverified";
  if ((checks.data.workflowApprovalsRequired ?? 0) > 0) return "pending";
  if (!checks.data.checks.length) return "not_run";
  if (checks.data.checks.some((check) => check.placeholder)) return "unverified";

  const workflowPath = `/${project.repository.toLowerCase()}/actions/runs/`;
  const statuses = checks.data.checks
    .filter((check) => {
      const details = check.url ? URL.parse(check.url) : null;
      return (
        details?.origin === url.origin &&
        details.pathname.toLowerCase().startsWith(workflowPath) &&
        /^\d+(?:\/job\/\d+)?\/?$/.test(details.pathname.slice(workflowPath.length))
      );
    })
    .map(({ status }) => status);
  if (!statuses.length) return "unverified";
  if (statuses.some((status) => ["failure", "cancelled"].includes(status))) return "failed";
  if (statuses.some((status) => ["pending", "action-required"].includes(status))) return "pending";
  if (statuses.every((status) => status === "skipped")) return "skipped";
  if (
    statuses.includes("success") &&
    statuses.every((status) => ["success", "skipped", "neutral"].includes(status))
  ) {
    return "passed";
  }
  return "unverified";
}
