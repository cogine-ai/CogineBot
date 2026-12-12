import type { ProductEvent } from "@rakazo/contracts";

type Source = AsyncGenerator<ProductEvent>;
type Frame = { source: Source; result: IteratorResult<ProductEvent> } | { error: unknown };

export async function* streamThreadFrames({
  sources,
  signal,
  heartbeatMs,
  heartbeat,
  authorize,
  project,
}: {
  sources: Source[];
  signal: AbortSignal;
  heartbeatMs: number;
  heartbeat: () => ProductEvent;
  authorize: () => Promise<void>;
  project: (event: ProductEvent) => Promise<ProductEvent | null>;
}): AsyncGenerator<ProductEvent> {
  // Keep at most one queued read per source. An idle source never accumulates race handlers.
  const frames: Frame[] = [];
  let wake: (() => void) | undefined;
  const onAbort = () => wake?.();
  signal.addEventListener("abort", onAbort, { once: true });
  const pull = (source: Source) => {
    void source.next().then(
      (result) => {
        frames.push({ source, result });
        wake?.();
      },
      (error: unknown) => {
        frames.push({ error });
        wake?.();
      },
    );
  };
  let heartbeatAt = Date.now() + heartbeatMs;
  try {
    if (signal.aborted) return;
    for (const source of sources) pull(source);
    while (!signal.aborted) {
      const delay = heartbeatAt - Date.now();
      if (delay <= 0) {
        await authorize();
        if (signal.aborted) return;
        heartbeatAt = Date.now() + heartbeatMs;
        yield heartbeat();
        continue;
      }
      const frame = frames.shift();
      if (!frame) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, delay);
        });
        clearTimeout(timer);
        wake = undefined;
        continue;
      }
      if ("error" in frame) throw frame.error;
      if (frame.result.done) return;
      const event = await project(frame.result.value);
      // Projection can await a database read. Check the live audience after it settles.
      await authorize();
      if (signal.aborted) return;
      pull(frame.source);
      if (event) {
        heartbeatAt = Date.now() + heartbeatMs;
        yield event;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    for (const source of sources) void source.return(undefined).catch(() => {});
  }
}
