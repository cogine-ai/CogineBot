// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { RoutineRun } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemberToolGrant } from "../lib/member-tools";

const api = vi.hoisted(() => ({ history: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { routines: api } }));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray) => parts.join(""),
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    i18n: {
      locale: "en",
      _: (message: string, values: Record<string, unknown> = {}) =>
        message.replace(/\{(\w+)\}/g, (_match, key) => String(values[key] ?? key)),
    },
    t: (parts: TemplateStringsArray) => parts.join(""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    size: _size,
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & { size?: string; variant?: string }) => <button {...props} />,
}));

import { RoutineRunHistory } from "./RoutineRunHistory";

const run: RoutineRun = {
  id: "run-1",
  botId: "bot-1",
  groupId: null,
  status: "completed",
  error: null,
  createdAt: "2026-01-02T12:00:00Z",
  startedAt: "2026-01-02T12:00:00Z",
  completedAt: "2026-01-02T12:01:22Z",
  messageId: "reply-1",
};
const page = (runs: RoutineRun[]) => ({ runs, nextCursor: null });
beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
});
it("shows a safe failure summary and cleaned details without creating a silent chat link", async () => {
  api.history.mockResolvedValue(
    page([
      {
        ...run,
        status: "failed",
        messageId: null,
        error:
          '401: {"error":{"message":"invalid api key","metadata":{"token":"fake-private-token"}}}',
      },
    ]),
  );
  const view = await mounted();
  try {
    expect(view.container.textContent).toContain("rejected the API key");
    expect(view.container.textContent).not.toContain("fake-private-token");
    expect(view.container.querySelector("details")?.open).toBe(false);
    expect(view.container.querySelector("pre")?.textContent).toContain("[Redacted]");
    expect(view.container.querySelectorAll("a")).toHaveLength(0);
  } finally {
    await view.close();
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  api.history.mockReset();
});
async function mounted(routineId = "routine-1", onAddKey?: () => void, grant?: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = async (id: string, memberGrant = grant) =>
    act(async () =>
      root.render(
        <MemoryRouter>
          <MemberToolGrant.Provider value={memberGrant}>
            <RoutineRunHistory key={id} routineId={id} onAddKey={onAddKey} />
          </MemberToolGrant.Provider>
        </MemoryRouter>,
      ),
    );
  await render(routineId);
  return {
    container,
    render,
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
it("expands usage by model without treating missing counters as zero", async () => {
  api.history.mockResolvedValue(
    page([
      {
        ...run,
        usage: [
          {
            provider: "fixture",
            model: "small",
            inputTokens: 840,
            cacheReadTokens: 800,
            outputTokens: 312,
          },
          {
            provider: "fixture",
            model: "large",
            inputTokens: 0,
            cacheReadTokens: null,
            outputTokens: 11,
          },
        ],
      },
    ]),
  );
  const view = await mounted();
  try {
    const usage = view.container.querySelector("details")!;
    usage.scrollIntoView = vi.fn();
    expect(usage.open).toBe(false);
    usage.querySelector("summary")!.click();
    expect(usage.open).toBe(true);
    await vi.waitFor(() => expect(usage.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" }));
    expect(usage.textContent).toContain("fixture / small");
    expect(usage.textContent).toContain("fixture / large");
    expect(Array.from(usage.querySelectorAll("dd"), (item) => item.textContent)).toEqual([
      "840",
      "800",
      "312",
      "0",
      "—",
      "11",
    ]);
    usage.querySelector("summary")!.click();
    expect(usage.open).toBe(false);
  } finally {
    await view.close();
  }
});

it("shows loading, then the real run and its exact message link", async () => {
  let finish!: (rows: RoutineRun[]) => void;
  api.history.mockReturnValue(
    new Promise<RoutineRun[]>((resolve) => {
      finish = resolve;
    }).then(page),
  );
  const view = await mounted();
  try {
    expect(view.container.textContent).toContain("Loading");
    expect(view.container.textContent).not.toContain("No runs yet");
    await act(async () => finish([run]));
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    expect(view.container.textContent).toContain("1m 22s");
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe("/app/bot-1?m=reply-1");
  } finally {
    await view.close();
  }
});
it("shows a genuine empty state and refreshes while the panel is open", async () => {
  vi.useFakeTimers();
  api.history
    .mockResolvedValueOnce(page([]))
    .mockResolvedValueOnce(page([{ ...run, messageId: null }]));
  const view = await mounted();
  try {
    expect(view.container.textContent).toContain("No runs yet");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    expect(view.container.querySelector("a")).toBeNull();
    await view.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.history).toHaveBeenCalledTimes(2);
  } catch (error) {
    await view.close();
    throw error;
  }
});
it("shows failures honestly, preserves previous results and recovers on the next refresh", async () => {
  vi.useFakeTimers();
  api.history
    .mockResolvedValueOnce(page([run]))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(page([]));
  const view = await mounted();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    expect(view.container.textContent).not.toContain("No runs yet");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.textContent).toContain("No runs yet");
  } finally {
    await view.close();
  }
});
it("drops private run details on withdrawal and resumes polling only for a new grant", async () => {
  vi.useFakeTimers();
  api.history
    .mockResolvedValueOnce(page([{ ...run, status: "failed", error: "Private failure" }]))
    .mockRejectedValueOnce({ status: 503 })
    .mockRejectedValueOnce({ status: 404 })
    .mockResolvedValue(page([run]));
  const view = await mounted("routine-1", undefined, "original");
  try {
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.textContent).toContain("Private failure");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.querySelector("li")).toBeNull();
    expect(view.container.textContent).not.toContain("Private failure");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(api.history).toHaveBeenCalledTimes(3);
    await view.render("routine-1", "renewed");
    expect(api.history).toHaveBeenLastCalledWith({
      routineId: "routine-1",
      memberGrant: "renewed",
    });
    expect(view.container.querySelector("li")).toBeTruthy();
  } finally {
    await view.close();
  }
});
it("discards a response from the previous routine", async () => {
  let finish!: (rows: RoutineRun[]) => void;
  api.history
    .mockReturnValueOnce(
      new Promise<RoutineRun[]>((resolve) => {
        finish = resolve;
      }).then(page),
    )
    .mockResolvedValueOnce(page([]));
  const view = await mounted();
  try {
    await view.render("routine-2");
    await act(async () => finish([run]));
    expect(view.container.textContent).toContain("No runs yet");
    expect(view.container.querySelectorAll("li")).toHaveLength(0);
  } finally {
    await view.close();
  }
});
it("defaults to the latest run, expands all entries, and loads older pages", async () => {
  vi.useFakeTimers();
  const older = { ...run, id: "older", messageId: "older-reply" };
  const cursor = { id: "run-1", createdAt: run.createdAt };
  api.history.mockImplementation(async (input: { before?: unknown }) =>
    input.before
      ? page([{ ...older, id: "oldest", messageId: null }])
      : { runs: [run, older], nextCursor: cursor },
  );
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    expect(button("Run history").getAttribute("aria-expanded")).toBe("false");
    await act(async () => button("Run history").click());
    expect(button("Run history").getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelectorAll("li")).toHaveLength(2);
    await act(async () => button("Load older runs").click());
    expect(api.history).toHaveBeenLastCalledWith({ routineId: "routine-1", before: cursor });
    expect(view.container.querySelectorAll("li")).toHaveLength(3);
    expect(view.container.textContent).not.toContain("Load older runs");
    await act(async () => button("Run history").click());
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    const requests = api.history.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(api.history).toHaveBeenCalledTimes(requests + 1);
    await act(async () => button("Run history").click());
    expect(view.container.querySelectorAll("li")).toHaveLength(2);
    expect(api.history).toHaveBeenCalledTimes(requests + 1);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(api.history).toHaveBeenCalledTimes(requests + 1);
  } finally {
    await view.close();
  }
});
it("ignores a collapse refresh after expanded browsing resumes", async () => {
  let finish!: (value: ReturnType<typeof page>) => void;
  const cursor = { id: run.id, createdAt: run.createdAt };
  api.history
    .mockResolvedValueOnce({ runs: [run], nextCursor: cursor })
    .mockResolvedValueOnce(page([{ ...run, id: "older" }]))
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof page>>((resolve) => {
        finish = resolve;
      }),
    );
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    await act(async () => button("Run history").click());
    await act(async () => button("Load older runs").click());
    await act(async () => button("Run history").click());
    await act(async () => button("Run history").click());
    await act(async () => finish(page([run])));
    expect(view.container.querySelectorAll("li")).toHaveLength(2);
  } finally {
    await view.close();
  }
});
it("ignores a collapsed poll after expanding and loading older runs", async () => {
  vi.useFakeTimers();
  let finish!: (value: ReturnType<typeof page>) => void;
  const cursor = { id: run.id, createdAt: run.createdAt };
  api.history
    .mockResolvedValueOnce({ runs: [run], nextCursor: cursor })
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof page>>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(page([{ ...run, id: "older" }]));
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    await act(async () => button("Run history").click());
    await act(async () => button("Load older runs").click());
    await act(async () => finish(page([run])));
    expect(view.container.querySelectorAll("li")).toHaveLength(2);
  } finally {
    await view.close();
  }
});

it("keeps a newer collapsed page when an older refresh finishes last", async () => {
  vi.useFakeTimers();
  let releaseOlder!: (value: ReturnType<typeof page>) => void;
  const cursor = { id: run.id, createdAt: run.createdAt };
  api.history
    .mockResolvedValueOnce({ runs: [run], nextCursor: cursor })
    .mockResolvedValueOnce(page([{ ...run, id: "older" }]))
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof page>>((resolve) => {
        releaseOlder = resolve;
      }),
    )
    .mockResolvedValueOnce(page([{ ...run, status: "failed" }]));
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    await act(async () => button("Run history").click());
    await act(async () => button("Load older runs").click());
    await act(async () => button("Run history").click());
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.textContent).toContain("Failed");
    await act(async () => releaseOlder(page([run])));
    expect(view.container.textContent).toContain("Failed");
    expect(view.container.textContent).not.toContain("Done");
  } finally {
    await view.close();
  }
});
it("accepts a successful collapse refresh when the overlapping poll fails", async () => {
  vi.useFakeTimers();
  let finish!: (value: ReturnType<typeof page>) => void;
  api.history
    .mockResolvedValueOnce({ runs: [run], nextCursor: { id: run.id, createdAt: run.createdAt } })
    .mockResolvedValueOnce(page([{ ...run, id: "older" }]))
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof page>>((resolve) => {
        finish = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("temporarily unavailable"));
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    await act(async () => button("Run history").click());
    await act(async () => button("Load older runs").click());
    await act(async () => button("Run history").click());
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.container.textContent).toContain("Could not load run history");
    await act(async () => finish(page([{ ...run, status: "failed" }])));
    expect(view.container.textContent).toContain("Failed");
    expect(view.container.textContent).not.toContain("Could not load run history");
  } finally {
    await view.close();
  }
});

it("links View chat into the group thread when the run has a groupId", async () => {
  api.history.mockResolvedValue(page([{ ...run, groupId: "group-1", messageId: "reply-1" }]));
  const view = await mounted();
  try {
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe(
      "/app/g/group-1?m=reply-1",
    );
  } finally {
    await view.close();
  }
});
it("keeps loaded older runs while expanded, and refreshes to the first page on collapse", async () => {
  const older = { ...run, id: "older", messageId: "older-reply" };
  const cursor = { id: "run-1", createdAt: run.createdAt };
  api.history.mockImplementation(async (input: { before?: unknown }) =>
    input.before
      ? page([{ ...older, id: "oldest", messageId: null }])
      : { runs: [run, older], nextCursor: cursor },
  );
  const view = await mounted();
  const button = (name: string) =>
    [...view.container.querySelectorAll("button")].find((b) => b.textContent === name)!;
  try {
    await act(async () => button("Run history").click());
    await act(async () => button("Load older runs").click());
    expect(view.container.querySelectorAll("li")).toHaveLength(3);
    expect(view.container.textContent).not.toContain("Load older runs");
    await act(async () => button("Run history").click());
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
    expect(button("Run history").getAttribute("aria-expanded")).toBe("false");
  } finally {
    await view.close();
  }
});

it("opens model recovery from failed history without rerunning the Routine", async () => {
  api.history.mockResolvedValue(
    page([{ ...run, status: "failed", error: "platform_model_forbidden", messageId: null }]),
  );
  const addKey = vi.fn();
  const view = await mounted("routine-1", addKey);
  try {
    expect(view.container.textContent).toContain("Add your own API key to continue.");
    const action = Array.from(view.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Add API key",
    );
    expect(action).toBeDefined();
    await act(async () => action!.click());
    expect(addKey).toHaveBeenCalledTimes(1);
    expect(api.history).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("a")).toBeNull();
  } finally {
    await view.close();
  }
});
