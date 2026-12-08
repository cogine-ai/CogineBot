import { Trans } from "@lingui/react/macro";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
} from "@rakazo/ui-web";
import { useState } from "react";

export function DisconnectProviderButton({
  disconnectName,
  disabled,
  pending,
  onDisconnect,
  className,
}: {
  disconnectName: string;
  disabled: boolean;
  pending: boolean;
  onDisconnect: () => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        render={<Button type="button" variant="outline" size="sm" className={className} />}
        disabled={disabled}
      >
        {pending ? <Trans>Disconnecting…</Trans> : <Trans>Disconnect</Trans>}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <Trans>Disconnect {disconnectName}?</Trans>
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              setOpen(false);
              onDisconnect();
            }}
          >
            <Trans>Disconnect</Trans>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
