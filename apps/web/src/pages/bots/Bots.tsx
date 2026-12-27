import type { CSSProperties } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { selectedSpaceId, subscribeSelectedSpace } from "../../lib/rpc";
import { Detail } from "./Detail";
import { Floor } from "./Floor";
import { forItem } from "./flow";
import { Sky, skyPalette } from "./Sky";
import { Toolbar } from "./Toolbar";
import { useWorkbench } from "./use-workbench";
import "./bots.css";

export function BotsPage() {
  const space = useSyncExternalStore(subscribeSelectedSpace, selectedSpaceId);
  return <Workbench key={space} />;
}

function Workbench() {
  const { snapshot, starts, reload, failed } = useWorkbench();
  const [replayIds, setReplayIds] = useState<Set<string>>();
  const [selected, setSelected] = useState<string>();
  const [requestId, setRequestId] = useState<string>();
  const [caughtUp, setCaughtUp] = useState(false);
  const [exiting, setExiting] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  const [target, setTarget] = useState<{ id: string }>();
  const [theme, setTheme] = useState<string>();
  const today = useMemo(
    () => snapshot?.exchanges.filter((e) => e.at >= snapshot.dayStart) ?? [],
    [snapshot],
  );
  // Freeze the timeline, not delivery status. A queued return can still be
  // revoked after replay starts. Leave replay if its records leave scope.
  const recording = useMemo(() => {
    if (!replayIds) return;
    const events = today.filter((e) => replayIds.has(e.id));
    return events.length === replayIds.size ? events : undefined;
  }, [today, replayIds]);
  useEffect(() => {
    if (replayIds && !recording) setReplayIds(undefined);
  }, [replayIds, recording]);
  // Restore the full floor immediately, keeping only the inert panel until its exit ends.
  const detailId = selected ?? exiting;
  const selectedItem = snapshot?.items.find((item) => item.id === detailId);
  const question = snapshot?.questions.find((q) =>
    requestId ? q.messageId === requestId : (q.itemId ?? q.messageId) === detailId,
  );
  const botId = selectedItem?.botId ?? question?.botId;
  const related = useMemo(
    () => (selectedItem && snapshot ? forItem(snapshot.exchanges, selectedItem.id) : []),
    [selectedItem, snapshot],
  );
  const peers = new Set([botId, ...related.flatMap((e) => [e.from, e.to])]);
  const focused = botId ? selected : undefined;
  const visible = focused ? snapshot?.bots.filter((bot) => peers.has(bot.id)) : snapshot?.bots;
  const select = (id?: string) => {
    const request =
      snapshot?.questions.find((q) => q.messageId === id) ??
      snapshot?.questions.find((q) => q.itemId === id);
    setExiting(id ? undefined : selected);
    setRequestId(request?.messageId);
    setCaughtUp(false);
    setSelected(request?.itemId ?? id);
  };
  useLayoutEffect(() => {
    if (!exiting) return;
    const animations = panel.current?.getAnimations() ?? [];
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setExiting(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [exiting]);
  // Move only when an authoritative refresh removes this exact question,
  // including an answer from another device. A normal task stays selected.
  useLayoutEffect(() => {
    if (!requestId || !snapshot || question || failed) return;
    const next = snapshot.questions[0];
    setSelected(next?.itemId ?? next?.messageId);
    setRequestId(next?.messageId);
    setCaughtUp(!next);
  }, [snapshot, question, requestId, failed]);
  useEffect(() => {
    if (!selected || !snapshot || requestId) return;
    const moved = snapshot.exchanges.find((e) => e.sourceItemId === selected);
    if (moved) setSelected(moved.itemId);
    else if (!botId) setSelected(undefined);
  }, [snapshot, selected, botId, requestId]);
  return (
    <main
      style={skyPalette as CSSProperties}
      data-theme={theme}
      className="wb-world flex h-screen flex-col overflow-hidden text-foreground"
    >
      <Sky />
      <Toolbar
        snapshot={snapshot}
        bots={snapshot?.bots ?? []}
        failed={failed}
        caughtUp={caughtUp}
        playing={!!recording}
        answer={(question) => {
          if (recording) {
            starts.clear();
            setReplayIds(undefined);
          }
          select(question.messageId);
        }}
        locate={(id) => {
          select();
          setTarget({ id });
        }}
        changeLight={() =>
          setTheme((theme ?? document.documentElement.dataset.theme) === "dark" ? "light" : "dark")
        }
        replay={
          !today.length
            ? undefined
            : () => {
                select();
                starts.clear();
                setReplayIds(recording ? undefined : new Set(today.map((e) => e.id)));
              }
        }
      />
      {snapshot && visible && (
        <div className="relative flex min-h-0 flex-1" data-returning={exiting ? "" : undefined}>
          <Floor
            key={recording ? "replay" : "live"}
            data={snapshot}
            bots={visible}
            target={target}
            events={recording ?? (focused ? related : snapshot.exchanges)}
            replay={!!recording}
            starts={starts}
            select={select}
            selected={focused}
          />
          {botId && (
            <Detail
              key={detailId}
              ref={panel}
              exiting={!!exiting}
              item={selectedItem}
              question={failed || exiting ? undefined : question}
              botId={botId}
              refresh={() => reload.current()}
              data={snapshot}
              events={related}
              close={() => select()}
            />
          )}
        </div>
      )}
    </main>
  );
}
