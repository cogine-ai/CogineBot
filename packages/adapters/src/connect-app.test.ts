import type { ManagedConnectorProvider } from "@rakazo/adapter-kit";
import type { ConnectionCatalogItem } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createAppDiscovery } from "./connect-app.js";

function fixture(items: Partial<ConnectionCatalogItem>[] = []) {
  const controller = new AbortController();
  const context = {
    spaceId: "space",
    userId: "user",
    operationId: "run",
    traceId: "run",
    signal: controller.signal,
  };
  const catalog = vi.fn(async () =>
    items.map((item) => ({
      connectorId: "managed",
      slug: "GMAIL",
      name: "Gmail",
      logo: null,
      noAuth: false,
      connected: false,
      ...item,
    })),
  );
  const provider = {
    describe: () => ({ id: "managed" }),
    catalog,
  } as unknown as ManagedConnectorProvider;
  const discover = (rows: { provider: string; status: string }[] = []) =>
    createAppDiscovery(() => [provider], context, rows);
  return { discover, catalog, controller };
}

describe("connectable app discovery", () => {
  it("groups aliases, ignores unavailable and mismatched sources, and prefers an explicit name", async () => {
    const { discover } = fixture([
      { slug: "google_calendar", connectable: false },
      { slug: "GOOGLECALENDAR", name: "Remote label" },
      { slug: "outlookcalendar" },
      { slug: "gmail", connectorId: "other" },
      { slug: "outlookmail", connectable: false },
    ]);
    const search = discover();
    expect(await search("calendar meetings")).toHaveLength(2);
    expect(await search("search Google Calendar events")).toEqual([
      { app: "google-calendar", name: "Google Calendar" },
    ]);
    expect(await search("查未读邮件")).toEqual([]);
  });

  it("prefers an existing or pending account over recommending a different provider", async () => {
    const { discover, catalog } = fixture([
      { slug: "GMAIL" },
      { slug: "outlookmail", connected: true },
    ]);
    for (const status of ["connected", "pending"]) {
      expect(await discover([{ provider: "Google Mail", status }])("search emails")).toEqual([]);
    }
    expect(catalog).not.toHaveBeenCalled();
    expect(await discover()("收件箱")).toEqual([]);
    expect(await discover()("Gmail")).toEqual([{ app: "gmail", name: "Gmail" }]);
  });

  it("limits suggestions and never emits arbitrary provider labels or instructions", async () => {
    const { discover } = fixture(
      ["GMAIL", "GOOGLEDRIVE", "GOOGLECALENDAR", "NOTION", "GITHUB"].map((slug) => ({
        slug,
        name: "Untrusted display text",
      })),
    );
    const items = await discover()("查找邮件、会议、文档、网盘和仓库");
    expect(items).toHaveLength(3);
    expect(JSON.stringify(items)).not.toContain("Untrusted");
  });

  it("isolates catalog failures and propagates cancellation even for a stalled provider", async () => {
    const { discover, catalog, controller } = fixture();
    catalog.mockRejectedValueOnce(new Error("offline"));
    expect(await discover()("mail")).toEqual([]);
    catalog.mockImplementationOnce(() => new Promise(() => {}));
    const pending = discover()("mail");
    controller.abort(new Error("run cancelled"));
    await expect(pending).rejects.toThrow("run cancelled");
  });
});
