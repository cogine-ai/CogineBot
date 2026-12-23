import type {
  AdapterContext,
  AdapterDescriptor,
  MessagingInboundEvent,
  MessagingPlatformDescriptor,
  MessagingSendRequest,
  MessagingSendResult,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import {
  ChatSdkMessagingSurface,
  type MessagingPlatform,
  MessagingSendError,
} from "./chat-sdk-surface.js";
import type { LarkMessagingSettings } from "./lark-messaging-settings.js";

const LARK_RECOVERY_INTERVAL_MS = 30_000;

function isLarkThreadId(threadId: string): boolean {
  return threadId.startsWith("lark:");
}

/**
 * Hot-reloadable MessagingSurface that keeps static env-configured platforms in
 * a stable surface (never torn down when Lark changes) while managing Feishu /
 * Lark in its own isolated surface backed by encrypted DB settings + env fallback.
 *
 * - In the API process (`pollInboundMessages: true`), `reload()` cleanly shuts
 *   down the previous Lark surface (releasing any old WebSocket connection) and
 *   starts the new Lark surface without restarting the server or interrupting
 *   other messaging platforms. An unref'd recovery timer periodically retries
 *   failed connections and picks up settings changes saved by other replicas.
 * - In the worker process (`pollInboundMessages: false`), outbound Lark calls
 *   check the stored ciphertext and coalesce concurrent reloads inside a single
 *   serialized queue so newly saved or updated credentials take effect without
 *   restarting the worker or tearing down in-flight sends.
 */
export class DynamicMessagingSurface implements MessagingSurface {
  private readonly staticSurface: ChatSdkMessagingSurface | undefined;
  private readonly larkSettings: LarkMessagingSettings;
  private readonly pollInboundMessages: boolean;
  private readonly recoveryIntervalMs: number;
  private readonly userName?: string;
  private larkSurface: ChatSdkMessagingSurface | undefined;
  private larkLoaded = false;
  private loadedCiphertext: string | null = null;
  private sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
  private reloadQueue: Promise<void> = Promise.resolve();
  private inFlightSync: Promise<void> | undefined;
  private pendingReloads = 0;
  private recoveryTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(options: {
    staticPlatforms: MessagingPlatform[];
    larkSettings: LarkMessagingSettings;
    pollInboundMessages?: boolean;
    recoveryIntervalMs?: number;
    userName?: string;
  }) {
    // Lark is resolved through larkSettings (DB overrides env fallback).
    const nonLarkPlatforms = options.staticPlatforms.filter((p) => p.provider !== "lark");
    this.staticSurface =
      nonLarkPlatforms.length > 0
        ? new ChatSdkMessagingSurface(nonLarkPlatforms, { userName: options.userName })
        : undefined;
    this.larkSettings = options.larkSettings;
    this.pollInboundMessages = options.pollInboundMessages === true;
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? LARK_RECOVERY_INTERVAL_MS;
    this.userName = options.userName;
  }

  describe(): AdapterDescriptor<{ providers: string[] }> {
    return {
      id: "chat-sdk",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { providers: this.platforms().map((p) => p.provider) },
    };
  }

  platforms(): MessagingPlatformDescriptor[] {
    return [...(this.staticSurface?.platforms() ?? []), ...(this.larkSurface?.platforms() ?? [])];
  }

  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void {
    this.sink = sink;
    this.staticSurface?.onInbound(sink);
    this.larkSurface?.onInbound(sink);
  }

  handleWebhook(provider: string, request: Request): Promise<Response> | null {
    if (provider === "lark") {
      return this.ensureLarkSurface().then((surface) => {
        const res = surface?.handleWebhook(provider, request);
        return res ?? new Response(JSON.stringify({ error: "Unknown provider" }), { status: 404 });
      });
    }
    return this.staticSurface?.handleWebhook(provider, request) ?? null;
  }

  async sendToThread(
    request: MessagingSendRequest,
    context: AdapterContext,
  ): Promise<MessagingSendResult> {
    if (this.stopped) throw new MessagingSendError("retryable", "rejected");
    if (isLarkThreadId(request.threadId)) {
      const surface = await this.ensureLarkSurface().catch((cause: unknown) => {
        throw new MessagingSendError("retryable", "rejected", undefined, cause);
      });
      if (this.stopped) throw new MessagingSendError("retryable", "rejected");
      if (!surface) throw new MessagingSendError("permanent", "rejected");
      return surface.sendToThread(request, context);
    }
    if (!this.staticSurface) throw new MessagingSendError("permanent", "rejected");
    return this.staticSurface.sendToThread(request, context);
  }

  async openDirectThread(
    provider: string,
    address: string,
    context: AdapterContext,
  ): Promise<string> {
    if (this.stopped) throw new MessagingSendError("retryable", "rejected");
    if (provider === "lark") {
      const surface = await this.ensureLarkSurface().catch((cause: unknown) => {
        throw new MessagingSendError("retryable", "rejected", undefined, cause);
      });
      if (this.stopped) throw new MessagingSendError("retryable", "rejected");
      if (!surface) throw new MessagingSendError("permanent", "rejected");
      return surface.openDirectThread(provider, address, context);
    }
    if (!this.staticSurface) throw new MessagingSendError("permanent", "rejected");
    return this.staticSurface.openDirectThread(provider, address, context);
  }

  async sendTyping(threadId: string, context: AdapterContext): Promise<void> {
    if (isLarkThreadId(threadId)) {
      const surface = await this.ensureLarkSurface();
      if (!surface) return;
      return surface.sendTyping(threadId, context);
    }
    if (!this.staticSurface) return;
    return this.staticSurface.sendTyping(threadId, context);
  }

  async acknowledge(threadId: string, handle: string, context: AdapterContext): Promise<void> {
    if (isLarkThreadId(threadId)) {
      const surface = await this.ensureLarkSurface();
      if (!surface) return;
      return surface.acknowledge(threadId, handle, context);
    }
    if (!this.staticSurface) return;
    return this.staticSurface.acknowledge(threadId, handle, context);
  }

  async initialize(): Promise<void> {
    this.startRecoveryTimer();
    const results = await Promise.allSettled([
      this.pollInboundMessages ? this.staticSurface?.initialize() : undefined,
      this.ensureLarkSurface(),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  async reload(): Promise<void> {
    this.startRecoveryTimer();
    await this.enqueueReload({ force: true });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    await this.reloadQueue.catch(() => undefined);
    const currentLark = this.larkSurface;
    this.larkSurface = undefined;
    this.larkLoaded = false;
    this.loadedCiphertext = null;
    await Promise.all([
      currentLark?.shutdown().catch(() => undefined),
      this.staticSurface?.shutdown().catch(() => undefined),
    ]);
  }

  private startRecoveryTimer(): void {
    if (!this.pollInboundMessages || this.stopped || this.recoveryTimer) return;
    if (this.recoveryIntervalMs <= 0) return;
    this.recoveryTimer = setInterval(() => {
      if (this.stopped || this.pendingReloads > 0) return;
      void this.ensureLarkSurface().catch((error) => {
        getLogger().warn("lark messaging surface recovery attempt failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.recoveryIntervalMs);
    this.recoveryTimer.unref?.();
  }

  private async ensureLarkSurface(): Promise<ChatSdkMessagingSurface | undefined> {
    if (this.stopped) return undefined;
    const latestCiphertext = await this.larkSettings.currentCiphertext();
    if (
      this.larkLoaded &&
      latestCiphertext === this.loadedCiphertext &&
      this.pendingReloads === 0
    ) {
      return this.larkSurface;
    }
    if (!this.inFlightSync) {
      const sync = this.enqueueReload({ force: false }).finally(() => {
        if (this.inFlightSync === sync) this.inFlightSync = undefined;
      });
      this.inFlightSync = sync;
    }
    await this.inFlightSync;
    return this.larkSurface;
  }

  private enqueueReload(options: { force: boolean }) {
    this.pendingReloads += 1;
    const task = this.reloadQueue
      .then(() => this.performLarkReload(options))
      .finally(() => {
        this.pendingReloads -= 1;
      });
    this.reloadQueue = task.catch(() => undefined);
    return task;
  }

  private async performLarkReload(options: { force: boolean }): Promise<void> {
    if (this.stopped) return;
    if (!options.force) {
      const latestCiphertext = await this.larkSettings.currentCiphertext();
      if (this.larkLoaded && latestCiphertext === this.loadedCiphertext) {
        return;
      }
    }

    let next: ChatSdkMessagingSurface | undefined;
    const onTerminalError = this.pollInboundMessages
      ? (error: Error) => {
          if (this.stopped || this.larkSurface !== next) return;
          getLogger().warn("lark websocket entered terminal state; scheduling recovery", {
            error: error.message,
          });
          this.larkLoaded = false;
          void this.ensureLarkSurface().catch((retryError) => {
            getLogger().warn("lark websocket immediate recovery failed; timer will retry", {
              error: retryError instanceof Error ? retryError.message : String(retryError),
            });
          });
        }
      : undefined;

    const { platform: larkPlatform, ciphertext } = await this.larkSettings.buildPlatform({
      pollInboundMessages: this.pollInboundMessages,
      onTerminalError,
    });
    if (this.stopped) return;

    const previous = this.larkSurface;
    if (!larkPlatform) {
      this.larkSurface = undefined;
      this.loadedCiphertext = ciphertext;
      this.larkLoaded = true;
      if (previous) await previous.shutdown().catch(() => undefined);
      return;
    }

    next = new ChatSdkMessagingSurface([larkPlatform], { userName: this.userName });
    if (this.sink) next.onInbound(this.sink);

    if (this.pollInboundMessages) {
      // Release any previous WebSocket connection before opening the new one so
      // Feishu doesn't reject the replacement due to concurrent-connection limits.
      this.larkSurface = undefined;
      this.larkLoaded = false;
      if (previous) await previous.shutdown().catch(() => undefined);
      if (this.stopped) return;
      try {
        await next.initialize();
      } catch (error) {
        await next.shutdown().catch(() => undefined);
        throw error;
      }
      if (this.stopped) {
        await next.shutdown().catch(() => undefined);
        return;
      }
      this.larkSurface = next;
      this.loadedCiphertext = ciphertext;
      this.larkLoaded = true;
      return;
    }

    // Worker / outbound-only path: swap atomically first so concurrent sends
    // never observe an empty surface window, then dispose the previous instance.
    this.larkSurface = next;
    this.loadedCiphertext = ciphertext;
    this.larkLoaded = true;
    if (previous) await previous.shutdown().catch(() => undefined);
  }
}
