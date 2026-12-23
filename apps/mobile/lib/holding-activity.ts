import type { HoldingActivity } from "@rakazo/contracts";
import { t } from "./i18n";

export function closedTitle(outcome?: string | null) {
  if (outcome?.startsWith("handed_off:")) return t("Transferred");
  if (outcome?.startsWith("dropped:")) return t("Cancelled");
  return t("Completed");
}

export function activityTitle({
  kind,
  label,
  status,
}: Pick<HoldingActivity, "kind" | "label" | "status">) {
  const names = {
    added: t("Created"),
    paused: t("Paused"),
    closed: closedTitle(label),
    looked: t("Checked"),
    wake: t("Resumed"),
    run: status === "waiting_input" ? t("Needs you") : t("Run"),
    t3_started: t("T3 started"),
    t3_ended: t("T3 ended"),
  };
  const title = names[kind];
  if (!label) return title;
  if (kind === "t3_started" || kind === "t3_ended") return `${title} · ${label}`;
  if (kind !== "closed" || label.startsWith("handed_off: Reassigned by Owner to ")) return title;
  const summary = label.replace(/^(?:done|handed_off|dropped):\s*/, "");
  return summary ? `${title} · ${summary}` : title;
}
