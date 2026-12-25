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
  const questions = snapshot?.questions.filter((q) => (q.itemId ?? q.messageId) === detailId) ?? [];
  const botId = selectedItem?.botId ?? questions[0]?.botId;
  const related = useMemo(
    () => (selectedItem && snapshot ? forItem(snapshot.exchanges, selectedItem.id) : []),
    [selectedItem, snapshot],
  );
  const peers = new Set([botId, ...related.flatMap((e) => [e.from, e.to])]);
  const focused = botId ? selected : undefined;
  const visible = focused ? snapshot?.bots.filter((bot) => peers.has(bot.id)) : snapshot?.bots;
  const select = (id?: string) => {
    setExiting(id ? undefined : selected);
    setSelected(id);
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
  useEffect(() => {
    if (!selected || !snapshot) return;
    const moved = snapshot.exchanges.find((e) => e.sourceItemId === selected);
    if (moved) setSelected(moved.itemId);
    else if (!botId) setSelected(undefined);
  }, [snapshot, selected, botId]);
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
        playing={!!recording}
        answer={(id) => {
          if (recording) {
            starts.clear();
            setReplayIds(undefined);
          }
          select(id);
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
              questions={questions}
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
