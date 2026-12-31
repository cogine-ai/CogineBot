import { useLingui } from "@lingui/react/macro";
import type { DesktopWindowAction, DesktopWindowState } from "@rakazo/contracts";
import { Button, cn, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import {
  AppWindow,
  Folder,
  Globe,
  House,
  LoaderCircle,
  Monitor,
  PanelsTopLeft,
  SquareTerminal,
} from "lucide-react";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { observeDesktopSize } from "../../lib/computer-screen";
import { useMemberToolGrant } from "../../lib/member-tools";
import { rpc } from "../../lib/rpc";

export type WorkspaceApp = "terminal" | "files";
type Launcher = WorkspaceApp | "browser" | "t3";
const DOCK_HEIGHT_KEY = "rakazo:computer-dock-height";
const DEFAULT_HEIGHT = 52;
const MIN_HEIGHT = 44;
const MAX_HEIGHT = 104;

function dockHeight(value: number) {
  return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(value)));
}

function readDockHeight() {
  try {
    const value = Number(window.localStorage.getItem(DOCK_HEIGHT_KEY));
    if (Number.isFinite(value) && value > 0) return dockHeight(value);
  } catch {
    // Storage may be disabled.
  }
  return DEFAULT_HEIGHT;
}

function DockHandle({ height, onChange }: { height: number; onChange: (height: number) => void }) {
  const { t } = useLingui();
  const drag = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  return (
    <hr
      tabIndex={0}
      aria-label={t`Resize panel`}
      title={t`Resize panel`}
      aria-orientation="horizontal"
      aria-valuemin={MIN_HEIGHT}
      aria-valuemax={MAX_HEIGHT}
      aria-valuenow={height}
      className="absolute top-0 z-10 m-0 grid h-2.5 w-24 touch-none cursor-row-resize place-items-center border-0 text-background/50 outline-none after:h-[3px] after:w-8 after:rounded-full after:bg-current hover:text-background focus-visible:text-background active:text-background"
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, y: event.clientY, height };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) {
          onChange(dockHeight(start.height + start.y - event.clientY));
        }
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onDoubleClick={() => onChange(DEFAULT_HEIGHT)}
      onKeyDown={(event) => {
        const values: Record<string, number> = {
          ArrowUp: height + 4,
          ArrowDown: height - 4,
          Home: MIN_HEIGHT,
          End: MAX_HEIGHT,
        };
        const next = values[event.key];
        if (typeof next !== "number") return;
        event.preventDefault();
        onChange(dockHeight(next));
      }}
    />
  );
}

const icons = {
  terminal: SquareTerminal,
  files: Folder,
  browser: Globe,
  t3: PanelsTopLeft,
  windows: AppWindow,
};

function AppIcon({ app }: { app: keyof typeof icons }) {
  const Icon = icons[app];
  return (
    <span className="grid size-full place-items-center rounded-[24%] bg-card text-foreground">
      <Icon className="size-2/3" />
    </span>
  );
}

export function DesktopHome({ onScreen }: { onScreen: () => void }) {
  const { t, i18n } = useLingui();
  const [date, setDate] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setDate(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div
      className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-cover bg-center pb-20 text-white select-none"
      style={{ backgroundImage: "url(/desktop/twilight.webp)" }}
    >
      <div className="text-lg font-medium drop-shadow">
        {date.toLocaleDateString(i18n.locale, { month: "long", day: "numeric", weekday: "long" })}
      </div>
      <time className="text-[clamp(56px,11vw,126px)] leading-tight font-semibold tracking-tighter tabular-nums drop-shadow-lg">
        {date.toLocaleTimeString(i18n.locale, {
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })}
      </time>
      <Button
        variant="ghost"
        className="mt-5 rounded-full bg-black/30 px-5 text-white backdrop-blur hover:bg-foreground/80 hover:text-white"
        onClick={onScreen}
      >
        <Monitor />
        {t`View screen`}
      </Button>
    </div>
  );
}

export function DesktopDock({
  botId,
  remote,
  surface,
  controlReady,
  hasScreen,
  home,
  open,
  front,
  onApp,
  onHome,
  onScreen,
}: {
  botId: string;
  remote: boolean;
  surface: RefObject<HTMLElement | null>;
  controlReady: boolean;
  hasScreen: boolean;
  home: boolean;
  open: WorkspaceApp[];
  front: WorkspaceApp | undefined;
  onApp: (app: WorkspaceApp) => void;
  onHome: () => void;
  onScreen: () => void;
}) {
  const { t } = useLingui();
  const memberGrant = useMemberToolGrant();
  const [height, setHeight] = useState(readDockHeight);
  useEffect(() => {
    try {
      window.localStorage.setItem(DOCK_HEIGHT_KEY, String(height));
    } catch {
      // Resizing also works without persistent storage.
    }
  }, [height]);
  const [switching, setSwitching] = useState(false);
  const [state, setState] = useState<DesktopWindowState>();
  const [busy, setBusy] = useState<DesktopWindowAction["kind"]>();
  const [failed, setFailed] = useState(false);
  const selected = state?.activeId;
  const request = useRef<AbortController | null>(null);
  const actionVersion = useRef(0);
  const run = useCallback(
    async (action: DesktopWindowAction) => {
      request.current?.abort();
      const controller = new AbortController();
      actionVersion.current++;
      request.current = controller;
      setFailed(false);
      setBusy(action.kind);
      try {
        const result = await rpc.computer.windows(
          { botId, memberGrant, action },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setState(result);
        if (action.kind !== "list") {
          onScreen();
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (request.current === controller) {
          request.current = null;
          setBusy(undefined);
        }
      }
    },
    [botId, memberGrant, onScreen],
  );

  useEffect(() => {
    setBusy(undefined);
    if (!controlReady || !surface.current || typeof ResizeObserver === "undefined") {
      if (controlReady) void run({ kind: "list" });
      return () => {
        request.current?.abort();
        request.current = null;
      };
    }
    const controller = new AbortController();
    let attemptedFallback = false;
    const stop = observeDesktopSize(surface.current, async (width, height) => {
      // The resize shares the screen lifecycle lock with window actions. Never cancel
      // an application launch or steal focus when the available area changes.
      const version = actionVersion.current;
      const canApply = () =>
        !controller.signal.aborted && !request.current && version === actionVersion.current;
      const pending = !!request.current;
      try {
        const result = await rpc.computer.windows(
          { botId, memberGrant, action: { kind: "resize", width, height } },
          { signal: controller.signal },
        );
        if (!pending && canApply()) setState(result);
      } catch (error) {
        // Older supervisors can still switch windows with the original scaled canvas.
        if (!attemptedFallback && !pending && canApply()) {
          attemptedFallback = true;
          void run({ kind: "list" });
        }
        throw error;
      }
    });
    return () => {
      stop();
      controller.abort();
      request.current?.abort();
      request.current = null;
    };
  }, [botId, memberGrant, controlReady, surface, run]);
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => setFailed(false), 4000);
    return () => clearTimeout(timer);
  }, [failed]);

  const labels = {
    browser: t`Browser`,
    terminal: t`Terminal`,
    files: t`Files`,
    t3: "T3 Code",
    other: t`Window`,
  };
  const apps: Launcher[] = [];
  if (hasScreen) apps.push("browser");
  apps.push("terminal", "files");
  if (state?.t3) apps.push("t3");
  const launching = !!busy && busy !== "list";
  const screenLocked = remote && !controlReady;
  const choose = (app: Launcher | "home" | "focus", id?: string) => {
    setSwitching(false);
    if (app === "home") onHome();
    else if (app === "terminal" || app === "files") onApp(app);
    else if (!remote) onScreen();
    else if (app === "focus" && id) void run({ kind: "focus", id });
    else if (app !== "focus") void run({ kind: app });
  };
  const iconClass =
    "relative shrink-0 rounded-[24%] p-0 shadow-md transition-transform hover:-translate-y-0.5 hover:scale-110 focus-visible:ring-2 motion-reduce:transform-none";
  const size = `min(${Math.round(height * 0.54)}px, 14cqw)`;
  const iconStyle = { width: size, height: size };
  return (
    <>
      {launching || failed ? (
        <div
          role={failed ? "alert" : "status"}
          style={{ bottom: height + 8 }}
          className="absolute left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-card px-4 py-2 text-sm text-nowrap text-foreground shadow-xl"
        >
          {failed ? (
            t`Window unavailable. Try again.`
          ) : (
            <>
              <LoaderCircle className="size-4 animate-spin" />
              {busy === "t3" ? t`Opening T3 Code…` : t`Switching window…`}
            </>
          )}
        </div>
      ) : null}
      <nav
        aria-label={t`Applications`}
        style={{ height }}
        className={cn(
          "relative @container z-40 flex shrink-0 items-center justify-center pt-1.5 select-none",
          !home && "bg-foreground",
        )}
      >
        <DockHandle height={height} onChange={setHeight} />
        <div
          style={{
            borderRadius: Math.round(height * 0.24),
            gap: `min(${Math.round(height * 0.16)}px, 3cqw)`,
            paddingInline: Math.round(height * 0.12),
            paddingTop: Math.round(height * 0.07),
            paddingBottom: Math.round(height * 0.13),
          }}
          className="flex items-center bg-foreground/80 shadow-xl ring-1 ring-background/30 backdrop-blur-2xl"
        >
          {apps.map((app) => {
            const running =
              open.some((item) => item === app) || state?.windows.some((w) => w.app === app);
            const active = front
              ? app === front
              : !home &&
                (selected
                  ? state?.windows.some((w) => w.id === selected && w.app === app)
                  : !remote && app === "browser");
            return (
              <Button
                key={app}
                variant="ghost"
                aria-label={labels[app]}
                title={labels[app]}
                aria-pressed={!!active}
                disabled={launching || (screenLocked && (app === "browser" || app === "t3"))}
                onClick={() => choose(app)}
                className={iconClass}
                style={iconStyle}
              >
                <AppIcon app={app} />
                {running || active ? (
                  <span
                    className={cn(
                      "absolute -bottom-[18%] h-[10%] rounded-full",
                      active ? "w-1/4 bg-background" : "w-[10%] bg-background/70",
                    )}
                  />
                ) : null}
              </Button>
            );
          })}
          <span className="w-px bg-background/30" style={{ height: Math.round(height * 0.36) }} />
          <Popover
            open={switching}
            onOpenChange={(next) => {
              setSwitching(next);
              if (next && remote) void run({ kind: "list" });
            }}
          >
            <PopoverTrigger
              style={iconStyle}
              className={cn(iconClass, "disabled:pointer-events-none disabled:opacity-50")}
              disabled={launching || screenLocked}
              aria-label={t`Switch windows`}
              title={t`Switch windows`}
            >
              <AppIcon app="windows" />
            </PopoverTrigger>
            <PopoverContent
              side="top"
              sideOffset={20}
              align="end"
              className="max-h-[55dvh] w-56 gap-1 overflow-auto rounded-2xl p-2 shadow-xl"
            >
              {open.map((app) => (
                <Button
                  key={app}
                  variant="ghost"
                  className="justify-start"
                  onClick={() => choose(app)}
                >
                  <span className="size-6">
                    <AppIcon app={app} />
                  </span>
                  {labels[app]}
                </Button>
              ))}
              {state?.windows.map((w) => {
                const peers = state.windows.filter((item) => item.app === w.app);
                return (
                  <Button
                    key={w.id}
                    variant="ghost"
                    className="justify-start"
                    onClick={() => choose("focus", w.id)}
                  >
                    <span className="size-6">
                      <AppIcon app={w.app === "other" ? "windows" : w.app} />
                    </span>
                    {labels[w.app]} {peers.length > 1 ? peers.indexOf(w) + 1 : null}
                  </Button>
                );
              })}
              {busy === "list" && <LoaderCircle className="mx-auto size-4 animate-spin" />}
              <Button variant="ghost" className="justify-start" onClick={() => choose("home")}>
                <House />
                {t`Show desktop`}
              </Button>
            </PopoverContent>
          </Popover>
        </div>
      </nav>
    </>
  );
}
