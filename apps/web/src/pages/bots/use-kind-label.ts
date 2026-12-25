import { useLingui } from "@lingui/react/macro";
import type { BotExchange } from "@rakazo/contracts";
export function useKindLabel() {
  const { t } = useLingui();
  const labels = {
    request: t`Requested help`,
    question: t`Asked`,
    status: t`Progress`,
    result: t`Result`,
    stopped: t`Automatic collaboration stopped`,
    fyi: t`Update`,
    dispatch: t`Sent task`,
    handoff: t`Handed over`,
  };
  return (event: BotExchange) =>
    event.initiator === "owner" ? t`Reassigned by owner` : labels[event.kind];
}
