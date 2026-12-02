import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type {
  AdapterContext,
  CloudAgentLaunchRequest,
  CloudAgentProvider,
} from "@rakazo/adapter-kit";
import { CloudAgentRequestRejected } from "@rakazo/adapter-kit";
import { isLocalMcpHost } from "@rakazo/contracts";
import { z } from "zod";
import type { CodingExecutionMachineStatus } from "./coding-execution-provider.js";
import { readCodingExecutionResult } from "./coding-execution-result.js";
import { McpSession } from "./mcp-transport.js";
import { createT3CodingExecution, T3ExecutionSelectionMismatch } from "./t3-coding-execution.js";
import {
  observeT3TerminalRun,
  readT3PullRequestCi,
  t3PullRequestReference,
} from "./t3-run-events.js";
import { withAbort } from "./web-ssrf.js";

const id = z.string().trim().min(1).max(160);
const path = z.string().min(1).max(2048);
const operationGrantSchema = z.object({ endpoint: z.string().url(), access_token: z.string() });
const profileSchema = z.strictObject({
  spaceId: id,
  userId: id,
  botIds: z.array(id).min(1).max(50),
  machines: z
    .array(
      z
        .strictObject({
          id,
          label: z.string().trim().min(1).max(80),
          endpoint: z.string().url().max(2048),
          operationTokenFile: path,
          eventTokenFile: path.optional(),
          waitFallbackReason: z.string().trim().min(1).max(320).optional(),
          statusProbe: z
            .strictObject({
              providerId: id,
              modelId: id,
              effort: id.optional(),
            })
            .optional(),
          projects: z
            .array(
              z.strictObject({
                id,
                label: z.string().trim().min(1).max(160),
                forge: z
                  .strictObject({
                    host: z.string().trim().min(1).max(200),
                    repository: z
                      .string()
                      .trim()
                      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
                  })
                  .optional(),
              }),
            )
            .max(30),
        })
        .refine((row) => Boolean(row.eventTokenFile) !== Boolean(row.waitFallbackReason)),
    )
    .min(1)
    .max(8),
  modelNotes: z
    .array(
      z.strictObject({
        modelId: id,
        note: z.string().trim().min(1).max(280),
        allowedEfforts: z.array(id).min(1).max(8).optional(),
      }),
    )
    .max(40)
    .default([]),
});
type Profile = z.infer<typeof profileSchema>;
type Machine = Profile["machines"][number];
const PROBE_CACHE_MS = 10 * 60_000;
type StatusSample = CodingExecutionMachineStatus & { measuredAt: string };

const handleSchema = z.strictObject({
  machineId: id,
  sessionId: z.string().min(1).max(512),
  runId: z.string().min(1).max(512),
  title: z.string().max(240),
  projectId: id,
  baseBranch: id,
  openPr: z.boolean(),
  detailUrl: z.string().url().max(2048).optional(),
});

function readPrivateFile(filename: string, maxBytes: number) {
  const descriptor = openSync(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size > maxBytes)
      throw new Error(
        "An execution credential or configuration file has invalid permissions or size.",
      );
    const value = readFileSync(descriptor, "utf8");
    if (Buffer.byteLength(value) > maxBytes)
      throw new Error("An execution file exceeds its size limit.");
    return value;
  } finally {
    closeSync(descriptor);
  }
}

function token(filename: string, endpoint?: string) {
  let value: string;
  try {
    value = readPrivateFile(filename, 16_000).trim();
  } catch {
    throw new Error("An execution authorization could not be read.");
  }
  if (value.startsWith("{")) {
    try {
      const grant = operationGrantSchema.parse(JSON.parse(value));
      if (!endpoint || new URL(grant.endpoint).href !== new URL(endpoint).href) throw new Error();
      value = grant.access_token.trim();
    } catch {
      throw new Error("An execution authorization is invalid.");
    }
  }
  if (!value || /\s/.test(value)) throw new Error("An execution authorization is invalid.");
  return value;
}

function tokenSource(filename: string, endpoint?: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const fingerprint = digest(token(filename, endpoint));
  return {
    fingerprint,
    read() {
      const value = token(filename, endpoint);
      if (digest(value) !== fingerprint) {
        throw new Error("Execution authorization changed. Reload the configuration.");
      }
      return value;
    },
  };
}

function loadProfile(filename: string): Profile {
  try {
    const result = profileSchema.parse(JSON.parse(readPrivateFile(filename, 128_000)));
    if (new Set(result.machines.map((machine) => machine.id)).size !== result.machines.length) {
      throw new Error("Machine IDs must be unique");
    }
    if (
      new Set(result.modelNotes.map(({ modelId }) => modelId)).size !== result.modelNotes.length
    ) {
      throw new Error("Model notes must be unique");
    }
    for (const machine of result.machines) {
      const endpoint = new URL(machine.endpoint);
      if (
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        !(
          endpoint.protocol === "https:" ||
          (endpoint.protocol === "http:" && isLocalMcpHost(endpoint.hostname))
        )
      ) {
        throw new Error("Invalid execution endpoint");
      }
      if (new Set(machine.projects.map(({ id }) => id)).size !== machine.projects.length) {
        throw new Error("Project IDs must be unique within a machine");
      }
    }
    return result;
  } catch {
    throw new Error("The coding execution configuration is invalid.");
  }
}

function mcpCall(machine: Machine, operationToken: () => string, allowPrivateEndpoint: boolean) {
  return async (name: string, args: Record<string, unknown>, signal: AbortSignal) => {
    // Each machine grants access directly. A linked environment ID cannot redirect a call.
    const { environmentId: _environmentId, ...localArgs } = args;
    const session = new McpSession();
    try {
      const endpoint = new URL(machine.endpoint);
      const loopback = isLocalMcpHost(endpoint.hostname);
      await session.connectRemote({
        url: endpoint,
        signal,
        urlPolicy: {
          allowPrivateEndpoint,
          allowHttpLocalhost: loopback,
          allowLocalHttpCredentials: loopback,
        },
        headerPolicy: { headers: { Authorization: `Bearer ${operationToken()}` } },
      });
      const result = await session.callTool(name, localArgs, { signal });
      const value =
        result.structuredContent ??
        JSON.parse(result.content.find((part) => part.type === "text")?.text ?? "null");
      if (result.isError || !value || typeof value !== "object" || "error" in value)
        throw new Error("The execution provider declined the request.");
      return value;
    } finally {
      await session.close();
    }
  };
}

function packHandle(handle: z.infer<typeof handleSchema>) {
  return Buffer.from(JSON.stringify(handle)).toString("base64url");
}

function unpackHandle(id: string) {
  return handleSchema.parse(JSON.parse(Buffer.from(id, "base64url").toString("utf8")));
}

export function createT3CloudAgentConnection(filename: string, allowPrivateEndpoint: boolean) {
  const profile = loadProfile(filename);
  const modelNotes = new Map(profile.modelNotes.map((note) => [note.modelId, note]));
  const effortAllowed = ({ modelId, effort }: { modelId: string; effort?: string }) => {
    const limits = modelNotes.get(modelId)?.allowedEfforts;
    return !limits || Boolean(effort && limits.includes(effort));
  };
  const machines = new Map(
    profile.machines.map((machine) => {
      const operationToken = tokenSource(machine.operationTokenFile, machine.endpoint);
      const eventToken = machine.eventTokenFile ? tokenSource(machine.eventTokenFile) : undefined;
      const call = mcpCall(machine, operationToken.read, allowPrivateEndpoint);
      const nativeConnection = eventToken
        ? () => ({
            endpoint: machine.endpoint,
            allowPrivateEndpoint,
            accessToken: eventToken.read(),
          })
        : undefined;
      const execution = createT3CodingExecution({
        call,
        observeTerminalRun: nativeConnection
          ? (handle, signal) => observeT3TerminalRun(nativeConnection(), handle, signal)
          : undefined,
      });
      const probe = machine.statusProbe;
      let sample: { interval: number; result: Promise<StatusSample | null> } | undefined;
      function status(signal: AbortSignal) {
        if (!probe || !effortAllowed(probe)) return Promise.resolve(null);
        const interval = Math.floor(Date.now() / PROBE_CACHE_MS);
        if (sample?.interval === interval) return withAbort(sample.result, signal);
        const requestId = `machine-status:${interval}`;
        const result = execution
          .probeMachine(machine.id, probe, requestId, AbortSignal.timeout(18_000))
          .then(
            (metrics) => (metrics ? { ...metrics, measuredAt: new Date().toISOString() } : null),
            async (error: unknown) => {
              if (error instanceof T3ExecutionSelectionMismatch) {
                await call(
                  "t3_thread_interrupt",
                  { threadId: error.handle.sessionId, runId: error.handle.runId },
                  AbortSignal.timeout(4_000),
                ).catch(() => undefined);
              }
              return null;
            },
          );
        sample = { interval, result };
        void result.then((value) => {
          if (!value && sample?.result === result) sample = undefined;
        });
        return withAbort(result, signal);
      }
      return [
        machine.id,
        {
          machine,
          call,
          nativeConnection,
          fingerprint: operationToken.fingerprint,
          execution,
          status,
        },
      ];
    }),
  );
  const authorize = (context: Pick<AdapterContext, "spaceId" | "userId" | "botId">) =>
    context.spaceId === profile.spaceId &&
    context.userId === profile.userId &&
    Boolean(context.botId && profile.botIds.includes(context.botId));

  const provider: CloudAgentProvider = {
    describe: () => ({
      id: "t3",
      adapterVersion: "1",
      contractVersion: "1",
      capabilities: { launch: true, reply: false, cancel: true },
    }),
    async launch(request: CloudAgentLaunchRequest, context) {
      const selection = request.execution;
      const target = selection && machines.get(selection.machineId);
      if (!selection || !target || !authorize(context)) throw new CloudAgentRequestRejected();
      const project = target.machine.projects.find((project) => project.id === selection.projectId);
      if (!project || (request.openPr && !project.forge)) {
        throw new CloudAgentRequestRejected();
      }
      if (!effortAllowed(selection)) {
        throw new CloudAgentRequestRejected();
      }
      let status: "running" | "failed" = "running";
      const handle = await target.execution
        .launch(
          {
            requestId: request.idempotencyKey,
            replay: request.replay,
            machineId: selection.machineId,
            projectId: selection.projectId,
            selection,
            title: selection.title,
            task: request.prompt,
            criteria: selection.criteria,
            baseRef: selection.baseBranch,
            openPr: request.openPr,
          },
          context.signal,
        )
        .catch(async (error: unknown) => {
          if (!(error instanceof T3ExecutionSelectionMismatch)) throw error;
          // This handle belongs to the rejected launch. Never fall back to a different model.
          await target.call(
            "t3_thread_interrupt",
            { threadId: error.handle.sessionId, runId: error.handle.runId },
            context.signal,
          );
          status = "failed";
          return error.handle;
        });
      return {
        id: packHandle({
          ...handle,
          title: selection.title,
          projectId: selection.projectId,
          baseBranch: selection.baseBranch,
          openPr: request.openPr === true,
        }),
        title: selection.title,
        url: handle.detailUrl ?? "",
        latestRunId: handle.runId,
        status,
      };
    },
    async get(id, context, runId) {
      const handle = unpackHandle(id);
      const target = machines.get(handle.machineId);
      if (!authorize(context) || !target || (runId && handle.runId !== runId)) {
        throw new CloudAgentRequestRejected();
      }
      const result = await target.execution.wait(handle, context.signal);
      let executionOutput = result.state === "completed" ? result.output : undefined;
      if (
        executionOutput &&
        typeof executionOutput === "object" &&
        "pullRequest" in executionOutput
      ) {
        const { pullRequest } = readCodingExecutionResult([], executionOutput);
        const forge = target.machine.projects.find(
          (project) => project.id === handle.projectId,
        )?.forge;
        const { pullRequest: _providerPullRequest, ...verdict } = executionOutput;
        executionOutput = verdict;
        if (
          handle.openPr &&
          pullRequest &&
          forge &&
          pullRequest.baseBranch === handle.baseBranch &&
          t3PullRequestReference(pullRequest.url, forge)
        ) {
          const ci = target.nativeConnection
            ? await readT3PullRequestCi(
                target.nativeConnection(),
                { projectId: handle.projectId, ...forge },
                pullRequest,
                context.signal,
              ).catch(() => "unverified" as const)
            : "unverified";
          executionOutput = { ...verdict, pullRequest: { ...pullRequest, ci } };
        }
      }
      return {
        id,
        title: handle.title,
        latestRunId: handle.runId,
        url: handle.detailUrl ?? "",
        status:
          result.state === "pending"
            ? "running"
            : result.state === "completed"
              ? "finished"
              : result.state,
        executionOutput,
      };
    },
    async observeRunSuccessor() {
      return null;
    },
    async reply() {
      throw new CloudAgentRequestRejected();
    },
    async cancel(id, context, runId) {
      const handle = unpackHandle(id);
      const target = machines.get(handle.machineId);
      if (!authorize(context) || !target || (runId && handle.runId !== runId)) {
        throw new CloudAgentRequestRejected();
      }
      await target.call(
        "t3_thread_interrupt",
        { threadId: handle.sessionId, runId: handle.runId },
        context.signal,
      );
      return provider.get(id, context, handle.runId);
    },
  };
  return {
    provider,
    spaceId: profile.spaceId,
    key: `t3:${createHash("sha256")
      .update(
        JSON.stringify([
          profile.spaceId,
          profile.userId,
          [...machines.values()].map(({ machine, fingerprint }) => [
            machine.id,
            machine.endpoint,
            fingerprint,
          ]),
        ]),
      )
      .digest("hex")}`,
    coding: {
      authorize,
      async targets(search: string | undefined, signal: AbortSignal) {
        return Promise.all(
          [...machines.values()].map(async ({ machine, execution, status }) => {
            const modelList = await execution.models(machine.id, search, signal).catch(() => null);
            const machineStatus = modelList === null ? null : await status(signal);
            return {
              id: machine.id,
              label: machine.label,
              state: modelList === null ? "unreachable" : "online",
              machineStatus,
              projects: machine.projects,
              models: (modelList ?? []).slice(0, 20).map((model) => {
                const note = modelNotes.get(model.modelId);
                const effortLevels = model.effortLevels.filter(
                  (effort) => !note?.allowedEfforts || note.allowedEfforts.includes(effort),
                );
                return {
                  ...model,
                  ...(note && { note: note.note }),
                  effortLevels,
                  defaultEffort:
                    model.defaultEffort && effortLevels.includes(model.defaultEffort)
                      ? model.defaultEffort
                      : undefined,
                };
              }),
            };
          }),
        );
      },
    },
  };
}
