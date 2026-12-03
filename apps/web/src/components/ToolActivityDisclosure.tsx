import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { workToolLabel } from "@rakazo/core";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { formatToolActivityDuration, toolStepCount } from "../lib/tool-activity-view";

type ToolStep = Extract<ThreadMessage["blocks"][number], { kind: "steps" }>["steps"][number];

function useWorkToolLabel() {
  const { t } = useLingui();
  return (label: string) => {
    switch (workToolLabel(label)) {
      case "Read work session":
        return t`Read work session`;
      case "List work sessions":
        return t`List work sessions`;
      case "Start work session":
        return t`Start work session`;
      case "Send message to work session":
        return t`Send message to work session`;
      case "Wait for work session":
        return t`Wait for work session`;
      case "Stop work session":
        return t`Stop work session`;
      case "Organize work session":
        return t`Organize work session`;
      case "Delegate work":
        return t`Delegate work`;
      case "Check delegated work":
        return t`Check delegated work`;
      case "Cancel delegated work":
        return t`Cancel delegated work`;
      case "View pull request":
        return t`View pull request`;
      case "Open pull request":
        return t`Open pull request`;
      case "Read CI logs":
        return t`Read CI logs`;
      case "Use a work tool":
        return t`Use a work tool`;
      default:
        return label;
    }
  };
}

/** While a run is live, only the most recent steps are listed so a long run does not push the chat down. */
export const LIVE_TOOL_STEP_WINDOW = 6;

export function ToolSteps({
  steps,
  currentIndex,
  limit,
}: {
  steps: readonly ToolStep[];
  currentIndex?: number;
  /** Show only the last `limit` steps, with a count of the earlier ones above them. */
  limit?: number;
}) {
  const displayLabel = useWorkToolLabel();
  const presentations = {
    working: { glyph: "◷", color: "text-warning", label: <Trans>Working…</Trans> },
    succeeded: { glyph: "✓", color: "text-success", label: <Trans>Succeeded</Trans> },
    failed: { glyph: "×", color: "text-destructive", label: <Trans>Failed</Trans> },
    stopped: { glyph: "■", color: "text-muted-foreground", label: <Trans>Stopped</Trans> },
    unknown: { glyph: "–", color: "text-muted-foreground", label: <Trans>Result unknown</Trans> },
  };
  const hidden = limit !== undefined && steps.length > limit ? steps.length - limit : 0;
  const shown = hidden > 0 ? steps.slice(hidden) : steps;
  return (
    <div className="space-y-0.5" data-testid="tool-rows">
      {hidden > 0 ? (
        <div className="text-[12px] leading-5 text-muted-foreground" data-testid="tool-rows-hidden">
          <Plural value={hidden} one="+# earlier step" other="+# earlier steps" />
        </div>
      ) : null}
      {shown.map((step, offset) => {
        const label = displayLabel(step.label);
        const index = hidden + offset;
        const outcomes = step.outcomes;
        const outcome = outcomes?.failed
          ? "failed"
          : outcomes?.stopped
            ? "stopped"
            : outcomes?.succeeded === step.count
              ? "succeeded"
              : "unknown";
        const settled =
          (outcomes?.succeeded ?? 0) + (outcomes?.failed ?? 0) + (outcomes?.stopped ?? 0);
        const isCurrent = index === currentIndex && (outcome === "unknown" || settled < step.count);
        const presentation = presentations[isCurrent ? "working" : outcome];
        return (
          <div key={index} className="flex min-w-0 items-center gap-2 leading-5">
            <span
              className={`text-[12px] ${presentation.color}`}
              style={{ animation: isCurrent ? "rkPulse 1.2s ease-in-out infinite" : undefined }}
            >
              <span aria-hidden>{presentation.glyph}</span>
              <span role="status" className="sr-only">
                {presentation.label}
              </span>
            </span>
            <span
              className={`min-w-0 flex-1 truncate text-[13px] ${
                isCurrent ? "text-foreground" : "text-muted-foreground"
              }`}
              title={label}
            >
              {label}
              {step.count > 1 ? ` ×${step.count}` : ""}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The tool-activity card. It starts open while the run is live and folds when the run
 * ends: the `key` swap remounts the element, so `open` restarts from `live`. A manual
 * collapse during the run holds, because React only rewrites `open` when the prop
 * changes, and it stays `true` for the whole run.
 */
export function ToolActivityDisclosure({
  live,
  stepCount,
  durationMs,
  children,
}: {
  live: boolean;
  stepCount: number;
  durationMs?: number;
  children: ReactNode;
}) {
  const duration = formatToolActivityDuration(durationMs);
  return (
    <details
      key={live ? "working" : "actions"}
      open={live}
      data-testid="tool-activity"
      data-live={live || undefined}
      className="group"
    >
      <summary
        className={`flex min-h-6 w-fit cursor-pointer list-none items-center gap-1 rounded-md py-0.5 pe-1.5 text-[13px] font-medium outline-none hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
          live ? "text-foreground/75" : "text-muted-foreground"
        }`}
      >
        <ChevronRight
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className="transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
        />
        {live ? (
          <Plural value={stepCount} one="Working… · # tool" other="Working… · # tools" />
        ) : (
          <>
            <Plural value={stepCount} one="# tool" other="# tools" />
            {duration ? ` · ${duration}` : null}
          </>
        )}
      </summary>
      <div className="ms-[7px] mt-0.5 border-s border-border ps-3">{children}</div>
    </details>
  );
}

/**
 * A tools-only message: a plain muted line between messages, not a chat bubble.
 */
export function StandaloneToolActivity({
  live,
  steps,
  stepCount,
  durationMs,
  aligned = false,
}: {
  live: boolean;
  steps: readonly ToolStep[];
  stepCount: number;
  durationMs?: number;
  aligned?: boolean;
}) {
  return (
    <div className="flex justify-start" dir="ltr" data-testid="tool-activity-line">
      <div className={aligned ? "max-w-full min-w-0" : "max-w-[74%] min-w-0 ps-1"}>
        <ToolActivityDisclosure live={live} stepCount={stepCount} durationMs={durationMs}>
          <ToolSteps
            steps={steps}
            currentIndex={live ? steps.length - 1 : undefined}
            limit={live ? LIVE_TOOL_STEP_WINDOW : undefined}
          />
        </ToolActivityDisclosure>
      </div>
    </div>
  );
}

/** A bot message whose only visible blocks are tool cards: one slim line per card, no bubble. */
export function ToolOnlyNarration({
  blocks,
  live,
  aligned = false,
}: {
  blocks: readonly ThreadMessage["blocks"][number][];
  live: boolean;
  aligned?: boolean;
}) {
  return (
    <>
      {blocks.map((block, i) =>
        block.kind === "steps" ? (
          <StandaloneToolActivity
            key={i}
            live={live}
            aligned={aligned}
            steps={block.steps}
            stepCount={toolStepCount(block.steps)}
            durationMs={block.durationMs}
          />
        ) : null,
      )}
    </>
  );
}
