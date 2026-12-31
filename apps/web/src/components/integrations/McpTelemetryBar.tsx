import { Plural, Trans } from "@lingui/react/macro";
import type { McpServerTelemetry } from "@rakazo/contracts";
import { Activity } from "lucide-react";

function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function McpTelemetryBar({
  telemetry,
  className,
}: {
  telemetry?: McpServerTelemetry;
  className?: string;
}) {
  if (!telemetry || telemetry.calls24h <= 0) return null;
  const successRate = Math.round((telemetry.succeeded24h / telemetry.calls24h) * 100);
  const latencyLabel = formatLatency(telemetry.avgLatencyMs);
  const hasFailures = telemetry.failed24h > 0;
  return (
    <div
      data-testid="mcp-telemetry-bar"
      title={telemetry.lastCalledAt ?? undefined}
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground${className ? ` ${className}` : ""}`}
    >
      <Activity className="size-3 shrink-0" aria-hidden="true" />
      <span>
        <Trans>
          24h: <Plural value={telemetry.calls24h} one="# call" other="# calls" />
        </Trans>
      </span>
      <span aria-hidden="true">·</span>
      <span className={hasFailures ? "font-medium text-warning" : "text-success"}>
        <Trans>{successRate}% ok</Trans>
      </span>
      {hasFailures ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-destructive">
            <Trans>{telemetry.failed24h} failed</Trans>
          </span>
        </>
      ) : null}
      {telemetry.avgLatencyMs !== null ? (
        <>
          <span aria-hidden="true">·</span>
          <span>
            <Trans>avg {latencyLabel}</Trans>
          </span>
        </>
      ) : null}
    </div>
  );
}
