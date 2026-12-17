import { Trans, useLingui } from "@lingui/react/macro";
import type { GithubRepositories } from "@rakazo/contracts";
import { Button, Input, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { ExternalLink, GitFork, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useSpaceRpc, useSpaceRpcCurrent } from "../../lib/space-rpc";

export function GithubRepositoryPicker({ connectionId }: { connectionId: string }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const current = useSpaceRpcCurrent();
  const id = useId();
  const generation = useRef(0);
  const [data, setData] = useState<GithubRepositories | null>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [saved, setSaved] = useState(false);
  const load = useCallback(
    async (repositoryId?: number | null) => {
      const attempt = ++generation.current;
      setBusy(true);
      setFailed(false);
      setSaved(false);
      try {
        const result =
          repositoryId === undefined
            ? await rpc.nativeConnectors.githubRepositories({ connectionId })
            : await rpc.nativeConnectors.selectGithubRepository({ connectionId, repositoryId });
        if (attempt !== generation.current || !current()) return;
        setData(result);
        setDraft(String(result?.selectedId ?? ""));
        setQuery("");
        setSaved(repositoryId !== undefined);
      } catch {
        if (attempt === generation.current && current()) setFailed(true);
      } finally {
        if (attempt === generation.current && current()) setBusy(false);
      }
    },
    [rpc, connectionId, current],
  );
  useEffect(() => {
    setData(undefined);
    void load();
    return () => {
      generation.current++;
    };
  }, [load]);
  if (data === null) return null;
  const unavailable =
    data?.selectedId != null && !data.repositories.some((row) => row.id === data.selectedId);
  const dirty = data && draft !== String(data.selectedId ?? "");
  const filter = query.trim().toLowerCase();
  return (
    <section aria-labelledby={id} aria-busy={busy} className="min-w-0 space-y-2 @md:ms-10">
      <div className="flex items-center justify-between gap-2">
        <h4 id={id} className="flex items-center gap-2 text-sm font-medium">
          <GitFork aria-hidden className="size-4" />
          <Trans>Working repository</Trans>
        </h4>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-muted-foreground"
          disabled={busy}
          onClick={() => void load()}
        >
          <RefreshCw aria-hidden className={busy ? "size-3.5 animate-spin" : "size-3.5"} />
          <Trans>Refresh</Trans>
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not verify repository access. Refresh to try again.</Trans>
        </p>
      ) : null}
      {data ? (
        <>
          {!failed && unavailable ? (
            <p role="alert" className="text-sm text-destructive">
              <Trans>The selected repository is no longer accessible.</Trans>
            </p>
          ) : null}
          {!failed && !data.contentsReadable ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Ask the GitHub App owner to enable Contents read access.</Trans>
            </p>
          ) : null}
          {!failed && !data.repositories.length ? (
            <p className="text-sm text-muted-foreground">
              <Trans>No repositories are available for this account.</Trans>
            </p>
          ) : null}
          {!failed && (data.repositories.length > 0 || unavailable) ? (
            <>
              {data.repositories.length > 10 ? (
                <Input
                  type="search"
                  aria-label={t`Search`}
                  placeholder={t`Search`}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-[1_1_12rem]">
                  <NativeSelect
                    className="w-full [&>select]:border-transparent [&>select]:bg-muted/70 [&>select]:focus-visible:ring-ring"
                    aria-labelledby={id}
                    value={draft}
                    disabled={busy}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setSaved(false);
                    }}
                  >
                    <NativeSelectOption value="">
                      <Trans>All authorized repositories</Trans>
                    </NativeSelectOption>
                    {unavailable ? (
                      <NativeSelectOption disabled value={String(data.selectedId)}>
                        <Trans>Unavailable</Trans>
                      </NativeSelectOption>
                    ) : null}
                    {data.repositories
                      .filter(
                        (row) =>
                          String(row.id) === draft || row.fullName.toLowerCase().includes(filter),
                      )
                      .map((row) => (
                        <NativeSelectOption key={row.id} value={String(row.id)}>
                          {row.fullName}
                        </NativeSelectOption>
                      ))}
                  </NativeSelect>
                </div>
                {dirty ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => void load(draft ? Number(draft) : null)}
                  >
                    {busy ? t`Saving…` : t`Save`}
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a
              href={data.manageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline"
            >
              <Trans>Manage access on GitHub</Trans>
              <ExternalLink aria-hidden className="size-3.5" />
            </a>
            {saved ? (
              <span role="status" className="text-xs font-medium text-success">
                <Trans>Saved</Trans>
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
