"use dom";

import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import type { DOMProps } from "expo/dom";
import { useDOMImperativeHandle } from "expo/dom";
import type { Ref } from "react";
import { useEffect, useRef } from "react";

export type OutputHandle = { write: (chunk: unknown) => void };

/** Render output only. The native host owns input, the control URL and the connection. */
export default function TerminalOutput({
  ref,
  foreground,
  background,
  onSize,
  onFailure,
}: {
  ref: Ref<OutputHandle>;
  foreground: string;
  background: string;
  onSize: (cols: number, rows: number) => Promise<void>;
  onFailure: () => Promise<void>;
  dom?: DOMProps;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const handlers = useRef({ onSize, onFailure });
  handlers.current = { onSize, onFailure };
  useDOMImperativeHandle(
    ref,
    () => ({
      write(chunk: unknown) {
        if (typeof chunk === "string") instance.current?.write(chunk);
        else if (Array.isArray(chunk)) instance.current?.write(Uint8Array.from(chunk));
      },
    }),
    [],
  );

  useEffect(() => {
    const host = container.current;
    if (!host) return;
    const terminal = new Terminal({
      disableStdin: true,
      scrollback: 1500,
      fontSize: 15,
      fontFamily: "ui-monospace, Menlo, monospace",
      screenReaderMode: true,
      linkHandler: { activate: () => undefined },
    });
    instance.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    let observer: ResizeObserver | undefined;
    try {
      terminal.open(host);
      observer = new ResizeObserver(() => {
        if (!host.clientHeight || !host.clientWidth) return;
        fit.fit();
        void handlers.current.onSize(terminal.cols, terminal.rows);
      });
      observer.observe(host);
    } catch {
      void handlers.current.onFailure();
    }
    return () => {
      observer?.disconnect();
      instance.current = null;
      terminal.dispose();
    };
  }, []);
  useEffect(() => {
    if (instance.current)
      instance.current.options.theme = { foreground, background, cursor: foreground };
  }, [foreground, background]);
  return (
    <div ref={container} style={{ position: "fixed", inset: 0, background, overflow: "hidden" }} />
  );
}
