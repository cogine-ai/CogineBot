import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createT3CloudAgentConnection } from "./t3-cloud-agent.js";

const endpoint = "https://coding.example.test/mcp";
const directories: string[] = [];

function profile(operation: string) {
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
          eventTokenFile,
          projects: [],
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
