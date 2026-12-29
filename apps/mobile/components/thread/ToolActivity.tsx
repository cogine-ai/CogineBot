import type { MessageBlock } from "@rakazo/contracts";
import {
  formatToolActivityDuration,
  LIVE_TOOL_STEP_WINDOW,
  toolStepCount,
  toolStepStatus,
  workToolLabel,
} from "@rakazo/core";
import { useState } from "react";
import { Text, View } from "react-native";
import { useI18n } from "../../lib/i18n";
import { useMobileTokens } from "../../lib/native";
import { NativeDisclosure } from "../native-disclosure";
import { NativeSymbol } from "../native-symbol";

const indicators = {
  working: { ios: "clock", android: "time-outline", color: "warning", label: "Working…" },
  succeeded: {
    ios: "checkmark.circle",
    android: "checkmark-circle-outline",
    color: "success",
    label: "Done",
  },
  failed: {
    ios: "xmark.circle",
    android: "close-circle-outline",
    color: "destructive",
    label: "Failed",
  },
  stopped: {
    ios: "stop.circle",
    android: "stop-circle-outline",
    color: "mutedForeground",
    label: "Stopped",
  },
  unknown: {
    ios: "questionmark.circle",
    android: "help-circle-outline",
    color: "mutedForeground",
    label: "Result unknown",
  },
} as const;

type ToolActivityProps = { block: Extract<MessageBlock, { kind: "steps" }>; live: boolean };

export function ToolActivity({ block, live }: ToolActivityProps) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [expanded, setExpanded] = useState(live);
  const { steps } = block;
  const hidden = live ? Math.max(0, steps.length - LIVE_TOOL_STEP_WINDOW) : 0;
  const summary = [
    t("Tool calls"),
    toolStepCount(steps),
    live ? t("Working…") : formatToolActivityDuration(block.durationMs),
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <NativeDisclosure label={summary} expanded={expanded} onExpandedChange={setExpanded}>
      {expanded ? (
        <View style={{ paddingStart: 16, gap: 8 }}>
          {hidden > 0 ? (
            <Text style={{ fontSize: 13, color: tokens.mutedForeground }}>
              {t("Earlier steps")} · {hidden}
            </Text>
          ) : null}
          {steps.slice(hidden).map((step, offset) => {
            const index = hidden + offset;
            const status = toolStepStatus(step, live && index === steps.length - 1);
            const indicator = indicators[status];
            const workLabel = workToolLabel(step.label);
            const label = workLabel ? t(workLabel) : step.label;
            const text = step.count > 1 ? `${label} ×${step.count}` : label;
            return (
              <View
                key={index}
                accessible
                accessibilityLabel={`${text}, ${t(indicator.label)}`}
                style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <NativeSymbol
                  ios={indicator.ios}
                  android={indicator.android}
                  color={tokens[indicator.color]}
                  size={15}
                />
                <Text
                  style={{
                    flexShrink: 1,
                    fontSize: 15,
                    color: status === "working" ? tokens.foreground : tokens.mutedForeground,
                  }}
                >
                  {text}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </NativeDisclosure>
  );
}
