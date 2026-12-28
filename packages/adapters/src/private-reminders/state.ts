import { z } from "zod";

export const REMINDER_DAY = 86_400_000;
const Check = z.object({
  id: z.string(),
  revision: z.string(),
  at: z.number(),
  result: z.enum(["pending", "sent", "quiet", "failed"]),
});
const CalendarStart = z.union([z.number(), z.iso.date()]);
type CalendarStart = z.infer<typeof CalendarStart>;
export const ReminderHistory = z.object({
  checks: z.array(Check).default([]),
  seen: z.record(z.string(), z.number()).default({}),
  calendar: z.record(z.string(), CalendarStart).default({}),
});
export type ReminderHistory = z.infer<typeof ReminderHistory>;

// The budget belongs to the membership. Changing the primary Bot or toggling
// a source never replenishes it. A crashed check recovers its original identity.
export function beginReminderCheck(
  previous: unknown,
  now: number,
  revision: string,
  id: string,
): ReminderHistory | null {
  const state = ReminderHistory.parse(previous);
  state.checks = state.checks.filter((check) => check.at > now - REMINDER_DAY);
  const last = state.checks.at(-1);
  if (last?.result === "pending") {
    if (last.revision === revision) return state;
    last.result = "failed";
  }
  if (state.checks.length >= 4) return null;
  state.checks.push({ id, revision, at: now, result: "pending" });
  return state;
}

export function finishReminderCheck(state: ReminderHistory, result: "sent" | "quiet" | "failed") {
  const check = state.checks.at(-1);
  if (check?.result !== "pending") throw new Error("Missing reminder reservation");
  return { ...state, checks: [...state.checks.slice(0, -1), { ...check, result }] };
}

export interface ReminderInputs {
  commitments: { key: string; title: string }[];
  mail: string[];
  calendar?: { key: string; start: CalendarStart }[];
}
type Fact =
  | { kind: "commitment"; title: string }
  | { kind: "mail" }
  | { kind: "calendar"; before: CalendarStart; after: CalendarStart };

// Remember only opaque event identities and times. Never copy mail, meeting
// descriptions, or provider instructions into the owner's conversation.
export function reminderFacts(previous: unknown, now: number, input: ReminderInputs) {
  const state = ReminderHistory.parse(previous);
  const facts: Fact[] = [];
  state.seen = Object.fromEntries(
    Object.entries(state.seen).filter(([, at]) => at > now - 7 * REMINDER_DAY),
  );
  for (const { key, title } of input.commitments) {
    if (Object.hasOwn(state.seen, key)) continue;
    state.seen[key] = now;
    facts.push({ kind: "commitment", title });
  }
  for (const key of input.mail) {
    if (Object.hasOwn(state.seen, key)) continue;
    state.seen[key] = now;
    facts.push({ kind: "mail" });
  }
  // Allow one lookahead window to recover after a partial or failed calendar read.
  state.calendar = Object.fromEntries(
    Object.entries(state.calendar).filter(
      ([, start]) =>
        (typeof start === "string" ? Date.parse(start) : start) > now - 2 * REMINDER_DAY,
    ),
  );
  // The original start may have passed between checks for a postponed event.
  for (const { key, start: after } of input.calendar ?? []) {
    const before = state.calendar[key];
    if (typeof after === "number" && after <= now) continue;
    if (before !== undefined && before !== after) facts.push({ kind: "calendar", before, after });
    state.calendar[key] = after;
  }
  return { facts, state };
}

const labels: Record<string, [string, string, string]> = {
  zh: ["一天没进展的待办", "收件箱里有标为紧急的未读邮件", "日程时间有变"],
  en: ["Pending for a day", "Unread mail marked urgent", "Event rescheduled"],
  de: ["Seit einem Tag offen", "Ungelesene dringende E-Mail", "Termin verschoben"],
  es: ["Sin avances desde hace un día", "Correo urgente sin leer", "Evento reprogramado"],
  fr: ["En attente depuis un jour", "E-mail urgent non lu", "Événement reprogrammé"],
  hi: ["एक दिन से लंबित", "बिना पढ़ा ज़रूरी ईमेल", "कार्यक्रम का समय बदला"],
  ko: ["하루 동안 대기 중인 항목", "읽지 않은 긴급 메일", "일정 변경"],
  pt: ["Sem progresso há um dia", "E-mail urgente não lido", "Evento reagendado"],
  ru: ["Без изменений уже сутки", "Непрочитанное срочное письмо", "Встреча перенесена"],
  tr: ["Bir gündür bekliyor", "Okunmamış acil e-posta", "Etkinlik saati değişti"],
};

export function privateReminderText(facts: Fact[], locale: string, timeZone: string) {
  const requested = locale.split("-")[0]?.toLowerCase() ?? "en";
  const language = Object.hasOwn(labels, requested) ? requested : "en";
  const [holding, mail, calendar] = labels[language]!;
  const time = new Intl.DateTimeFormat(language, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const date = new Intl.DateTimeFormat(language, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
  const format = (start: CalendarStart) =>
    typeof start === "string" ? date.format(Date.parse(start)) : time.format(start);
  const lines: string[] = [];
  const titles: string[] = [];
  for (const fact of facts) {
    if (fact.kind === "commitment") {
      const title = fact.title
        .replace(/[\p{C}\s]+/gu, " ")
        .trim()
        .slice(0, 100)
        .replace(/[\\`*_{}[\]()<>~|!#.+\-=]/g, "\\$&");
      titles.push(title);
    }
    if (fact.kind === "calendar")
      lines.push(`${calendar} · ${format(fact.before)} → ${format(fact.after)}`);
  }
  if (titles.length === 1) lines.unshift(`${holding} · ${titles[0]}`);
  if (titles.length > 1)
    lines.unshift(`**${holding} · ${titles.length}**\n\n- ${titles.join("\n- ")}`);
  const count = facts.filter((f) => f.kind === "mail").length;
  if (count) lines.push(`${mail} · ${count}`);
  return lines.join("\n\n");
}
