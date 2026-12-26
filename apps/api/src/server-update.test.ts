import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updaterSnapshot, validateUpdateRequest } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyServerUpdate,
  assertNoGitApplyPath,
  checkServerUpdate,
  isUpdaterConfigured,
  MAX_UPDATER_RESPONSE_BYTES,
  readServerUpdateStatus,
  type UpdaterProxyConfig,
  UpdaterProxyError,
} from "./server-update.js";

const TOKEN = "fake-review-updater-token-000000000000";
const URL = "http://updater:7092";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("server update install kind", () => {
  async function tempRoot(withGit: boolean) {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-update-"));
    roots.push(root);
    if (withGit) await mkdir(path.join(root, ".git"));
    return root;
  }

  it("detects a source checkout when the sidecar is not wired", async () => {
    const root = await tempRoot(true);
    const status = await readServerUpdateStatus({
      url: null,
      token: null,
      gitSha: "abc",
      checkoutRoot: root,
      fetch: vi.fn(),
    });
    expect(status.installKind).toBe("source");
    expect(status.supported).toBe(false);
    expect(status.manualCommands.some((line) => line.includes("git pull"))).toBe(true);
    const migrate = status.manualCommands.indexOf("pnpm run db:migrate");
    expect(migrate).toBeGreaterThan(0);
    expect(status.manualCommands[migrate - 1]).toMatch(/Stop the API and worker/);
    expect(status.manualCommands[migrate + 1]).toMatch(/Restart the API and worker/);
  });

  it("detects compose-without-sidecar when the updater URL is set but unreachable", async () => {
    const root = await tempRoot(false);
    const status = await readServerUpdateStatus({
      url: URL,
      token: TOKEN,
      gitSha: "abc",
      imageTag: "sha-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      checkoutRoot: root,
      fetch: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    expect(status.installKind).toBe("compose");
    expect(status.supported).toBe(false);
    expect(status.manualCommands).toHaveLength(6);
    expect(status.manualCommands[0]).toBe("bash infra/compose/prepare-runtime-env.sh .env");
    expect(status.manualCommands[1]).toMatch(/docker compose .*pull api worker web migrate$/);
    expect(status.manualCommands[2]).toMatch(/stop --timeout 120 api worker web$/);
    expect(status.manualCommands[3]).toMatch(/--no-deps .*--exit-code-from migrate migrate$/);
    expect(status.manualCommands[4]).toMatch(/--no-deps .*db:row-security verify$/);
    expect(status.manualCommands[5]).toMatch(
      /up -d --wait --no-deps --no-build --pull never api worker web$/,
    );
  });

  it("shows rebuild commands for a compose install on the local image tag", async () => {
    const root = await tempRoot(false);
    const status = await readServerUpdateStatus({
      url: URL,
      token: TOKEN,
      gitSha: "abc",
      imageTag: "local",
      checkoutRoot: root,
      fetch: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    expect(status.installKind).toBe("compose");
    expect(status.manualCommands).toHaveLength(7);
    expect(status.manualCommands[0]).toBe("git pull");
    expect(status.manualCommands[1]).toBe("bash infra/compose/prepare-runtime-env.sh .env");
    expect(status.manualCommands[2]).toMatch(/build --with-dependencies api worker web migrate$/);
    expect(status.manualCommands[3]).toMatch(/stop --timeout 120 api worker web$/);
    expect(status.manualCommands[4]).toMatch(/--no-deps .*--exit-code-from migrate migrate$/);
    expect(status.manualCommands[5]).toMatch(/--no-deps .*db:row-security verify$/);
    expect(status.manualCommands[6]).toMatch(
      /up -d --wait --no-deps --no-build --pull never api worker web$/,
    );
    expect(status.manualCommands.some((line) => /\bpull api worker web\b/.test(line))).toBe(false);
  });

  it("detects sidecar when health and authenticated state succeed", async () => {
    const root = await tempRoot(false);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (href.endsWith("/state")) {
        return new Response(
          JSON.stringify({
            image: "ghcr.io/cogine-ai/coginebot/app",
            currentTag: "sha-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            previousTag: "sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            running: false,
            checkout: {
              present: true,
              commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              branch: "main",
              remoteUrl: "https://github.com/cogine-ai/CogineBot",
              dirty: false,
              dirtyPaths: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("missing", { status: 404 });
    });
    const status = await readServerUpdateStatus({
      url: URL,
      token: TOKEN,
      gitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      checkoutRoot: root,
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(status.installKind).toBe("sidecar");
    expect(status.supported).toBe(true);
    expect(status.canRollback).toBe(true);
    expect(status.manualCommands).toEqual([]);
    expect(status.imageTag).toMatch(/^sha-/);
    expect(status.lastRun).toBeNull();
  });

  it("surfaces a finished sidecar lastRun for recreate confirmation", async () => {
    const root = await tempRoot(false);
    const lastRun = {
      startedAt: "2026-08-27T21:00:00.000Z",
      finishedAt: "2026-08-27T21:01:00.000Z",
      ok: false,
      fromCommit: null,
      toCommit: null,
      fromTag: "sha-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      toTag: "sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      strategy: "pull",
      repoUrl: "https://github.com/cogine-ai/CogineBot",
      branch: "main",
      restart: "not-required",
      restartAdvice: "Recreate failed; prior image restored, env pin not restored.",
      error: "Recreate the stack failed.",
      steps: [],
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (href.endsWith("/state")) {
        return new Response(
          JSON.stringify({
            image: "ghcr.io/cogine-ai/coginebot/app",
            currentTag: "sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            previousTag: "sha-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            running: false,
            lastRun,
            checkout: {
              present: true,
              commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              branch: "main",
              remoteUrl: "https://github.com/cogine-ai/CogineBot",
              dirty: false,
              dirtyPaths: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("missing", { status: 404 });
    });
    const status = await readServerUpdateStatus({
      url: URL,
      token: TOKEN,
      gitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      checkoutRoot: root,
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(status.lastRun).toMatchObject({
      ok: false,
      fromTag: "sha-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      toTag: "sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      error: "Recreate the stack failed.",
    });
  });
});

describe("sidecar proxy auth and no-git-apply", () => {
  it("requires both URL and token before claiming the sidecar is configured", () => {
    expect(isUpdaterConfigured({ url: URL, token: null, gitSha: undefined })).toBe(false);
    expect(isUpdaterConfigured({ url: null, token: TOKEN, gitSha: undefined })).toBe(false);
    expect(isUpdaterConfigured({ url: URL, token: TOKEN, gitSha: undefined })).toBe(true);
  });

  it("forwards the installed source in a form accepted by both sidecar routes", async () => {
    const source = { repoUrl: "https://example.test/team/fork", branch: "release/mobile" };
    const accepted: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new globalThis.URL(String(input)).pathname;
      if (path === "/health") return Response.json({ ok: true });
      if (path === "/state")
        return Response.json({
          running: false,
          checkout: { remoteUrl: source.repoUrl, branch: source.branch },
        });
      const parsed = validateUpdateRequest(JSON.parse(String(init?.body)));
      if ("error" in parsed) return Response.json(parsed, { status: 400 });
      expect(parsed.request).toEqual({ ...source, official: false });
      accepted.push(path);
      return Response.json(path === "/plan" ? { upToDate: false } : { ok: true });
    };
    const config = { url: URL, token: TOKEN, gitSha: undefined, fetch: fetchImpl };
    const installed = updaterSnapshot(await readServerUpdateStatus(config));
    expect(installed).not.toBeNull();
    if (!installed) return;
    expect((await checkServerUpdate(config, installed.source)).status).toBe("available");
    expect((await applyServerUpdate(config, installed.source)).ok).toBe(true);
    expect(accepted).toEqual(["/plan", "/apply"]);
  });

  it("sends the bearer token to the sidecar and never returns it", async () => {
    const authHeaders: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      if (authorization) authHeaders.push(authorization);
      if (href.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (href.endsWith("/state")) {
        return new Response(JSON.stringify({ running: false, currentTag: "local" }), {
          status: 200,
        });
      }
      if (href.endsWith("/plan")) {
        return new Response(
          JSON.stringify({
            upToDate: false,
            targetCommit: "cccccccccccccccccccccccccccccccccccccccc",
            targetTag: "sha-cccccccccccccccccccccccccccccccccccccccc",
            checkout: { commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dirty: false },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    });
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-proxy-"));
    roots.push(root);
    const config: UpdaterProxyConfig = {
      url: URL,
      token: TOKEN,
      gitSha: undefined,
      checkoutRoot: root,
      fetch: fetchImpl as unknown as typeof fetch,
    };
    const check = await checkServerUpdate(config);
    expect(check.status).toBe("available");
    expect(authHeaders).toContain(`Bearer ${TOKEN}`);
    expect(JSON.stringify(check)).not.toContain(TOKEN);
  });

  it("rejects check/apply when the sidecar is off (no git apply path)", async () => {
    const config: UpdaterProxyConfig = {
      url: null,
      token: null,
      gitSha: undefined,
      fetch: vi.fn(),
    };
    await expect(checkServerUpdate(config)).rejects.toBeInstanceOf(UpdaterProxyError);
    await expect(applyServerUpdate(config)).rejects.toMatchObject({
      message: expect.stringMatching(/sidecar/i),
    });
    expect(assertNoGitApplyPath).toBeTypeOf("function");
    expect(() => assertNoGitApplyPath("source")).toThrow(/cannot apply/);
    expect(() => assertNoGitApplyPath("compose")).toThrow(/cannot apply/);
    expect(() => assertNoGitApplyPath("sidecar")).not.toThrow();
  });

  it("maps a 401 from the sidecar without exposing the token", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    });
    const config: UpdaterProxyConfig = {
      url: URL,
      token: TOKEN,
      gitSha: undefined,
      fetch: fetchImpl as unknown as typeof fetch,
    };
    await expect(applyServerUpdate(config)).rejects.toMatchObject({
      message: expect.stringMatching(/credential|reachable|sidecar/i),
    });
    await expect(applyServerUpdate(config)).rejects.not.toMatchObject({
      message: expect.stringContaining(TOKEN),
    });
  });

  it("rejects an oversized declared sidecar response without waiting for cancellation", async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/health")) return Response.json({ ok: true });
      if (href.endsWith("/state")) return Response.json({ running: false });
      return new Response(new ReadableStream({ cancel }), {
        status: 200,
        headers: { "content-length": String(MAX_UPDATER_RESPONSE_BYTES + 1) },
      });
    });

    await expect(
      applyServerUpdate({
        url: URL,
        token: TOKEN,
        gitSha: undefined,
        fetch: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      message: "The updater sidecar response is too large.",
      status: 502,
    });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("rejects a streamed sidecar response once it crosses the byte limit", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/health")) return Response.json({ ok: true });
      if (href.endsWith("/state")) return Response.json({ running: false });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_UPDATER_RESPONSE_BYTES + 1));
          },
        }),
        { status: 200 },
      );
    });

    await expect(
      applyServerUpdate({
        url: URL,
        token: TOKEN,
        gitSha: undefined,
        fetch: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      message: "The updater sidecar response is too large.",
      status: 502,
    });
  });
});
