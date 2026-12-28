import { inferAttachmentMimeType } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { filterPickedAttachments } from "./pick-attachments-filter.js";

describe("filterPickedAttachments", () => {
  it("accepts ZIP and Excel while skipping unsupported mime types and oversize files", () => {
    const result = filterPickedAttachments(0, [
      {
        name: "notes.txt",
        mimeType: "text/plain",
        size: 12,
        contentBase64: "aGVsbG8=",
      },
      {
        name: "bundle.zip",
        mimeType: inferAttachmentMimeType("bundle.zip", "application/x-zip-compressed"),
        size: 12,
        contentBase64: "UEsDBA==",
      },
      ...[
        ["table.xls", "application/vnd.ms-excel"],
        ["table.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ].map(([name, mimeType]) => ({
        name: name!,
        mimeType: mimeType!,
        size: 12,
        contentBase64: "UEsDBA==",
      })),
      {
        name: "payload.exe",
        mimeType: inferAttachmentMimeType("payload.exe", "application/x-msdownload"),
        size: 12,
        contentBase64: "aGVsbG8=",
      },
      {
        name: "big.pdf",
        mimeType: "application/pdf",
        size: 10 * 1024 * 1024 + 1,
        contentBase64: "aGVsbG8=",
      },
    ]);
    expect(result.attachments.map((item) => item.name)).toEqual([
      "notes.txt",
      "bundle.zip",
      "table.xls",
      "table.xlsx",
    ]);
    expect(result.skipped.map((item) => item.name)).toEqual(["payload.exe", "big.pdf"]);
  });

  it("accepts plain-text script and config attachments while skipping svg and binaries", () => {
    const result = filterPickedAttachments(0, [
      {
        name: "read_x.py",
        mimeType: inferAttachmentMimeType("read_x.py", "text/x-python"),
        size: 12,
        contentBase64: "cHJpbnQoMSk=",
      },
      {
        name: "deploy.sh",
        mimeType: inferAttachmentMimeType("deploy.sh", ""),
        size: 12,
        contentBase64: "ZWNobyBoaQ==",
      },
      {
        name: "index.ts",
        mimeType: inferAttachmentMimeType("index.ts", "video/mp2t"),
        size: 12,
        contentBase64: "ZXhwb3J0IHt9",
      },
      {
        name: "config.yaml",
        mimeType: inferAttachmentMimeType("config.yaml", "application/x-yaml"),
        size: 12,
        contentBase64: "YTogMQ==",
      },
      {
        name: "vector.svg",
        mimeType: inferAttachmentMimeType("vector.svg", "image/svg+xml"),
        size: 12,
        contentBase64: "PHN2Zz4=",
      },
      {
        name: "payload.exe",
        mimeType: inferAttachmentMimeType("payload.exe", "application/x-msdownload"),
        size: 12,
        contentBase64: "aGVsbG8=",
      },
    ]);
    expect(result.attachments.map((item) => [item.name, item.mimeType])).toEqual([
      ["read_x.py", "text/plain"],
      ["deploy.sh", "text/plain"],
      ["index.ts", "text/plain"],
      ["config.yaml", "text/plain"],
    ]);
    expect(result.skipped.map((item) => item.name)).toEqual(["vector.svg", "payload.exe"]);
  });

  it("assigns distinct ids to duplicate files", () => {
    const candidate = {
      name: "notes.txt",
      mimeType: "text/plain",
      size: 12,
      contentBase64: "aGVsbG8=",
    };
    const result = filterPickedAttachments(0, [candidate, candidate]);
    expect(new Set(result.attachments.map((attachment) => attachment.id)).size).toBe(2);
    const replacement = filterPickedAttachments(1, [candidate]).attachments[0]!;
    expect(replacement.id).not.toBe(result.attachments[1]!.id);
    expect(replacement).toMatchObject({ name: "notes.txt", size: 12 });
  });
});
