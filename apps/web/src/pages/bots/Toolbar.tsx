import { useLingui } from "@lingui/react/macro";
import type { BotWorkbench } from "@rakazo/contracts";
import { BotAvatar, Button, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { Check, ChevronLeft, Flag, History, Moon, Sun, Users } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { desktopBridge, windowChromeKind } from "../../lib/desktop";
import { WindowChrome } from "../WindowChrome";
import type { Desk, Question } from "./flow";
import { questionText } from "./flow";
import { BotsLogo, Cloud, Ribbon } from "./ToolbarArt";

function Requests({
  snapshot,
  answer,
}: {
  snapshot: BotWorkbench;
  answer: (question: Question) => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const groups = new Map<string, Question[]>();
  for (const q of snapshot.questions) {
    const list = groups.get(q.botId) ?? [];
    list.push(q);
    groups.set(q.botId, list);
  }
  const waiting = snapshot.bots.filter((bot) => groups.has(bot.id));
  if (!waiting.length) return null;
  const count = waiting.length;
  const name = waiting[0]!.name;
  const label = count === 1 ? t`Needs you · ${name}` : t`${count} bots need you`;
  function choose(question: Question) {
    setOpen(false);
    answer(question);
  }
  const single = snapshot.questions.length === 1 ? snapshot.questions[0] : undefined;
  const flag = (
    <Button
      variant="ghost"
      className="wb-flag app-no-drag"
      aria-label={label}
      onClick={single ? () => choose(single) : undefined}
    >
      <Ribbon />
      <Flag className="fill-current" />
      <span className="truncate">{label}</span>
      {count > 1 && (
        <span aria-hidden="true" className="flex -space-x-1.5">
          {waiting.slice(0, 3).map((bot) => (
            <BotAvatar key={bot.id} identity={bot.id} color={bot.color} size={23} />
          ))}
        </span>
      )}
    </Button>
  );
  if (single) return flag;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={flag} />
      <PopoverContent
        align="start"
        sideOffset={12}
        className="rk-scroll max-h-[60vh] w-80 gap-1 overflow-y-auto rounded-2xl border-2"
        aria-label={label}
      >
        {waiting.map((bot) => (
          <div key={bot.id} className="flex items-start gap-2 p-1">
            <BotAvatar color={bot.color} identity={bot.id} size={34} />
            <div className="min-w-0 flex-1">
              <p className="truncate px-2 font-semibold">{bot.name}</p>
              {groups.get(bot.id)?.map((q) => (
                <Button
                  key={q.messageId}
                  variant="ghost"
                  className="h-auto w-full justify-start px-2 py-1.5 text-start whitespace-normal wrap-anywhere"
                  aria-label={`${bot.name} · ${questionText(q)}`}
                  onClick={() => choose(q)}
                >
                  {questionText(q)}
                </Button>
              ))}
            </div>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function Toolbar({
  snapshot,
  bots,
  answer,
  locate,
  replay,
  playing,
  failed,
  caughtUp,
  changeLight,
}: {
  snapshot?: BotWorkbench;
  bots: Desk[];
  answer: (question: Question) => void;
  locate: (id: string) => void;
  replay?: () => void;
  playing: boolean;
  failed: boolean;
  caughtUp: boolean;
  changeLight: () => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const count = bots.length;
  const chrome = windowChromeKind(desktopBridge());
  return (
    <header className="wb-header app-drag" data-chrome={chrome}>
      {chrome === "controls" && <WindowChrome />}
      <Button
        variant="ghost"
        size="icon"
        className="wb-back app-no-drag"
        nativeButton={false}
        render={<Link to="/app" />}
        aria-label={t`Back`}
      >
        <ChevronLeft />
      </Button>
      <h1 aria-label={t`Bots`}>
        <BotsLogo />
      </h1>
      {snapshot && snapshot.questions.length > 0 && (
        <Requests
          key={snapshot.questions.length === 1 ? "single" : "list"}
          snapshot={snapshot}
          answer={answer}
        />
      )}
      {caughtUp && !failed && !snapshot?.questions.length && (
        <span role="status" className="wb-flag inline-flex items-center gap-1.5 text-sm">
          <Ribbon />
          <Check className="size-4" aria-hidden="true" />
          {t`All caught up`}
        </span>
      )}
      {failed && (
        <span
          role="alert"
          className="rounded-full bg-background px-2 py-1 text-xs text-destructive"
        >{t`Reconnecting…`}</span>
      )}
      <div className="wb-cloud app-no-drag">
        <Cloud />
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger render={<Button variant="ghost" disabled={!count} />}>
            <Users />
            {count === 1 ? t`1 bot` : t`${count} Bots`}
          </PopoverTrigger>
          <PopoverContent
            className="rk-scroll max-h-[60vh] w-56 gap-0 overflow-y-auto rounded-2xl"
            aria-label={t`Bots`}
          >
            {bots.map((bot) => (
              <Button
                key={bot.id}
                variant="ghost"
                className="h-10 justify-start"
                onClick={() => {
                  setOpen(false);
                  locate(bot.id);
                }}
              >
                <BotAvatar identity={bot.id} color={bot.color} size={26} />
                <span className="truncate">{bot.name}</span>
              </Button>
            ))}
          </PopoverContent>
        </Popover>
        <Button size="icon" variant="ghost" aria-label={t`Switch theme`} onClick={changeLight}>
          <Sun className="wb-night wb-icon" />
          <Moon className="wb-day wb-icon" />
        </Button>
        <Button variant="ghost" disabled={!replay} onClick={replay}>
          <History />
          {playing ? t`Back to live` : t`Replay today`}
        </Button>
      </div>
    </header>
  );
}
