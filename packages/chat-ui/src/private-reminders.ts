import type { PrivateReminderChange, PrivateReminders } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";

export interface ReminderClient {
  read(signal: AbortSignal): Promise<PrivateReminders | null>;
  save(
    input: { revision: string; change: PrivateReminderChange },
    signal: AbortSignal,
  ): Promise<PrivateReminders>;
}

type State = {
  client: ReminderClient;
  settings?: PrivateReminders | null;
  failed?: boolean;
  pending?: boolean;
};

// A saved response belongs to the original settings screen. Never retry an
// authorization against a newer revision or a different Space automatically.
export function usePrivateReminders(client: ReminderClient) {
  const [state, setState] = useState<State>();
  const [attempt, setAttempt] = useState(0);
  const active = useRef<AbortController | null>(null);
  const saving = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    saving.current = false;
    setState({ client, pending: true });
    void client.read(controller.signal).then(
      (settings) => {
        if (!controller.signal.aborted) setState({ client, settings });
      },
      () => {
        if (!controller.signal.aborted) setState({ client, failed: true });
      },
    );
    return () => controller.abort();
  }, [client, attempt]);

  const current = state?.client === client ? state : undefined;
  const settings = current?.settings;
  async function change(change: PrivateReminderChange) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || !settings || saving.current) return;
    saving.current = true;
    setState({ client, settings, pending: true });
    try {
      const saved = await client.save({ revision: settings.revision, change }, signal);
      if (!signal.aborted) setState({ client, settings: saved });
    } catch {
      if (!signal.aborted) setState({ client, failed: true });
    } finally {
      if (!signal.aborted) saving.current = false;
    }
  }
  return {
    settings,
    pending: !!current?.pending,
    failed: !!current?.failed,
    reload: () => setAttempt((n) => n + 1),
    change,
  };
}
