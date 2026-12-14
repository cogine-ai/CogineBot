import { useLingui } from "@lingui/react/macro";
import type { BotWorkbench } from "@rakazo/contracts";
import { BotAvatar, Button, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { ChevronLeft, Flag, History, Moon, Sun, Users } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { desktopBridge, windowChromeKind } from "../../lib/desktop";
import { WindowChrome } from "../WindowChrome";
import type { Desk, Question } from "./flow";
import { questionText } from "./flow";

function Requests({ snapshot, answer }: { snapshot: BotWorkbench; answer: (id: string) => void }) {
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
    answer(question.itemId ?? question.messageId);
  }
  const single = snapshot.questions.length === 1 ? snapshot.questions[0] : undefined;
  const flag = (
    <Button
      variant="ghost"
      className="wb-flag app-no-drag"
      aria-label={label}
      onClick={single ? () => choose(single) : undefined}
    >
      <svg className="ribbon" viewBox="0 0 128 40" preserveAspectRatio="none" aria-hidden="true">
        <path
          d="M9 2H123Q128 2 125 7L117 20 125 33Q128 38 123 38H9Q2 38 2 30V10Q2 2 9 2Z"
          fill="var(--wb-lemon)"
          stroke="var(--wb-ink)"
          strokeWidth="2.2"
        />
        <path
          d="M8 7H111"
          stroke="var(--wb-white)"
          opacity=".58"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </svg>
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
  changeLight,
}: {
  snapshot?: BotWorkbench;
  bots: Desk[];
  answer: (id: string) => void;
  locate: (id: string) => void;
  replay?: () => void;
  playing: boolean;
  failed: boolean;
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
        <svg
          aria-hidden="true"
          viewBox="0 0 123 51"
          stroke="var(--wb-ink)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="3"
        >
          <path
            fill="var(--wb-white)"
            fillRule="evenodd"
            d="M9 9Q0 10 3 19L6 40Q7 46 16 45C42 44 43 29 33 25C43 11 28 4 9 9ZM16 16Q25 14 23 19Q22 21 17 21ZM18 30Q26 28 26 32Q26 36 19 36Z"
          />
          <g transform="rotate(9 51 30)">
            <path d="M49 13C27 14 28 46 50 46C74 46 74 11 49 13Z" fill="var(--wb-lemon)" />
            <path d="M44 26v3m12 -3v3m-10 5q4 5 8 0" fill="none" />
            <path d="M40 22q2 -4 7 -4" stroke="var(--wb-white)" />
          </g>
          <path
            fill="var(--wb-white)"
            d="M70 16L71 11C73 4 84 5 83 13L83 16Q93 15 90 24Q89 27 82 27Q80 35 86 34C93 34 93 46 80 46Q66 46 69 26C60 26 61 15 70 16Z"
          />
          <path
            fill="var(--wb-white)"
            d="M111 21C110 15 92 14 89 24C86 35 103 34 99 37C96 39 89 32 88 40C87 47 109 51 112 39C115 28 98 29 102 26C104 25 112 29 111 21Z"
          />
          <path
            d="M113 3Q114 10 121 11Q114 12 113 19Q111 12 105 11Q112 10 113 3Z"
            strokeWidth="2"
            fill="var(--wb-lemon)"
          />
        </svg>
      </h1>
      {snapshot && snapshot.questions.length > 0 && (
        <Requests
          key={snapshot.questions.length === 1 ? "single" : "list"}
          snapshot={snapshot}
          answer={answer}
        />
      )}
      {failed && (
        <span
          role="alert"
          className="rounded-full bg-background px-2 py-1 text-xs text-destructive"
        >{t`Reconnecting…`}</span>
      )}
      <div className="wb-cloud app-no-drag">
        <svg className="cloud" aria-hidden="true" viewBox="0 0 260 55" preserveAspectRatio="none">
          <path
            d="M24 53C-7 53 -4 15 21 16Q29 4 46 12C54 0 79 -1 89 13Q101 6 112 14Q132 5 145 14Q161 -4 181 10Q198 3 209 14Q223 6 234 16C264 13 267 53 236 53Z"
            fill="var(--wb-white)"
            stroke="var(--wb-ink)"
            strokeWidth="2.2"
          />
          <path
            d="M9 40Q16 47 26 47H234Q246 47 252 39Q250 52 234 52H26Q11 52 9 40"
            fill="var(--wb-shade)"
          />
        </svg>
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
