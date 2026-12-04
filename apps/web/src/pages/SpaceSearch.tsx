import { Trans, useLingui } from "@lingui/react/macro";
import type { SearchHit } from "@rakazo/contracts";

export function SpaceSearchResults({
  floating,
  query,
  hits,
  loading,
  onEscape,
  onSelect,
}: {
  floating?: boolean;
  query: string;
  hits: SearchHit[];
  loading: boolean;
  onEscape: () => void;
  onSelect: (hit: SearchHit) => void;
}) {
  const { t } = useLingui();
  const sections = [
    { label: t`Bots`, hits: hits.filter((hit) => hit.kind === "conversation" && hit.botId) },
    { label: t`Groups`, hits: hits.filter((hit) => hit.kind === "conversation" && hit.groupId) },
    { label: t`Messages`, hits: hits.filter((hit) => hit.kind !== "conversation") },
  ];
  const pattern = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
  return (
    <div
      data-testid="space-search-results"
      className={
        floating
          ? "rk-scroll absolute inset-x-2.5 top-full z-30 -mt-1 max-h-[50vh] overflow-y-auto rounded-[14px] border border-border bg-popover p-1.5 shadow-pop"
          : "p-1.5"
      }
    >
      {loading || !hits.length ? (
        <div role="status" className="px-2.5 py-2 text-[13px] text-fg2">
          {loading ? <Trans>Searching…</Trans> : <Trans>No results</Trans>}
        </div>
      ) : (
        sections.map(({ label, hits }) =>
          hits.length ? (
            <div key={label} className="flex flex-col">
              <div className="px-2.5 py-1.5 text-xs text-fg2">{label}</div>
              {hits.map((hit) => {
                const key = `${hit.kind}-${hit.botId ?? hit.groupId}-${hit.messageId ?? hit.artifactId ?? hit.routineId ?? hit.url}`;
                const text = hit.kind === "conversation" ? hit.title : hit.snippet || hit.title;
                return (
                  <button
                    key={key}
                    data-space-search-hit=""
                    type="button"
                    onClick={() => onSelect(hit)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.preventDefault();
                      onEscape();
                    }}
                    title={text}
                    dir="auto"
                    className="h-9 truncate rounded-lg px-2.5 text-start text-sm text-popover-foreground hover:bg-accent focus-visible:bg-accent"
                  >
                    {text
                      .split(pattern)
                      .map((part, index) =>
                        index % 2 ? <strong key={`${index}-${part}`}>{part}</strong> : part,
                      )}
                  </button>
                );
              })}
            </div>
          ) : null,
        )
      )}
    </div>
  );
}
