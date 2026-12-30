import { encodeTerminalInput, encodeTerminalResize } from "@rakazo/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { captureApiRequestContext, rpc } from "../lib/api";
import type { ComputerKeyboardCommand } from "../lib/computer-keyboard";
import { mobileTerminalUrl, terminalInput } from "../lib/computer-terminal";
import { useI18n } from "../lib/i18n";
import { captureMobileScope, isMobileScopeCurrent } from "../lib/mobile-scope";
import { useMobileTokens } from "../lib/native";
import { ComputerKeyboardBar } from "./computer-keyboard-bar";
import { NativeActionButton } from "./native-action-button";
import type { OutputHandle } from "./terminal-output";
import TerminalOutput from "./terminal-output";

type Connection = {
  resize: (cols: number, rows: number) => void;
  input: (command: ComputerKeyboardCommand) => void;
  disconnect: () => void;
};
type Status = "connecting" | "connected" | "failed" | "disconnected";

type TerminalProps = {
  botId: string;
  memberGrant?: string;
  onRequestError?: (error: unknown) => void;
};

export function ComputerTerminal(props: TerminalProps) {
  const [attempt, setAttempt] = useState(0);
  return <Session key={attempt} {...props} retry={() => setAttempt((n) => n + 1)} />;
}

function Session({
  botId,
  memberGrant,
  onRequestError,
  retry,
}: TerminalProps & {
  retry: () => void;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const [status, setStatus] = useState<Status>("connecting");
  const output = useRef<OutputHandle>(null);
  const connection = useRef<Connection | null>(null);
  useLayoutEffect(() => {
    const scope = captureMobileScope();
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && isMobileScopeCurrent(scope);
    let socket: WebSocket | undefined;
    let size: Uint8Array<ArrayBuffer> | undefined;
    let opened = false;
    const timeout = setTimeout(() => disconnect(), 20_000);
    function dispose() {
      if (controller.signal.aborted) return;
      clearTimeout(timeout);
      controller.abort();
      connection.current = null;
      socket?.close();
    }
    function disconnect() {
      if (!current()) return;
      dispose();
      setStatus(opened ? "disconnected" : "failed");
    }
    function send(frame: Uint8Array<ArrayBuffer>) {
      if (!current() || socket?.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(frame);
      } catch {
        disconnect();
      }
    }
    async function open() {
      try {
        const requestContext = await captureApiRequestContext();
        if (!current()) return;
        const { url } = await rpc<{ url: string | null }>(
          "computer/terminalUrl",
          { botId, ...(memberGrant && { memberGrant }) },
          { requestContext, signal: controller.signal, timeoutMs: 10_000 },
        );
        if (!current()) return;
        const target = mobileTerminalUrl(url, scope.apiBase);
        if (!target) {
          disconnect();
          return;
        }
        const ws = new WebSocket(target, ["binary"]);
        socket = ws;
        ws.binaryType = "arraybuffer";
        ws.onopen = () => {
          if (!current() || !size) {
            ws.close();
            return;
          }
          clearTimeout(timeout);
          opened = true;
          setStatus("connected");
          send(size);
        };
        ws.onerror = disconnect;
        ws.onclose = disconnect;
        ws.onmessage = ({ data }) => {
          if (!current()) return;
          if (typeof data === "string") output.current?.write(data);
          else if (data instanceof ArrayBuffer) {
            // Preserve split UTF-8 sequences in xterm and bound each bridge message.
            const bytes = new Uint8Array(data);
            for (let offset = 0; offset < bytes.length; offset += 8192)
              output.current?.write(Array.from(bytes.subarray(offset, offset + 8192)));
          }
        };
      } catch (error) {
        if (current()) onRequestError?.(error);
        disconnect();
      }
    }
    connection.current = {
      resize(cols, rows) {
        if (
          !current() ||
          !Number.isInteger(cols) ||
          !Number.isInteger(rows) ||
          cols < 1 ||
          rows < 1
        )
          return;
        const initial = !size;
        size = encodeTerminalResize(cols, rows);
        if (initial) void open();
        else send(size);
      },
      input(command) {
        const data = terminalInput(command);
        if (data) send(encodeTerminalInput(data));
      },
      disconnect,
    };
    return dispose;
  }, [botId, memberGrant, onRequestError]);

  return (
    <View style={{ flex: 1, backgroundColor: tokens.background }}>
      <View style={{ flex: 1, paddingHorizontal: 10, paddingTop: 6 }}>
        <TerminalOutput
          ref={output}
          foreground={tokens.foreground}
          background={tokens.background}
          onSize={async (cols, rows) => connection.current?.resize(cols, rows)}
          onFailure={async () => connection.current?.disconnect()}
          dom={{
            useExpoDOMWebView: false,
            scrollEnabled: false,
            contentInsetAdjustmentBehavior: "never",
            automaticallyAdjustContentInsets: false,
            webviewDebuggingEnabled: false,
            allowFileAccessFromFileURLs: false,
            allowUniversalAccessFromFileURLs: false,
            allowsLinkPreview: false,
            onShouldStartLoadWithRequest: (event) => event.navigationType !== "click",
            onOpenWindow: () => undefined,
            onError: () => connection.current?.disconnect(),
            onContentProcessDidTerminate: () => connection.current?.disconnect(),
            onRenderProcessGone: () => connection.current?.disconnect(),
          }}
        />
      </View>
      {status === "connected" ? (
        <ComputerKeyboardBar onCommand={(command) => connection.current?.input(command)} />
      ) : (
        <View style={{ alignItems: "center", padding: 16, gap: 12 }}>
          {status === "connecting" ? (
            <ActivityIndicator accessibilityLabel={t("Loading…")} />
          ) : (
            <>
              <Text accessibilityLiveRegion="polite" style={{ color: tokens.mutedForeground }}>
                {status === "failed" ? t("Could not open terminal") : t("Disconnected")}
              </Text>
              <NativeActionButton
                label={status === "failed" ? t("Retry") : t("Reconnect")}
                onPress={retry}
              />
            </>
          )}
        </View>
      )}
    </View>
  );
}
