import type { LiveSnapshot } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";

export function useBroadcast() {
  const [state, set] = useState<{ data: LiveSnapshot; viewers: number }>();
  const [offline, setOffline] = useState(false);
  const starts = useRef(new Map<string, number>());
  useEffect(() => {
    let prior: LiveSnapshot | undefined;
    let timeout: number;
    let stream: EventSource;
    const clear = () => {
      prior = undefined;
      starts.current.clear();
      set(undefined);
      setOffline(true);
    };
    function connect() {
      stream = new EventSource("/events");
      stream.addEventListener("offline", clear);
      stream.onerror = clear;
      stream.onmessage = (event) => {
        const next = JSON.parse(event.data) as { data: LiveSnapshot; viewers: number };
        const now = performance.now();
        const floor = next.data.floor;
        if (prior && prior.floor.dayStart === floor.dayStart) {
          const ids = new Set(prior.floor.exchanges.map((e) => e.id));
          for (const e of floor.exchanges) if (!ids.has(e.id)) starts.current.set(e.id, now);
        } else starts.current.clear();
        for (const [id, at] of starts.current) if (now - at > 60000) starts.current.delete(id);
        prior = next.data;
        set(next);
        setOffline(false);
        arm();
      };
      arm();
    }
    function arm() {
      clearTimeout(timeout);
      timeout = window.setTimeout(() => {
        stream.close();
        clear();
        connect();
      }, 25000);
    }
    connect();
    return () => {
      stream.close();
      clearTimeout(timeout);
    };
  }, []);
  return { state, offline, starts: starts.current };
}
