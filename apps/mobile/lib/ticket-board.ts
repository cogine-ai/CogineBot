import type { Ticket, TicketPriority, TicketStatus, UpdateTicketInput } from "@rakazo/contracts";
import { TICKET_PRIORITIES, TICKET_STATUSES } from "@rakazo/contracts";
import type { MobileBot, MobileMe } from "./api";
import { t } from "./i18n";
import type { WorkRequest } from "./use-work-resource";

export async function boardContext(call: WorkRequest) {
  const me = await call<MobileMe>("me");
  if (me.ticketBoardEnabled !== true) return null;
  const bots = (await call<MobileBot[]>("bots/list")).filter(
    (bot) => !bot.archivedAt && (!bot.spaceId || bot.spaceId === me.spaceId),
  );
  const choice = (bot: MobileBot) => ({ key: bot.id, label: bot.name });
  // Shared Bots can already own tickets, but only their owner can assign new work.
  return {
    bots: bots.map(choice),
    assignees: bots.filter((bot) => bot.chatAccess?.kind !== "member").map(choice),
  };
}

export function ticketAssigneeLabel(
  bots: readonly { key: string; label: string }[],
  id?: string | null,
) {
  if (!id) return t("No assignee");
  return bots.find((b) => b.key === id)?.label ?? t("Assignee unavailable");
}

export function boardOptions() {
  const labels = {
    todo: t("To do"),
    doing: t("In progress"),
    review: t("In review"),
    blocked: t("Blocked"),
    done: t("Done"),
    closed: t("Closed"),
    low: t("Low"),
    normal: t("Normal"),
    high: t("High"),
    urgent: t("Urgent"),
  };
  return {
    labels,
    statuses: TICKET_STATUSES.map((key) => ({ key, label: labels[key] })),
    priorities: TICKET_PRIORITIES.map((key) => ({ key, label: labels[key] })),
  };
}

export type TicketDraft = {
  title: string;
  description: string;
  priority: TicketPriority;
  status: TicketStatus;
  assigneeBotId: string;
};

export function ticketChanges(ticket: Ticket, draft: TicketDraft): UpdateTicketInput {
  const update: UpdateTicketInput = { id: ticket.id };
  if (draft.title.trim() !== ticket.title) update.title = draft.title.trim();
  if (draft.description !== (ticket.description ?? ""))
    update.description = draft.description || null;
  if (draft.priority !== ticket.priority) update.priority = draft.priority;
  if (draft.status !== ticket.status) update.status = draft.status;
  if (draft.assigneeBotId && draft.assigneeBotId !== ticket.assigneeBotId)
    update.assigneeBotId = draft.assigneeBotId;
  return update;
}
