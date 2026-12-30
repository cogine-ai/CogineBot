export const MAX_READ_FILE_SCAN_BYTES = 2_000_000;

export type ReadFileRangeArgs = {
  startLine?: number;
  endLine?: number;
};

export type ParsedReadFileRange =
  | { ok: true; range?: { startLine: number; endLine?: number } }
  | { ok: false; error: string };

function parsePositiveInt(value: unknown, allowEofSentinel = false): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  if (allowEofSentinel && (value === 0 || value === -1)) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return null;
  return value;
}

export function parseReadFileLineRange(args: Record<string, unknown>): ParsedReadFileRange {
  const startLine = parsePositiveInt(args.startLine);
  const endLine = parsePositiveInt(args.endLine, true);
  if (startLine === null) {
    return {
      ok: false,
      error:
        "startLine must be a positive integer (1-indexed), or omit startLine/endLine to read the whole file",
    };
  }
  if (endLine === null) {
    return {
      ok: false,
      error:
        "endLine must be a positive integer (1-indexed), or omit endLine to read to end of file",
    };
  }
  if (startLine === undefined && endLine === undefined) {
    return { ok: true };
  }
  const effectiveStart = startLine ?? 1;
  if (endLine !== undefined && endLine < effectiveStart) {
    return { ok: false, error: "endLine must be greater than or equal to startLine" };
  }
  return {
    ok: true,
    range: {
      startLine: effectiveStart,
      ...(endLine !== undefined ? { endLine } : {}),
    },
  };
}

export type SlicedFileLines =
  | {
      ok: true;
      content: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      truncated: boolean;
      nextStartLine?: number;
    }
  | {
      ok: false;
      error: string;
      line: number;
      lineBytes: number;
      maxBytes: number;
      totalLines: number;
    };

const encoder = new TextEncoder();

export function sliceUtf8FileLines(
  text: string,
  range: { startLine: number; endLine?: number },
  maxBytes: number,
): SlicedFileLines {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  const totalLines = lines.length;
  if (totalLines === 0 || range.startLine > totalLines) {
    return {
      ok: true,
      content: "",
      startLine: range.startLine,
      endLine: Math.min(range.endLine ?? totalLines, totalLines),
      totalLines,
      truncated: false,
    };
  }

  const targetEnd = Math.min(range.endLine ?? totalLines, totalLines);
  const collected: string[] = [];
  let usedBytes = 0;
  let lastLine = range.startLine - 1;
  let truncatedByBytes = false;

  for (let lineNo = range.startLine; lineNo <= targetEnd; lineNo += 1) {
    const line = lines[lineNo - 1] ?? "";
    const sepBytes = collected.length > 0 ? 1 : 0;
    const lineBytes = encoder.encode(line).byteLength;
    if (usedBytes + sepBytes + lineBytes > maxBytes) {
      if (collected.length === 0) {
        return {
          ok: false,
          error: `line ${lineNo} is ${lineBytes} bytes, exceeding the ${maxBytes}-byte read_file limit; use shell to inspect a byte slice`,
          line: lineNo,
          lineBytes,
          maxBytes,
          totalLines,
        };
      }
      truncatedByBytes = true;
      break;
    }
    collected.push(line);
    usedBytes += sepBytes + lineBytes;
    lastLine = lineNo;
  }

  const hasMoreInFile = lastLine < totalLines;
  const truncated = truncatedByBytes || hasMoreInFile;
  return {
    ok: true,
    content: collected.join("\n"),
    startLine: range.startLine,
    endLine: Math.max(lastLine, range.startLine),
    totalLines,
    truncated,
    ...(truncated && lastLine < totalLines ? { nextStartLine: lastLine + 1 } : {}),
  };
}
