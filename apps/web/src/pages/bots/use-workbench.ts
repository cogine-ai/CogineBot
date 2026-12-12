import type { BotWorkbench } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";
import { localTimezone } from "../../lib/local-timezone";
import { rpc } from "../../lib/rpc";

export function useWorkbench() {
  const [snapshot, setSnapshot] = useState<BotWorkbench>();
  const [failed, setFailed] = useState(false);
  const starts = useRef(new Map<string, number>());
  const reload = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let previous: BotWorkbench | undefined;
    let timer: number | undefined;
    let generation = 0;
    const refresh = async () => {
      const token = ++generation;
      const data = await rpc.holdings.workbench({ timezone: localTimezone() }, { signal });
      if (signal.aborted || token !== generation) return;
      const seen = new Set(previous?.exchanges.map((event) => event.id));
      const now = performance.now();
      for (const [id, time] of starts.current) if (time < now - 60000) starts.current.delete(id);
      if (previous && previous.dayStart === data.dayStart) {
        for (const event of data.exchanges)
          if (!seen.has(event.id)) starts.current.set(event.id, now);
      } else starts.current.clear();
      previous = data;
      setSnapshot(data);
      setFailed(false);
    };
    reload.current = refresh;
    async function connect() {
      try {
        const stream = await rpc.holdings.watchWorkbench(undefined, { signal });
        for await (const _ of stream) {
          if (signal.aborted) return;
          await refresh();
        }
      } catch {
        if (signal.aborted) return;
        setFailed(true);
      }
      if (!signal.aborted) {
        previous = undefined;
        timer = window.setTimeout(connect, 1500);
      }
    }
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);
  return { snapshot, failed, starts: starts.current, reload };
}
