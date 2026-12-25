import { useLingui } from "@lingui/react/macro";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import { LoaderCircle } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ArtifactTarget } from "../../lib/artifact-open";
import { newClientId } from "../../lib/client-id";
import { usePages } from "../../lib/pages";

export function ReplyPageDialog({
  target,
  messageId,
  includeCharts,
  onClose,
}: {
  target: ArtifactTarget & { memberGrant?: string };
  messageId: string;
  includeCharts: boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const pages = usePages();
  const [status, setStatus] = useState<"ready" | "saving" | "failed">("ready");
  const [clientNonce, setClientNonce] = useState(newClientId);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const saving = status === "saving";

  async function create() {
    if (!pages?.store.isCurrent() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus("saving");
    try {
      const page = await pages.store.client.pages.fromReply(
        { ...target, messageId, includeCharts, clientNonce },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || !pages.store.isCurrent()) return;
      pages.store.invalidate();
      onClose();
      pages.open(page.id, true);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof Error && "code" in error && error.code === "CONFLICT")
        setClientNonce(newClientId());
      setStatus("failed");
    } finally {
      request.current = null;
    }
  }

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !request.current) onClose();
      }}
    >
      <AlertDialogContent className="max-w-sm gap-4 rounded-2xl p-5">
        <div className="grid gap-2">
          <AlertDialogTitle>{t`Create a private page?`}</AlertDialogTitle>
          <AlertDialogDescription className="leading-relaxed">
            {includeCharts
              ? t`The page will include this reply’s text and charts. Anyone you share it with can inspect all chart data, including hidden columns.`
              : t`Only this reply’s text will be copied. Files and other messages stay in the chat.`}
          </AlertDialogDescription>
          {status === "failed" && (
            <p role="alert" className="text-sm text-destructive">{t`Could not create page`}</p>
          )}
        </div>
        <AlertDialogFooter className="mx-0 mb-0 flex-row justify-end border-0 bg-transparent p-0">
          <AlertDialogCancel disabled={saving}>{t`Cancel`}</AlertDialogCancel>
          <AlertDialogAction
            disabled={saving}
            onClick={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            {saving && <LoaderCircle className="size-4 animate-spin" />}
            {t`Create page`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
