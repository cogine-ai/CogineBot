import type { PageComment } from "@rakazo/contracts";
import { useEffect, useEffectEvent, useRef, useState } from "react";

/** Mount for one open review panel, keyed by owner, page and version. */
export function usePageComments(load: () => Promise<PageComment[]>) {
  const [items, setItems] = useState<PageComment[]>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);

  async function run(request: () => Promise<PageComment[]>) {
    const id = ++generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const next = await request();
      if (id === generation.current) setItems(next);
    } catch {
      if (id === generation.current) setFailed(true);
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  const start = useEffectEvent(() => void run(load));
  useEffect(() => {
    start();
    return () => {
      generation.current++;
    };
  }, []);

  return { items, busy, failed, run, reload: () => run(load) };
}
