import { useLingui } from "@lingui/react/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import { Button, cn } from "@rakazo/ui-web";
import { Maximize2, Minimize2, X } from "lucide-react";
import type { PointerEvent, ReactNode, Ref, RefObject } from "react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { ErrorBoundary, SectionLoadFailed } from "../ErrorBoundary";
import type { WorkspaceApp as App } from "./DesktopDock";
import { DesktopDock, DesktopHome } from "./DesktopDock";
import { FilesApp } from "./FilesApp";
import { WorkspaceSaveStatus } from "./WorkspaceSaveStatus";

// xterm is only needed once someone opens the terminal.
const TerminalApp = lazy(() => import("./TerminalApp"));
// Focus changes stacking only. Moving a live window can reset its preview or shell.
const windowOrder: App[] = ["terminal", "files"];

export type WorkspaceHandle = { show: (app: App | "home") => void };
type Position = { x: number; y: number };

export function ComputerWorkspace({
  ref,
  botId,
  computer,
  hasControl,
  controlReady,
  dock,
  onTakeControl,
  children,
}: {
  ref?: Ref<WorkspaceHandle>;
  botId: string;
  computer: ComputerStatus | null;
  hasControl: boolean;
  controlReady: boolean;
  /** Take control of the screen, resolving false on failure; absent while that is not possible. */
  onTakeControl?: () => Promise<boolean>;
  /** Hidden while teaching so recording captures only the screen. */
  dock: boolean;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const desktop = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<App[]>([]);
  const [readOnlyFiles, setReadOnlyFiles] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [positions, setPositions] = useState<Partial<Record<App, Position>>>({});
  const running = computer?.state === "running";
  const shellAvailable = running && Boolean(computer?.terminalAvailable);
  const hasScreen = computer?.kind !== "desktop";
  const [home, setHome] = useState(false);
  const showScreen = useCallback(() => {
    setHome(false);
    setCollapsed(true);
  }, []);
  const controlled = hasControl && running && dock;
  const interactive = hasControl && running && computer.kind === "docker" && controlReady;
  // Hide the desktop immediately on hand-back, including on lease expiry.
  useEffect(() => {
    if (!controlled) showScreen();
  }, [controlled, showScreen]);
  const focus = (app: App) =>
    setOpen((current) => [...current.filter((item) => item !== app), app]);
  const show = (app: App | "home") => {
    setHome(app === "home");
    setCollapsed(app === "home");
    if (app === "home") return;
    if (app === "files") setReadOnlyFiles(false);
    focus(app);
  };
  useImperativeHandle(ref, () => ({ show }));
  const showFiles = () => {
    show("files");
    setReadOnlyFiles(true);
  };
  const move = useCallback(
    (app: App, position: Position) => setPositions((current) => ({ ...current, [app]: position })),
    [],
  );

  const windows = windowOrder.filter((app) => open.includes(app));
  if (!dock) return <div className="relative h-full min-h-0">{children}</div>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {running && computer.workspaceSaveFailure ? (
        <div className="px-[18px] pb-2">
          <WorkspaceSaveStatus computer={computer} onViewFiles={showFiles} />
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={desktop} className="relative min-h-0 flex-1 overflow-hidden">
          <div className="h-full" inert={controlled && home}>
            {children}
          </div>
          {windows.map((app) => (
            <WorkspaceWindow
              key={app}
              title={app === "terminal" ? t`Terminal` : t`Files`}
              hidden={collapsed}
              bounds={desktop}
              position={positions[app] ?? defaultPosition(app, desktop.current)}
              zIndex={10 + open.indexOf(app)}
              onMove={(position) => move(app, position)}
              onFocus={() => focus(app)}
              onClose={() => setOpen((current) => current.filter((item) => item !== app))}
            >
              {app === "terminal" ? (
                <ErrorBoundary fallback={<SectionLoadFailed />}>
                  <Suspense fallback={null}>
                    <TerminalApp
                      key={botId}
                      botId={botId}
                      canUseShell={shellAvailable && hasControl}
                      onTakeControl={shellAvailable ? onTakeControl : undefined}
                    />
                  </Suspense>
                </ErrorBoundary>
              ) : (
                <FilesApp
                  key={botId}
                  botId={botId}
                  canUpload={hasControl && running && !readOnlyFiles}
                  visible={!collapsed}
                />
              )}
            </WorkspaceWindow>
          ))}
        </div>
        {controlled && home && <DesktopHome onScreen={showScreen} />}
        {controlled && (
          <DesktopDock
            botId={botId}
            remote={computer.kind === "docker"}
            surface={desktop}
            controlReady={interactive}
            hasScreen={hasScreen}
            home={home}
            open={open}
            front={collapsed ? undefined : open.at(-1)}
            onHome={() => show("home")}
            onScreen={showScreen}
            onApp={show}
          />
        )}
      </div>
    </div>
  );
}

const WINDOW_WIDTH = 560;

/** Terminal opens on the left and Files on the right so both stay visible. */
function defaultPosition(app: App, desktop: HTMLDivElement | null): Position {
  if (app === "terminal") return { x: 32, y: 24 };
  const width = desktop?.clientWidth ?? 0;
  return { x: Math.max(48, width - WINDOW_WIDTH - 32), y: 56 };
}

function WorkspaceWindow({
  title,
  hidden,
  bounds,
  position,
  zIndex,
  onMove,
  onFocus,
  onClose,
  children,
}: {
  title: string;
  /** Kept mounted while hidden so a terminal session or open folder survives. */
  hidden: boolean;
  bounds: RefObject<HTMLDivElement | null>;
  position: Position;
  zIndex: number;
  onMove: (position: Position) => void;
  onFocus: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const [maximized, setMaximized] = useState(true);
  const drag = useRef<{ dx: number; dy: number } | null>(null);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (maximized || (event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const frame = event.currentTarget.parentElement!;
    drag.current = { dx: event.clientX - frame.offsetLeft, dy: event.clientY - frame.offsetTop };
  }

  function dragTo(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const area = bounds.current;
    const frame = event.currentTarget.parentElement!;
    const x = event.clientX - drag.current.dx;
    const y = event.clientY - drag.current.dy;

    onMove({
      x: area ? Math.max(0, Math.min(x, area.clientWidth - frame.offsetWidth)) : x,
      y: area ? Math.max(0, Math.min(y, area.clientHeight - frame.offsetHeight)) : y,
    });
  }

  // Clamp in CSS so split view and Dock changes also constrain an idle window.
  const width = `min(${WINDOW_WIDTH}px, 100% - 32px)`;
  const height = "min(420px, 70%)";
  return (
    <section
      aria-label={title}
      hidden={hidden}
      className={cn(
        "absolute flex-col overflow-hidden bg-card",
        maximized ? "inset-0" : "rounded-xl border border-border shadow-2xl",
        hidden ? "hidden" : "flex",
      )}
      style={
        maximized
          ? { zIndex }
          : {
              width,
              height,
              zIndex,
              left: `clamp(0px, ${position.x}px, 100% - ${width})`,
              top: `clamp(0px, ${position.y}px, 100% - ${height})`,
            }
      }
      onPointerDownCapture={onFocus}
    >
      <div
        className={cn(
          "flex touch-none items-center gap-2 border-b border-border py-1 pr-1 pl-3 select-none",
          !maximized && "cursor-grab active:cursor-grabbing",
        )}
        onPointerDown={startDrag}
        onPointerMove={dragTo}
        onPointerUp={() => {
          drag.current = null;
        }}
      >
        <span className="flex-1 truncate text-[13px] font-medium text-foreground">{title}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={maximized ? t`Restore` : t`Maximize`}
          onClick={() => setMaximized((value) => !value)}
        >
          {maximized ? <Minimize2 /> : <Maximize2 />}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          aria-label={t`Close ${title}`}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <div className="min-h-0 flex-1">{children}</div>
    </section>
  );
}
