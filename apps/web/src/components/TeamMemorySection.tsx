import { useLingui } from "@lingui/react/macro";
import { useTeamMemory } from "@rakazo/chat-ui/team-memory";
import type { TeamMemoryChange } from "@rakazo/contracts";
import { Button, Textarea } from "@rakazo/ui-web";
import { useCallback } from "react";
import { useSpaceRpc } from "../lib/space-rpc";

export function TeamMemorySection({ spaceId, botId }: { spaceId: string; botId?: string }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const request = useCallback(
    async (action?: TeamMemoryChange["action"]) =>
      action
        ? rpc.bots.changeTeamMemory({ spaceId, botId, action })
        : rpc.bots.teamMemory({ spaceId, botId }),
    [rpc, spaceId, botId],
  );
  const { data, draft, setDraft, busy, failed, commit, save, reload } = useTeamMemory(request);
  const label = botId ? t`Bot memory` : t`Space memory`;
  if (!data && !failed) return null;
  return (
    <section aria-label={label} className="space-y-2 border-t border-sidebar-border py-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-medium">{label}</h3>
        {data?.editable && !draft && (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t`Edit ${label}`}
            onClick={() => setDraft({ content: data.content })}
          >{t`Edit`}</Button>
        )}
      </div>
      {data && !draft && data.content && (
        <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words">{data.content}</p>
      )}
      {draft && (
        <>
          <Textarea
            aria-label={draft.id ? t`Suggestion` : label}
            rows={draft.id ? 3 : 6}
            maxLength={draft.id ? 300 : 32000}
            value={draft.content}
            disabled={busy}
            onChange={(event) => setDraft({ ...draft, content: event.target.value })}
          />
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setDraft(undefined)}
            >{t`Cancel`}</Button>
            <Button
              size="sm"
              disabled={busy || Boolean(draft.id && !draft.content.trim())}
              onClick={save}
            >
              {draft.id ? t`Approve` : t`Save`}
            </Button>
          </div>
        </>
      )}
      {!draft && data?.suggestions.length ? (
        <>
          <h4 className="font-medium">{t`Suggestions`}</h4>
          {data.suggestions.map(({ id, sentence }) => (
            <div key={id} className="space-y-1">
              <p>{sentence}</p>
              <div className="flex justify-end gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => commit({ kind: "decline", id })}
                >{t`Decline`}</Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDraft({ id, content: sentence })}
                >{t`Edit`}</Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => commit({ kind: "approve", id })}
                >{t`Approve`}</Button>
              </div>
            </div>
          ))}
        </>
      ) : null}
      {failed && (
        <div role="alert">
          {t`Couldn’t update memory.`}{" "}
          <Button size="sm" variant="ghost" disabled={busy} onClick={reload}>
            {draft ? t`Discard and reload` : t`Retry`}
          </Button>
        </div>
      )}
    </section>
  );
}
