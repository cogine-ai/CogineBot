import type { BotHoldingSummary, BotHoldingWaitKind } from "@rakazo/contracts";

export type HoldingSummaryLabels = {
  stuck: (title: string) => string;
  holding: (count: number) => string;
  next: (time: string) => string;
  waitKind: (kind: BotHoldingWaitKind) => string;
};

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatHoldingNextTime(
  iso: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const hhmm = `${padTwo(parsed.getHours())}:${padTwo(parsed.getMinutes())}`;
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  if (sameDay) return hhmm;
  return `${parsed.getMonth() + 1}/${parsed.getDate()} ${hhmm}`;
}

export function formatHoldingSummaryLine(
  summary: BotHoldingSummary | null | undefined,
  labels: HoldingSummaryLabels,
  now: Date = new Date(),
): string | null {
  if (!summary) return null;
  if (summary.attentionTitle) {
    return labels.stuck(summary.attentionTitle);
  }
  if (summary.openCount <= 0) return null;
  const parts: string[] = [labels.holding(summary.openCount)];
  if (summary.waitKinds.length > 0) {
    parts.push(summary.waitKinds.map((kind) => labels.waitKind(kind)).join(" / "));
  }
  const next = formatHoldingNextTime(summary.nextWakeAt, now);
  if (next) {
    parts.push(labels.next(next));
  }
  return parts.join(" · ");
}
