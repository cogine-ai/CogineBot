import { beforeEach, expect, it, vi } from "vitest";
import { clearAbandonedDocumentExport, shareDocument } from "./document-export";
import { exportMemoryMarkdown } from "./memory-export";

const io = vi.hoisted(() => ({
  platform: { OS: "ios" },
  app: { currentState: "active" },
  pick: vi.fn(),
  available: vi.fn(),
  share: vi.fn(),
  create: vi.fn(),
  write: vi.fn(),
  removeFolder: vi.fn(),
  exists: false,
  removeFile: vi.fn(),
}));

vi.mock("react-native", () => ({ Platform: io.platform, AppState: io.app }));
vi.mock("expo-sharing", () => ({ isAvailableAsync: io.available, shareAsync: io.share }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache" },
  Directory: class {
    static pickDirectoryAsync = io.pick;
    get exists() {
      return io.exists;
    }
    create = io.create;
    delete = io.removeFolder;
  },
  File: class {
    constructor(
      _folder: unknown,
      readonly uri: string,
    ) {}
    create = vi.fn();
    write = io.write;
  },
}));

const current = () => true;

beforeEach(() => {
  vi.resetAllMocks();
  io.platform.OS = "ios";
  io.app.currentState = "active";
  io.exists = false;
  io.available.mockResolvedValue(true);
});

it("cleans an abandoned iOS export after restart without touching an active share", async () => {
  clearAbandonedDocumentExport();
  expect(io.removeFolder).not.toHaveBeenCalled();
  io.exists = true;
  clearAbandonedDocumentExport();
  expect(io.removeFolder).toHaveBeenCalledOnce();
  io.exists = false;
  io.removeFolder.mockClear();
  io.share.mockImplementationOnce(async () => {
    io.exists = true;
    clearAbandonedDocumentExport();
    expect(io.removeFolder).not.toHaveBeenCalled();
  });
  await exportMemoryMarkdown("memory.md", "note", current);
  expect(io.removeFolder).toHaveBeenCalledOnce();
  io.removeFolder.mockClear();
  io.platform.OS = "android";
  clearAbandonedDocumentExport();
  expect(io.removeFolder).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps iOS Markdown only until the system sheet settles (failed %s)",
  async (fail) => {
    io.share.mockImplementation(async () => {
      expect(io.write).toHaveBeenCalledWith("文档");
      expect(io.removeFolder).not.toHaveBeenCalled();
      if (fail) throw new Error("share");
    });
    const result = exportMemoryMarkdown("memory.md", "文档", current);
    if (fail) await expect(result).rejects.toThrow("share");
    else await result;
    expect(io.share).toHaveBeenCalledWith("memory.md", { mimeType: "text/markdown" });
    expect(io.removeFolder).toHaveBeenCalledOnce();
  },
);

it("uses a temporary JSON file on iOS and only the chosen directory on Android", async () => {
  const content = JSON.stringify({ version: 1, bot: { name: "研究" } });
  const name = "research-export.json";
  await shareDocument(name, content, "application/json", current);
  expect(io.share).toHaveBeenCalledExactlyOnceWith(name, { mimeType: "application/json" });
  expect(io.removeFolder).toHaveBeenCalledOnce();
  io.platform.OS = "android";
  const createFile = vi.fn(() => ({ write: io.write, delete: io.removeFile }));
  io.pick.mockResolvedValue({ createFile });
  await shareDocument(name, content, "application/json", current);
  expect(createFile).toHaveBeenCalledExactlyOnceWith(name, "application/json");
  expect(io.write).toHaveBeenNthCalledWith(2, content);
  expect(io.share).toHaveBeenCalledOnce();
});

it("keeps the PDF private until sharing and protects it from overlapping Markdown exports", async () => {
  const pdf = new TextEncoder().encode("%PDF-1.7");
  io.share.mockImplementationOnce(async () => {
    expect(io.write).toHaveBeenCalledExactlyOnceWith(pdf);
    await expect(exportMemoryMarkdown("memory.md", "note", current)).rejects.toThrow(
      "Sharing in progress",
    );
    expect(io.removeFolder).not.toHaveBeenCalled();
  });
  await shareDocument("report.pdf", pdf, "application/pdf", current);
  expect(io.share).toHaveBeenCalledExactlyOnceWith("report.pdf", { mimeType: "application/pdf" });
  expect(io.removeFolder).toHaveBeenCalledOnce();
});

it("does not materialize private Markdown after the scope or foreground changed", async () => {
  let valid = true;
  io.available.mockImplementationOnce(async () => {
    valid = false;
    return true;
  });
  await exportMemoryMarkdown("memory.md", "draft", () => valid);
  io.available.mockImplementationOnce(async () => {
    io.app.currentState = "background";
    return true;
  });
  await exportMemoryMarkdown("memory.md", "draft", current);
  expect(io.create).not.toHaveBeenCalled();
  expect(io.share).not.toHaveBeenCalled();
});

it("writes only to the Android folder the user picked and removes a partial file on error", async () => {
  io.platform.OS = "android";
  const createFile = vi.fn(() => ({ write: io.write, delete: io.removeFile }));
  io.pick.mockResolvedValue({ createFile });
  await exportMemoryMarkdown("space-memory.md", "latest", current);
  expect(createFile).toHaveBeenCalledWith("space-memory.md", "text/markdown");
  expect(io.write).toHaveBeenCalledWith("latest");
  expect(io.removeFile).not.toHaveBeenCalled();
  io.write.mockImplementationOnce(() => {
    throw new Error("write");
  });
  await expect(exportMemoryMarkdown("memory.md", "text", current)).rejects.toThrow("write");
  expect(io.removeFile).toHaveBeenCalledOnce();
  expect(io.share).not.toHaveBeenCalled();
  expect(io.create).not.toHaveBeenCalled();
});

it("does not export after the Android picker is cancelled or the user changes", async () => {
  io.platform.OS = "android";
  const createFile = vi.fn();
  let valid = true;
  io.pick.mockRejectedValueOnce(
    Object.assign(new Error("cancelled"), { code: "ERR_PICKER_CANCELLED" }),
  );
  await exportMemoryMarkdown("memory.md", "text", current);
  io.pick.mockImplementationOnce(async () => {
    valid = false;
    return { createFile };
  });
  await exportMemoryMarkdown("memory.md", "text", () => valid);
  expect(createFile).not.toHaveBeenCalled();
  expect(io.write).not.toHaveBeenCalled();
});
