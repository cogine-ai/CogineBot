import { Trans, useLingui } from "@lingui/react/macro";
import { Cable, Check, FileText, Terminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";

export const demoDuration = 20_800;
export const t3Download = "https://t3.codes/download";

export function T3Cable({ state }: { state: "ready" | "waiting" | "connected" | "missing" }) {
  return (
    <div className="first-run-cable" data-state={state} aria-hidden="true">
      <img src="/icon-192.png" alt="" />
      <div className="first-run-wire">
        <i />
        <i />
      </div>
      <span className="first-run-t3-icon">
        <Terminal size={29} />
        {state === "connected" && <Check className="first-run-cable-check" />}
      </span>
    </div>
  );
}

function DemoAvatar({ role }: { role: "product" | "coding" | "testing" }) {
  return (
    <span className="first-run-demo-avatar" data-role={role} aria-hidden="true">
      {role.charAt(0).toUpperCase()}
    </span>
  );
}

export function FirstRunDemo({ elapsed, dim }: { elapsed: number; dim: boolean }) {
  const { t } = useLingui();
  const transcript = useRef<HTMLDivElement>(null);
  const stage =
    elapsed < 3150 ? 0 : elapsed < 5700 ? 1 : elapsed < 8600 ? 2 : elapsed < 17600 ? 3 : 4;
  const show = (at: number) => elapsed >= at;
  const highlights = [
    t`Connect T3`,
    t`You ask`,
    t`Product writes the spec`,
    t`Coding works through T3`,
    t`Testing checks it`,
  ];
  const spec = [
    [6350, t`Goal`, t`Rebuy a past order in one tap.`],
    [6750, t`Flow`, t`Orders → Reorder → cart opens with the same items.`],
    [7150, t`Edge cases`, t`Out-of-stock items are skipped with a note.`],
    [7550, t`Done when`, t`Works on web and iOS; tests pass.`],
  ] as const;
  const logs = [
    [9600, "› Read src/orders/OrderList.tsx"],
    [10300, "› Read src/cart/cart-store.ts"],
    [11300, "✎ Edit src/orders/OrderRow.tsx  +24 −3"],
    [12500, "✎ Edit src/cart/cart-store.ts  +18"],
    [13300, "▶ pnpm test orders"],
    [14400, "✓ 42 passed"],
    [15100, "⑂ Opened pull request #128"],
  ] as const;
  useLayoutEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  });
  return (
    <div className="first-run-demo" data-dim={dim} data-demo-stage={stage} inert={dim}>
      {stage === 0 ? (
        <div className="first-run-cable-scene">
          <T3Cable state={show(1900) ? "connected" : "waiting"} />
          <p>{show(1900) ? <Trans>T3 Code connected</Trans> : <Trans>Connect T3 Code</Trans>}</p>
        </div>
      ) : (
        <div className="first-run-demo-grid">
          <div className="first-run-demo-window first-run-demo-chat">
            <header>
              <img src="/icon-192.png" alt="" />
              <strong>
                <Trans>Shop team</Trans>
              </strong>
              <span>
                <Trans>3 bots</Trans>
              </span>
            </header>
            <div className="first-run-demo-transcript" ref={transcript}>
              <div className="first-run-demo-messages">
                {show(3900) && (
                  <p className="first-run-demo-user">
                    <Trans>Add a reorder button to past orders in the shop app.</Trans>
                  </p>
                )}
                {stage >= 2 && (
                  <DemoMessage botRole="product" name="Milo" label={t`Product`}>
                    <p>
                      <Trans>
                        I wrote the spec. Reorder copies the old cart and checks stock first.
                      </Trans>
                    </p>
                    <DemoAttachment
                      icon={<FileText size={19} />}
                      title={t`Reorder from past orders`}
                      detail={t`Page · spec`}
                    />
                  </DemoMessage>
                )}
                {stage >= 3 && (
                  <DemoMessage botRole="coding" name="Vera" label={t`Coding`}>
                    <p>
                      {show(16000) ? (
                        <Trans>Done. Pull request #128 is ready.</Trans>
                      ) : (
                        <Trans>Handing it to T3 Code.</Trans>
                      )}
                    </p>
                    <DemoAttachment
                      icon={<Terminal size={19} />}
                      title="T3 Code"
                      detail="shop-app · reorder-button"
                      status={show(15600) ? t`Done` : t`Working…`}
                    />
                  </DemoMessage>
                )}
                {stage >= 4 && (
                  <DemoMessage botRole="testing" name="Noah" label={t`Testing`}>
                    <p>
                      <Trans>
                        Checked it on web and iOS. Out-of-stock items are skipped with a note.
                      </Trans>
                    </p>
                    <DemoAttachment
                      icon={<Check size={19} />}
                      title={t`42 tests passed`}
                      detail={t`2 flows checked`}
                    />
                    {show(19200) && (
                      <p>
                        <Trans>Ready for your review.</Trans>
                      </p>
                    )}
                  </DemoMessage>
                )}
              </div>
            </div>
          </div>
          <div className="first-run-demo-side">
            {show(6000) && (
              <div className="first-run-demo-window">
                <header>
                  <FileText size={17} />
                  <strong>
                    <Trans>Pages</Trans>
                  </strong>
                  <span>
                    <Trans>by Milo</Trans>
                  </span>
                </header>
                <div className="first-run-demo-spec">
                  <h2>
                    <Trans>Reorder from past orders</Trans>
                  </h2>
                  {spec.map(
                    ([at, title, copy]) =>
                      show(at) && (
                        <p key={at}>
                          <strong>{title}</strong> {copy}
                        </p>
                      ),
                  )}
                </div>
              </div>
            )}
            {show(9100) && (
              <div className="first-run-demo-window">
                <header>
                  <Terminal size={17} />
                  <strong>T3 Code</strong>
                  <span>shop-app · reorder-button</span>
                  <span className="ml-auto">
                    {show(15600) ? <Trans>Done</Trans> : <Trans>Working</Trans>}
                  </span>
                </header>
                <div className="first-run-demo-log">
                  {logs.map(([at, line]) => show(at) && <div key={at}>{line}</div>)}
                  {show(11300) && (
                    <pre className="text-success">{"+ <ReorderButton order={order} />"}</pre>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      <ol className="first-run-demo-progress" aria-label={t`Demo progress`}>
        {highlights.map((label, index) => (
          <li key={label} aria-current={index === stage ? "step" : undefined}>
            <span>
              {index === 0 ? (
                <Cable size={14} />
              ) : index === 1 ? null : (
                <DemoAvatar role={index === 2 ? "product" : index === 3 ? "coding" : "testing"} />
              )}
              {label}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function DemoMessage({
  botRole,
  name,
  label,
  children,
}: {
  botRole: "product" | "coding" | "testing";
  name: string;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="first-run-demo-message">
      <DemoAvatar role={botRole} />
      <div data-role={botRole}>
        <strong>{name}</strong> <span>{label}</span>
        {children}
      </div>
    </div>
  );
}

function DemoAttachment({
  icon,
  title,
  detail,
  status,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  status?: string;
}) {
  return (
    <div className="first-run-demo-attachment">
      <span>{icon}</span>
      <div>
        {title}
        <small>{detail}</small>
      </div>
      {status && <small className="ml-auto">{status}</small>}
    </div>
  );
}

export function useDemoPlayback(playing: boolean, onTick: (elapsed: number) => void) {
  const tick = useRef(onTick);
  tick.current = onTick;
  useEffect(() => {
    if (!playing) return;
    let total = 0;
    let previous = performance.now();
    const interval = window.setInterval(() => {
      const current = performance.now();
      if (!document.hidden) total += current - previous;
      previous = current;
      tick.current(Math.min(total, demoDuration));
    }, 100);
    const resetClock = () => {
      previous = performance.now();
    };
    document.addEventListener("visibilitychange", resetClock);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", resetClock);
    };
  }, [playing]);
}
