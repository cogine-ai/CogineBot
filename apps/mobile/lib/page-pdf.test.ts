import type { View } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";
import { canExportPagePdf, exportPagePdf } from "./page-pdf";

const native = vi.hoisted(() => ({ find: vi.fn(), render: vi.fn(), share: vi.fn() }));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "RakazoPagePdf" ? { render: native.render } : null,
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, findNodeHandle: native.find }));
vi.mock("./document-export", () => ({ shareDocument: native.share }));

const page = {} as View;
const current = () => true;
const bytes = new TextEncoder().encode("%PDF-1.7");

beforeEach(() => {
  vi.resetAllMocks();
  native.find.mockReturnValue(42);
  native.render.mockResolvedValue(bytes);
});

it("prints only the mounted view and shares binary PDF under a safe display name", async () => {
  expect(canExportPagePdf()).toBe(true);
  await exportPagePdf(page, "../月报 Q1.PDF", current);
  expect(native.find).toHaveBeenCalledExactlyOnceWith(page);
  expect(native.render).toHaveBeenCalledExactlyOnceWith(42);
  expect(native.share).toHaveBeenCalledExactlyOnceWith(
    "月报_Q1.pdf",
    bytes,
    "application/pdf",
    current,
  );
});

it("never starts a print without a current view or shares a result after leaving", async () => {
  await exportPagePdf(page, "report", () => false);
  await expect(exportPagePdf(null, "report", current)).rejects.toThrow();
  expect(native.render).not.toHaveBeenCalled();
  let active = true;
  native.render.mockImplementationOnce(async () => {
    active = false;
    return bytes;
  });
  await exportPagePdf(page, "report", () => active);
  expect(native.share).not.toHaveBeenCalled();
});

it("never shares empty or invalid native output", async () => {
  native.render.mockResolvedValueOnce(new Uint8Array());
  await expect(exportPagePdf(page, "report", current)).rejects.toThrow();
  expect(native.share).not.toHaveBeenCalled();
});
