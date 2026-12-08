import { Trans, useLingui } from "@lingui/react/macro";
import { Check } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";

export const demoDuration = 20_800;
export const t3Download = "https://t3.codes/download";
export const t3Mark = "/t3-code.png";
export const firstRunMark = "/first-run-coginebot.png";

export function FirstRunAvatar({ avatar }: { avatar: number }) {
  return (
    <svg className="first-run-avatar" width="100%" height="100%" aria-hidden="true">
      <use href={`/first-run-avatars.svg#avatar-${avatar}`} width="100%" height="100%" />
    </svg>
  );
}

export function T3Cable({ state }: { state: "ready" | "waiting" | "connected" | "missing" }) {
  return (
    <div className="first-run-cable" data-state={state} aria-hidden="true">
      <span className="first-run-cogine-icon">
        <img src={firstRunMark} alt="" />
      </span>
      <div className="first-run-wire">
        <span>
          <i />
        </span>
        <span>
          <i />
        </span>
      </div>
      <span className="first-run-t3-icon">
        <img src={t3Mark} alt="" />
        <span className="first-run-cable-check">
          <Check />
        </span>
      </span>
    </div>
  );
}

const demoAvatars = { product: 8, coding: 9, testing: 10 } as const;
type DemoRole = keyof typeof demoAvatars;

function DemoAvatar({ botRole }: { botRole: DemoRole }) {
  return (
    <span className="first-run-demo-avatar" data-role={botRole} aria-hidden="true">
      <FirstRunAvatar avatar={demoAvatars[botRole]} />
    </span>
  );
}

export function FirstRunDemo({ elapsed, dim }: { elapsed: number; dim: boolean }) {
  const { t } = useLingui();
  const transcript = useRef<HTMLDivElement>(null);
  const show = (at: number) => elapsed >= at;
  const stage = !show(3000)
    ? 0
    : !show(5700)
      ? 1
      : !show(8600)
        ? 2
        : !show(16600)
          ? 3
          : !show(20000)
            ? 4
            : 5;
  const typing =
    show(4600) && !show(5700)
      ? "product"
      : show(7800) && !show(8600)
        ? "coding"
        : show(16600) && !show(17600)
          ? "testing"
          : null;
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
    [11000, "✎ Edit src/orders/OrderRow.tsx", 24, 3],
    [12500, "✎ Edit src/cart/cart-store.ts", 18],
    [13300, "▶ pnpm test orders"],
    [14300, "✓ 42 passed"],
    [15100, "⎇ Opened pull request #128"],
  ] as const;
  useLayoutEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  });
  return (
    <div
      className="first-run-demo"
      data-dim={dim}
      data-demo-stage={stage}
      inert={dim}
      aria-hidden={dim}
    >
      {show(100) && (
        <div className="first-run-cable-scene" data-ended={show(2900)}>
          <T3Cable state={show(1900) ? "connected" : show(900) ? "waiting" : "ready"} />
          <p>{show(1900) ? <Trans>T3 Code connected</Trans> : <Trans>Connect T3 Code</Trans>}</p>
        </div>
      )}
      {show(3150) && (
        <div className="first-run-demo-grid">
          <div className="first-run-demo-window first-run-demo-chat">
            <header>
              <span className="first-run-demo-group" aria-hidden="true">
                <DemoAvatar botRole="product" />
                <DemoAvatar botRole="coding" />
                <DemoAvatar botRole="testing" />
              </span>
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
                {show(5700) && (
                  <DemoMessage botRole="product" name="Milo" label={t`Product`}>
                    <p>
                      <Trans>
                        I wrote the spec. Reorder copies the old cart and checks stock first.
                      </Trans>
                    </p>
                    <DemoAttachment
                      icon={<span className="first-run-pages-mark" />}
                      title={t`Reorder from past orders`}
                      detail={t`Page · spec`}
                    />
                  </DemoMessage>
                )}
                {show(8600) && (
                  <DemoMessage botRole="coding" name="Vera" label={t`Coding`}>
                    <p>
                      <Trans>Handing it to T3 Code.</Trans>
                    </p>
                    <DemoAttachment
                      icon={<img src={t3Mark} alt="" />}
                      title="T3 Code"
                      detail="shop-app · reorder-button"
                      status={show(15600) ? t`Done` : t`Working…`}
                      completed={show(15600)}
                    />
                    {show(16000) && (
                      <p className="first-run-demo-reveal">
                        <Trans>Done. Pull request #128 is ready.</Trans>
                      </p>
                    )}
                  </DemoMessage>
                )}
                {show(17600) && (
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
                      <p className="first-run-demo-reveal">
                        <Trans>Ready for your review.</Trans>
                      </p>
                    )}
                  </DemoMessage>
                )}
                {typing && (
                  <div className="first-run-demo-typing" aria-hidden="true">
                    <DemoAvatar botRole={typing} />
                    <i />
                    <i />
                    <i />
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="first-run-demo-side">
            {show(6000) && (
              <div className="first-run-demo-window first-run-demo-page">
                <header>
                  <span className="first-run-pages-mark" />
                  <strong>
                    <Trans>Pages</Trans>
                  </strong>
                  <span>
                    <Trans>· by Milo</Trans>
                  </span>
                </header>
                <div className="first-run-demo-spec">
                  <h2>
                    <Trans>Reorder from past orders</Trans>
                  </h2>
                  {spec.map(
                    ([at, title, copy]) =>
                      show(at) && (
                        <p key={at} className="first-run-demo-reveal">
                          <strong>{title}</strong>
                          <span>{copy}</span>
                        </p>
                      ),
                  )}
                </div>
              </div>
            )}
            {show(9100) && (
              <div className="first-run-demo-window first-run-demo-terminal">
                <header>
                  <img src={t3Mark} alt="" />
                  <strong>T3 Code</strong>
                  <span>shop-app · reorder-button</span>
                  <span className="first-run-demo-log-status" data-done={show(15600)}>
                    <i />
                    {show(15600) ? <Trans>Done</Trans> : <Trans>Working</Trans>}
                  </span>
                </header>
                <div className="first-run-demo-log">
                  {logs.map(([at, line, added, removed]) =>
                    show(at) ? (
                      <div key={at} className="first-run-demo-reveal" data-done={at === 14300}>
                        {line}
                        {added && (
                          <>
                            {" "}
                            <span className="first-run-log-added">+{added}</span>
                          </>
                        )}
                        {removed && (
                          <>
                            {" "}
                            <span className="first-run-log-removed">−{removed}</span>
                          </>
                        )}
                        {at === 11000 && show(11400) && (
                          <div className="first-run-demo-diff first-run-demo-reveal">
                            <div>{"  <span>{order.total}</span>"}</div>
                            <div className="text-destructive">
                              {"- <Button disabled>Details</Button>"}
                            </div>
                            <div className="text-success">
                              {"+ <Button onClick={() => reorder(order)}>"}
                            </div>
                            <div className="text-success">{"+   Reorder"}</div>
                            <div className="text-success">{"+ </Button>"}</div>
                          </div>
                        )}
                      </div>
                    ) : null,
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      <ol className="first-run-demo-progress" aria-label={t`Demo progress`}>
        {highlights.map((label, index) => (
          <li
            key={label}
            data-done={index < stage}
            aria-current={index === stage ? "step" : undefined}
          >
            <span>
              {index === 0 ? (
                <img src={t3Mark} alt="" />
              ) : index === 1 ? null : (
                <DemoAvatar
                  botRole={index === 2 ? "product" : index === 3 ? "coding" : "testing"}
                />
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
  botRole: DemoRole;
  name: string;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="first-run-demo-message">
      <div data-role={botRole}>
        <DemoAvatar botRole={botRole} />
        <strong>{name}</strong> <span>{label}</span>
      </div>
      <div className="first-run-demo-message-body">{children}</div>
    </div>
  );
}

function DemoAttachment({
  icon,
  title,
  detail,
  status,
  completed,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  status?: string;
  completed?: boolean;
}) {
  return (
    <div className="first-run-demo-attachment">
      <span>{icon}</span>
      <div>
        {title}
        <small>{detail}</small>
      </div>
      {status && (
        <small className="ml-auto" data-done={completed}>
          {status}
        </small>
      )}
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
    }, 50);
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
