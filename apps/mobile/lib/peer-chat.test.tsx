import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import PeerChat from "../app/peer-chat";

const data = vi.hoisted(() => ({
  source: { name: "Writer" },
  peer: { name: "Research" },
  latest: {
    cursors: [],
    rows: [true, undefined, false, true].map((confidential, seq) => ({
      id: `receipt-${seq}`,
      threadId: "thread",
      seq,
      ...(seq % 2 === 0 ? { botId: "writer", role: "bot" } : { role: "user" }),
      createdAt: "2026-01-01T00:00:00.000Z",
      blocks: [
        {
          ...(seq % 2 === 0
            ? { kind: "bot_message_sent", toBotName: "Research", toBotId: "research" }
            : { kind: "bot_message_received", fromBotName: "Research", fromBotId: "research" }),
          text: `message-${seq}`,
          confidential,
        },
      ],
    })),
  },
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({}),
  useLocalSearchParams: () => ({ botId: "writer", peerBotId: "research" }),
}));
vi.mock("./use-work-resource", () => ({
  useWorkResource: () => ({ data }),
  workRefreshDelay: () => 0,
}));
vi.mock("./native", () => ({ native: {} }));
vi.mock("react-native", () => ({
  View: "div",
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../components/native-action-button", () => ({ NativeActionButton: () => null }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: () => null,
  SettingsRow: () => null,
}));
vi.mock("../components/work-screen", () => ({
  WorkScreen: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

it("keeps privacy local to the sent or received exchange, including legacy entries", () => {
  const html = renderToStaticMarkup(<PeerChat />);
  const labels = html
    .replace(/<[^>]+>/g, "")
    .split(/message-\d/)
    .slice(0, -1);
  expect(labels.map((s) => s.includes("Private"))).toEqual([true, false, false, true]);
  expect(labels[0]).toContain("Writer");
  expect(labels[3]).toContain("Research");
});
