import { Trans } from "@lingui/react/macro";
import type { ComputerReleaseReason } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useRef, useState } from "react";

export function ComputerReleaseActions({
  takeoverRequested,
  onRelease,
}: {
  takeoverRequested: boolean;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
}) {
  const [releasing, setReleasing] = useState(false);
  const pending = useRef(false);
  async function release(reason: ComputerReleaseReason) {
    if (pending.current) return;
    pending.current = true;
    setReleasing(true);
    try {
      await onRelease(reason);
    } finally {
      pending.current = false;
      setReleasing(false);
    }
  }
  return (
    <div className="flex items-center gap-2">
      {takeoverRequested ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={releasing}
          onClick={() => void release("skipped")}
        >
          <Trans>Skip</Trans>
        </Button>
      ) : null}
      <Button type="button" size="sm" disabled={releasing} onClick={() => void release("done")}>
        <Trans>I’m done</Trans>
      </Button>
    </div>
  );
}
