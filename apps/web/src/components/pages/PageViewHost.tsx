import { useLingui } from "@lingui/react/macro";
import type { Bot, Group } from "@rakazo/contracts";
import { canOfferPageRoutine } from "@rakazo/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  PAGE_PARAM,
  PAGE_SHARE_PARAM,
  useMedia,
  usePageDetail,
  usePageDocument,
  usePages,
} from "../../lib/pages";
import { usePrivatePageMutation } from "../../lib/private-page-list";
import { errorCode } from "../../lib/user-error";
import { PageComments } from "./PageComments";
import { PageNotice } from "./PageNotice";
import { PageShareControl } from "./PageShareControl";
import type { PagePreview } from "./PageVersionHistory";
import { PageVersionHistory, RestoreVersion } from "./PageVersionHistory";
import { PageView } from "./PageView";

/** A private page over its chat, with that chat's composer docked at the bottom. */
export function PageViewHost({
  bots,
  groups,
}: {
  bots: readonly Pick<Bot, "id">[];
  groups: readonly Pick<Group, "id">[];
}) {
  const [search] = useSearchParams();
  const pageId = search.get(PAGE_PARAM);
  const pages = usePages();
  return pageId && pages ? (
    <OpenPage
      key={JSON.stringify([pages.scopeKey, pageId])}
      pageId={pageId}
      bots={bots}
      groups={groups}
    />
  ) : null;
}

function OpenPage({
  pageId,
  bots,
  groups,
}: {
  pageId: string;
  bots: readonly Pick<Bot, "id">[];
  groups: readonly Pick<Group, "id">[];
}) {
  const { t } = useLingui();
  const pages = usePages()!;
  const [search, setSearch] = useSearchParams();
  const { botId, groupId } = useParams();
  const navigate = useNavigate();
  const compact = useMedia("(pointer: coarse)");
  const sheet = useMedia("(pointer: coarse) and (min-width: 900px)");
  const [preview, setPreview] = useState<PagePreview>();
  const page = usePageDetail(pageId, preview?.item.version);
  const data = page.data;
  const [shareOpen, setShareOpen] = useState(false);
  const shareFromLibrary = search.has(PAGE_SHARE_PARAM);
  // A Page belongs to its recorded group, or to its bot when it has no group.
  // A missing/archived chat remains readable without borrowing another chat's composer.
  const target = data?.groupId
    ? `/app/g/${encodeURIComponent(data.groupId)}`
    : data?.botId
      ? `/app/${encodeURIComponent(data.botId)}`
      : null;
  const available = data?.groupId
    ? groups.some((group) => group.id === data.groupId)
    : Boolean(data?.botId && bots.some((bot) => bot.id === data.botId));
  const matches = Boolean(
    data &&
      !search.has("new-chat") &&
      (data.groupId ? groupId === data.groupId : !groupId && botId === data.botId),
  );
  const canReply = !preview && available && matches && pages.store.isCurrent();
  useEffect(() => {
    if (!target || !available || matches || !pages.store.isCurrent()) return;
    const next = new URLSearchParams({ [PAGE_PARAM]: pageId });
    if (shareFromLibrary) next.set(PAGE_SHARE_PARAM, "1");
    navigate({ pathname: target, search: next.toString() }, { replace: true });
  }, [target, available, matches, pages, navigate, pageId, shareFromLibrary]);
  const routinePage = canReply && data && canOfferPageRoutine(data) ? data : undefined;
  const viewer = usePageDocument(
    data?.code,
    sheet ? "background" : "card",
    canReply,
    canReply ? 72 : 0,
    data && JSON.stringify([data.id, data.version]),
    !!routinePage,
  );
  const rename = usePrivatePageMutation(
    (input: { pageId: string; title: string }) => pages.store.client.pages.rename(input),
    pageId,
  );
  const close = useCallback(
    () =>
      setSearch((current) => {
        const next = new URLSearchParams(current);
        next.delete(PAGE_PARAM);
        next.delete(PAGE_SHARE_PARAM);
        return next;
      }),
    [setSearch],
  );
  const setDock = useCallback(
    (node: HTMLDivElement | null) => pages.session.dock.set({ node }),
    [pages],
  );
  const replyEnabled = useRef(false);
  useLayoutEffect(() => {
    replyEnabled.current = canReply;
    pages.session.dock.set({
      page: canReply && data ? { id: data.id, title: data.title } : null,
      ...(!canReply ? { node: null } : {}),
    });
    return () => {
      replyEnabled.current = false;
      pages.session.dock.set({ page: null });
    };
  }, [pages, canReply, data?.id, data?.title]);
  const reply = useCallback(
    (text: unknown) => {
      if (replyEnabled.current && pages.store.isCurrent()) pages.session.offerReply(text);
    },
    [pages],
  );
  const failed = page.error !== undefined;
  const gone = failed && ["NOT_FOUND", "FORBIDDEN"].includes(errorCode(page.error) ?? "");
  return (
    <PageView
      open
      onOpenChange={(open) => {
        if (!open) {
          if (preview) setPreview(undefined);
          else close();
        }
      }}
      title={preview ? `v${preview.item.version} · ${preview.item.title}` : (data?.title ?? "")}
      preview={!!preview}
      comments={
        data && !failed ? (
          <PageComments
            key={data.version}
            pageId={pageId}
            version={data.version}
            compact={compact}
          />
        ) : undefined
      }
      history={
        !preview && data && data.currentVersion > 1 ? (
          <PageVersionHistory pageId={pageId} compact={compact} onSelect={setPreview} />
        ) : undefined
      }
      document={viewer.document}
      documentKey={viewer.documentKey}
      compact={compact}
      returnFocus={pages.session.restoreFocus}
      composer={canReply ? <div ref={setDock} /> : undefined}
      onReply={canReply ? reply : undefined}
      onCite={
        canReply && data
          ? (selection) => {
              if (replyEnabled.current && pages.store.isCurrent())
                pages.session.offerCitation(selection, data);
            }
          : undefined
      }
      routinePage={routinePage}
      renameError={rename.isError ? t`Could not rename this page. Try again.` : null}
      onRename={
        preview || !data || rename.isPending
          ? undefined
          : (title) => rename.mutate({ pageId, title })
      }
      share={
        preview
          ? (drawn) => (
              <RestoreVersion
                pageId={pageId}
                preview={preview}
                drawn={drawn && data?.version === preview.item.version}
                onFinish={() => setPreview(undefined)}
              />
            )
          : data
            ? (drawn) => (
                <PageShareControl
                  page={data}
                  drawn={drawn}
                  compact={compact}
                  open={shareOpen || shareFromLibrary}
                  onOpenChange={(open) => {
                    setShareOpen(open);
                    if (!open && shareFromLibrary)
                      setSearch(
                        (current) => {
                          const next = new URLSearchParams(current);
                          next.delete(PAGE_SHARE_PARAM);
                          return next;
                        },
                        { replace: true },
                      );
                  }}
                />
              )
            : undefined
      }
      notice={
        gone ? (
          <PageNotice
            title={t`This page isn't available`}
            detail={t`It may have been deleted, or it belongs to someone else.`}
            onClose={close}
          />
        ) : failed || viewer.failed ? (
          <PageNotice
            title={t`This page couldn't load`}
            detail={t`Check your connection and try again.`}
            onRetry={() => {
              if (failed) pages.store.invalidate(pageId);
              if (viewer.failed) viewer.retry();
            }}
            onClose={close}
          />
        ) : null
      }
    />
  );
}
