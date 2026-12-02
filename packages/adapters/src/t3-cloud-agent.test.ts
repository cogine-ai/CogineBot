import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createT3CloudAgentConnection } from "./t3-cloud-agent.js";
import type * as T3CodingExecution from "./t3-coding-execution.js";

const wire = vi.hoisted(() => ({ wait: vi.fn() }));
vi.mock("./t3-coding-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof T3CodingExecution>()),
  createT3CodingExecution: () => ({
    launch: async () => ({ machineId: "device", sessionId: "thread", runId: "run" }),
    wait: wire.wait,
  }),
}));

const endpoint = "https://coding.example.test/mcp";
const directories: string[] = [];

function profile(operation: string, fallback = false) {
  const directory = mkdtempSync(join(tmpdir(), "t3-connection-"));
  directories.push(directory);
  const operationTokenFile = join(directory, "operation");
  const eventTokenFile = join(directory, "events");
  const filename = join(directory, "profile.json");
  writeFileSync(operationTokenFile, operation, { mode: 0o600 });
  writeFileSync(eventTokenFile, "test-events-token", { mode: 0o600 });
  writeFileSync(
    filename,
    JSON.stringify({
      spaceId: "space",
      userId: "owner",
      botIds: ["coding-bot"],
      machines: [
        {
          id: "device",
          label: "Device",
          endpoint,
          operationTokenFile,
          ...(fallback ? { waitFallbackReason: "Test fixture" } : { eventTokenFile }),
          projects: [
            {
              id: "docs",
              label: "Docs",
              forge: { host: "github.com", repository: "example/docs" },
            },
          ],
        },
      ],
    }),
    { mode: 0o600 },
  );
  return filename;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("T3 operation credentials", () => {
  it("reuses the owner's endpoint-bound MCP authorization file", () => {
    const oauthFile = profile(
      JSON.stringify({ endpoint, access_token: "test-access", refresh_token: "test-refresh" }),
    );
    const rawFile = profile("test-access");
    expect(createT3CloudAgentConnection(oauthFile, false).key).toBe(
      createT3CloudAgentConnection(rawFile, false).key,
    );
  });

  it("rejects an OAuth credential issued for a different endpoint", () => {
    const filename = profile(
      JSON.stringify({ endpoint: "https://other.example.test/mcp", access_token: "test-access" }),
    );
    expect(() => createT3CloudAgentConnection(filename, false)).toThrow("authorization is invalid");
  });
});

it("keeps the PR link bound to the configured repository even without native CI", async () => {
  const { provider } = createT3CloudAgentConnection(profile("test-access", true), false);
  const context = {
    spaceId: "space",
    userId: "owner",
    botId: "coding-bot",
    operationId: "op",
    traceId: "trace",
    signal: new AbortController().signal,
  };
  const snapshot = await provider.launch(
    {
      idempotencyKey: "dispatch",
      prompt: "Edit the docs",
      openPr: true,
      execution: {
        machineId: "device",
        projectId: "docs",
        title: "Docs",
        providerId: "provider",
        modelId: "model",
        reason: "Available",
        criteria: ["Docs pass"],
        baseBranch: "main",
      },
    },
    context,
  );
  const output = (repository: string) => ({
    state: "completed",
    output: {
      acceptance: [],
      unresolved: [],
      evidence: "",
      pullRequest: {
        url: `https://github.com/example/${repository}/pull/1`,
        baseBranch: "main",
        head: "a".repeat(40),
        ci: "passed",
      },
    },
  });
  wire.wait.mockResolvedValueOnce(output("other")).mockResolvedValueOnce(output("docs"));
  expect((await provider.get(snapshot.id, context, "run")).executionOutput).not.toHaveProperty(
    "pullRequest",
  );
  expect((await provider.get(snapshot.id, context, "run")).executionOutput).toHaveProperty(
    "pullRequest.ci",
    "unverified",
  );
});
