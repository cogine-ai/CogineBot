import { once } from "node:events";
import { createServer } from "node:http";
import { streamSimple } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reliableModelStream } from "./pi-runtime.js";

afterEach(() => vi.unstubAllEnvs());

describe("Bedrock explicit retry budget", () => {
  it.each([
    { maxRetries: 0, attempts: 1, runtime: true },
    { maxRetries: 0, attempts: 1, runtime: false },
    { maxRetries: 1, attempts: 2, runtime: false },
    { maxRetries: undefined, attempts: 3, runtime: false },
  ])(
    "uses $attempts SDK attempts for a retry budget of $maxRetries (runtime: $runtime)",
    async ({ maxRetries, attempts, runtime }) => {
      vi.stubEnv("AWS_MAX_ATTEMPTS", "3");
      for (const key of [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
      ])
        vi.stubEnv(key, "");
      let requests = 0;
      const headers: string[] = [];
      const server = createServer((request, response) => {
        requests += 1;
        headers.push(String(request.headers["amz-sdk-request"] ?? ""));
        request.resume();
        response.writeHead(503, {
          "content-type": "application/json",
          "x-amzn-errortype": "ServiceUnavailableException",
        });
        response.end(JSON.stringify({ message: "Fixture unavailable" }));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture server missing");
      try {
        const events = [];
        const model: Parameters<typeof streamSimple>[0] = {
          id: "fixture-model",
          name: "Fixture",
          api: "bedrock-converse-stream",
          provider: "amazon-bedrock",
          baseUrl: `http://127.0.0.1:${address.port}`,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 32,
        };
        const context = normalizeContext({
          messages: [{ role: "user", content: "Fixture", timestamp: Date.now() }],
        });
        const options = {
          apiKey: "fixture-only",
          maxRetries,
          maxTokens: 32,
          signal: AbortSignal.timeout(10_000),
          env: {
            AWS_BEDROCK_SKIP_AUTH: "1",
            AWS_BEDROCK_FORCE_HTTP1: "1",
            AWS_REGION: "us-east-1",
          },
        };
        const stream = runtime
          ? reliableModelStream(builtinModels(), model, context, options, undefined)
          : streamSimple(model, context, options);
        for await (const event of stream) events.push(event);
        expect(events.at(-1)?.type).toBe("error");
        const last = events.at(-1);
        expect(requests, last?.type === "error" ? last.error.errorMessage : undefined).toBe(
          attempts,
        );
        expect(headers).toEqual(
          Array.from({ length: attempts }, (_, index) => `attempt=${index + 1}; max=${attempts}`),
        );
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
