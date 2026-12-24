import { useLingui } from "@lingui/react/macro";

export function useT3SessionLabels() {
  const { t } = useLingui();
  return {
    idle: t`Created`,
    stopped: t`Stopped`,
    running: t`In progress`,
    blocked: t`Blocked`,
    completed: t`Completed`,
    failed: t`Failed`,
  };
}
