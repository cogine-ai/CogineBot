import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry, ThreadMessage } from "@rakazo/contracts";
import { ATTACHMENT_ALLOWED_MIME_TYPES, ATTACHMENT_PLAIN_TEXT_EXTENSIONS } from "@rakazo/contracts";
import type { ComposerMention, SlashActionId } from "@rakazo/core";
import {
  attachmentLabels,
  clampMentionHighlightIndex,
  inferAttachmentMimeType,
  matchingSlashActions,
  mentionChipKey,
  replyAttachment,
  resolveComposerSendPlan,
  resolveMentionPickerKey,
  serializeComposerPrompt,
  truncateSlashDescription,
  USAGE_COMMAND,
  withPageCitations,
} from "@rakazo/core";
import { AttachmentPreview, Button, cn, MessageInput } from "@rakazo/ui-web";
import { Activity, ArrowUp, Box, Mic, Plus, Settings, Square, X } from "lucide-react";
import type {
  ClipboardEvent,
  DragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { RunErrorDetails } from "../../components/RunErrorDetails";
import type { ArtifactTarget } from "../../lib/artifact-open";
import type {
  ComposerDraft,
  ComposerDraftChange,
  PendingComposerAttachment,
} from "../../lib/composer-draft";
import { readComposerDraft } from "../../lib/composer-draft";
import { atHistoryBoundary, composerHistory } from "../../lib/composer-history";
import { currentMentionAppearance } from "../../lib/mention-display";
import type { PageSession } from "../../lib/pages";
import { isFileDrag, isFilePaste } from "../../lib/pending-attachments";
import type { rpc } from "../../lib/rpc";
import { ComposerReplyPreview } from "./chat-context";
import { ImageInputChoice } from "./image-input-choice";
import { previewMessageText } from "./MessageView";
import { MentionIdentity } from "./mention-display";
import { PageCitations } from "./PageCitations";
import { PointAndAsk } from "./PointAndAsk";

export type PendingAttachment = PendingComposerAttachment;

const ATTACHMENT_ACCEPT = [
  ...ATTACHMENT_ALLOWED_MIME_TYPES,
  ...ATTACHMENT_PLAIN_TEXT_EXTENSIONS,
].join(",");

export const Composer = memo(function Composer({
  imageAdmissionRevision = "",
  imageAdmissionTarget,
  imageAdmissionMessages,
  chainTargetId,
  imageSendRefusal,
  pageSession,
  draftKey,
  active,
  draftState,
  onDraftChange,
  historyMessages,
  onLoadOlderHistory,
  artifactTarget,
  privateChatTarget,
  onScreenQuestionSent,
  activeName,
  running,
  disabled,
  disconnected,
  pendingAttachments,
  attachmentNotice,
  sendError,
  runError,
  runErrorId,
  onAddKey,
  onChooseImageModel,
  onRunErrorPresented,
  onDismissError,
  sending,
  sendPending,
  fileInputRef,
  onAttachmentPick,
  onRemoveAttachment,
  onSend,
  onStop,
  onVoice,
  replyTarget,
  replyQuote,
  replyTargetName,
  onClearReply,
  mentionTargets,
  agentSkills,
  onSlashOpen,
  onSlashAction,
}: {
  imageAdmissionRevision?: string;
  imageAdmissionTarget?: Parameters<typeof rpc.threads.imageInput>[0];
  imageAdmissionMessages?: readonly ThreadMessage[];
  chainTargetId?: string;
  imageSendRefusal?: { revision: number; status: "unsupported" | "unknown"; botId?: string };
  pageSession?: PageSession;
  draftKey: string | null;
  active: boolean;
  draftState: ComposerDraft;
  onDraftChange: (change: ComposerDraftChange) => void;
  historyMessages?: readonly ThreadMessage[];
  onLoadOlderHistory?: () => Promise<readonly ThreadMessage[] | undefined>;
  activeName?: string;
  privateChatTarget?: { botId: string; threadId: string; name: string };
  onScreenQuestionSent?: (seq: number) => void;
  running: boolean;
  disabled?: boolean;
  disconnected?: boolean;
  pendingAttachments: PendingAttachment[];
  attachmentNotice: string | null;
  sendError: string | null;
  runError: string | null;
  runErrorId: string | null;
  onAddKey?: () => void;
  onChooseImageModel?: (botId?: string) => void;
  onRunErrorPresented: (runId: string) => void;
  onDismissError: () => void;
  sending: boolean;
  sendPending?: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onAttachmentPick: (files: FileList | null) => void | Promise<void>;
  onRemoveAttachment: (attachment: PendingAttachment) => void;
  onSend: (text: string, mentions: ComposerMention[], submittedVersion: number) => Promise<boolean>;
  onStop: () => Promise<void>;
  onVoice?: () => void;
  artifactTarget: ArtifactTarget;
  replyTarget?: ThreadMessage | null;
  replyQuote?: string | null;
  replyTargetName?: string;
  onClearReply?: () => void;
  mentionTargets?: ComposerMention[];
  agentSkills?: AgentSkillCatalogEntry[];
  onSlashOpen?: () => void;
  onSlashAction?: (action: SlashActionId) => void;
}) {
  const { t } = useLingui();
  const dock = useSyncExternalStore(
    pageSession?.dock.subscribe ?? noPageDockSubscribe,
    pageSession?.dock.get ?? noPageDock,
    noPageDock,
  );
  const history = useMemo(() => composerHistory(historyMessages ?? []), [historyMessages]);
  const [recall, setRecall] = useState<{
    id: string;
    draftText: string;
    draftCaret: number;
  } | null>(null);
  const historyIndex =
    recall?.draftText === draftState.text ? history.findIndex(({ id }) => id === recall.id) : -1;
  const recalledMessage = history[historyIndex];
  const draft = recalledMessage?.text ?? draftState.text;
  const historyLoad = useRef<Promise<readonly ThreadMessage[] | undefined> | null>(null);
  const setDraft = (value: string | ((current: string) => string)) => {
    historyLoad.current = null;
    setRecall(null);
    onDraftChange((current) => ({
      text: typeof value === "function" ? value(current.text) : value,
    }));
  };
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionHighlightKey, setMentionHighlightKey] = useState<string | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const selectedSkill = draftState.selectedSkill;
  const selectedMentions = draftState.selectedMentions;
  const citations = draftState.citations ?? [];
  function promptText() {
    return withPageCitations(
      serializeComposerPrompt(draft, selectedSkill, selectedMentions),
      citations,
      // A group mention sends outside the Page session, so no card reply can carry the source.
      replyTarget || selectedMentions.some((mention) => mention.kind === "group")
        ? undefined
        : dock.page?.id,
    );
  }
  const setSelectedSkill = (value: AgentSkillCatalogEntry | null) =>
    onDraftChange({ selectedSkill: value });
  const setSelectedMentions = (
    value: ComposerMention[] | ((current: ComposerMention[]) => ComposerMention[]),
  ) =>
    onDraftChange((current) => ({
      selectedMentions: typeof value === "function" ? value(current.selectedMentions) : value,
    }));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (historyCaret.current === null) return;
    textareaRef.current?.setSelectionRange(historyCaret.current, historyCaret.current);
    historyCaret.current = null;
  }, [recall]);
  useEffect(() => {
    if (recall && !recalledMessage) setRecall(null);
  }, [recall, recalledMessage]);
  const pageReplyHandlers = useRef({ onDraftChange, onClearReply });
  pageReplyHandlers.current = { onDraftChange, onClearReply };
  useEffect(
    () =>
      pageSession?.subscribeReply((text) => {
        pageReplyHandlers.current.onClearReply?.();
        const current = readComposerDraft(draftKey).text;
        const next = current.trim() ? `${current.trimEnd()} ${text}` : text;
        pageReplyHandlers.current.onDraftChange({ text: next });
        requestAnimationFrame(() => {
          const field = textareaRef.current;
          field?.focus();
          field?.setSelectionRange(next.length, next.length);
        });
      }),
    [pageSession, draftKey],
  );
  const composerBarRef = useRef<HTMLDivElement>(null);
  const composerActionsRef = useRef<HTMLDivElement>(null);
  const composerMentionsRef = useRef<HTMLDivElement>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [mentionsOverflow, setMentionsOverflow] = useState(false);
  useLayoutEffect(() => {
    const bar = composerBarRef.current;
    const mentions = composerMentionsRef.current;
    if (!bar || !mentions) {
      setMentionsOverflow(false);
      return;
    }
    function measureMentions() {
      if (!bar || !mentions) return;
      const middleWidth = Number.parseFloat(
        getComputedStyle(bar).gridTemplateColumns.split(" ")[1] ?? "0",
      );
      const compactWidth = middleWidth * 0.65;
      const gap = Number.parseFloat(getComputedStyle(mentions).columnGap) || 0;
      const chips = Array.from(mentions.children);
      // Compare against the compact row even while expanded, so wrapping cannot toggle the layout.
      const neededWidth = chips.reduce(
        (width, chip) => width + Math.min(chip.getBoundingClientRect().width, compactWidth),
        Math.max(0, chips.length - 1) * gap,
      );
      setMentionsOverflow(neededWidth > compactWidth + 1);
    }
    measureMentions();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measureMentions);
    });
    observer.observe(bar);
    observer.observe(mentions);
    for (const chip of mentions.children) observer.observe(chip);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [selectedMentions]);
  const getInlineWidth = useCallback(() => {
    const bar = composerBarRef.current;
    if (!bar) return 0;
    const columns = getComputedStyle(bar).gridTemplateColumns.split(" ");
    const middleWidth = Number.parseFloat(columns[1] ?? "0");
    const mentionsWidth = selectedMentions.length
      ? Math.min(composerMentionsRef.current?.scrollWidth ?? 0, middleWidth * 0.65)
      : 0;
    return Math.max(40, middleWidth - mentionsWidth - (mentionsWidth ? 8 : 0));
  }, [selectedMentions.length]);
  const [replyAnnouncement, setReplyAnnouncement] = useState("");
  // What the live region currently holds — a send disarming the reply clears
  // "reply" text, while an explicit cancel must keep "Reply cancelled".
  const replyAnnouncementKind = useRef<"reply" | "cancelled" | null>(null);
  const prevReplyTarget = useRef<ThreadMessage | null>(null);
  const runErrorRef = useRef<HTMLDivElement>(null);
  const presentedRunErrorIdRef = useRef<string | null>(null);
  const mentionListboxId = useId();
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const hasSendContent =
    citations.length > 0 ||
    draft.trim().length > 0 ||
    selectedSkill !== null ||
    selectedMentions.length > 0 ||
    pendingAttachments.length > 0;
  const canSend = !disconnected && hasSendContent;

  useEffect(() => {
    if (!runError || !runErrorId) return;
    const currentRunErrorId = runErrorId;
    let frame = 0;
    function recordIfPresented() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const element = runErrorRef.current;
        if (!element || document.visibilityState !== "visible") return;
        const rect = element.getBoundingClientRect();
        const topElement = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        if (topElement && (topElement === element || element.contains(topElement))) {
          if (presentedRunErrorIdRef.current === currentRunErrorId) return;
          presentedRunErrorIdRef.current = currentRunErrorId;
          onRunErrorPresented(currentRunErrorId);
        }
      });
    }
    recordIfPresented();
    const observer = new MutationObserver(recordIfPresented);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("transitionend", recordIfPresented);
    document.addEventListener("visibilitychange", recordIfPresented);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("transitionend", recordIfPresented);
      document.removeEventListener("visibilitychange", recordIfPresented);
    };
  }, [onRunErrorPresented, runError, runErrorId]);

  const mentionQueryPattern = /(?:^|\s)@([^@\r\n]*)$/;

  function updateDraft(value: string) {
    setDraft(value);
    const mentionMatch = mentionQueryPattern.exec(value);
    setMentionQuery(mentionMatch ? (mentionMatch[1] ?? "") : null);
    // `/` only at the start of the draft so forced skills expand (`Use skill:` / `/Name` prefix).
    const slashMatch = selectedSkill === null ? /^\/([^\n]*)$/.exec(value) : null;
    const nextSlash = slashMatch ? (slashMatch[1] ?? "") : null;
    if (nextSlash !== null && slashQuery === null) onSlashOpen?.();
    setSlashQuery(nextSlash);
  }

  function focusComposer() {
    textareaRef.current?.focus();
  }

  function insertMention(mention: ComposerMention) {
    setDraft((current) =>
      current.replace(mentionQueryPattern, (match) => match.slice(0, match.lastIndexOf("@"))),
    );
    setMentionQuery(null);
    setMentionHighlightKey(null);
    setSelectedMentions((current) =>
      current.some((selected) => mentionChipKey(selected) === mentionChipKey(mention))
        ? current
        : [...current, mention],
    );
    focusComposer();
  }

  function insertSkill(skill: AgentSkillCatalogEntry) {
    setSelectedSkill(skill);
    setDraft("");
    setSlashQuery(null);
  }

  function runSlashAction(action: SlashActionId) {
    if (action === "check-usage") {
      if (!canSend || sending || disabled || !draftKey) return;
      setDraft(USAGE_COMMAND);
      setSlashQuery(null);
      void onSend(USAGE_COMMAND, [], readComposerDraft(draftKey).version);
      return;
    }
    setDraft("");
    setSlashQuery(null);
    onSlashAction?.(action);
  }

  function removeLastChip() {
    if (selectedMentions.length > 0) {
      setSelectedMentions((current) => current.slice(0, -1));
      return;
    }
    if (selectedSkill) setSelectedSkill(null);
  }

  const mentionOptions = useMemo(() => {
    if (mentionQuery === null || !mentionTargets?.length) return [];
    const query = mentionQuery.trim().toLowerCase();
    return mentionTargets
      .filter((target) => !query || target.name.toLowerCase().startsWith(query))
      .slice(0, 10);
  }, [mentionQuery, mentionTargets]);

  useEffect(() => {
    setMentionHighlightKey(null);
  }, [mentionQuery]);

  const activeMentionIndex = clampMentionHighlightIndex(
    mentionOptions.findIndex((mention) => mentionChipKey(mention) === mentionHighlightKey),
    mentionOptions.length,
  );
  const mentionPickerOpen = mentionOptions.length > 0;
  const activeMentionOptionId = mentionPickerOpen
    ? `${mentionListboxId}-option-${activeMentionIndex}`
    : undefined;

  const slashSkillOptions = useMemo(() => {
    if (slashQuery === null) return [];
    const query = slashQuery.trim().toLowerCase();
    const skills = agentSkills ?? [];
    return skills
      .filter((skill) => {
        if (!query) return true;
        return (
          skill.name.toLowerCase().includes(query) ||
          skill.description.toLowerCase().includes(query)
        );
      })
      .slice(0, 8);
  }, [agentSkills, slashQuery]);

  const slashActionOptions =
    slashQuery === null
      ? []
      : matchingSlashActions(
          slashQuery,
          Boolean(
            privateChatTarget &&
              !dock.node &&
              !citations.length &&
              !replyTarget &&
              !pendingAttachments.length &&
              !selectedMentions.length,
          ),
          (action) => slashActionLabel(action.id),
        );

  const showSlashPicker =
    slashQuery !== null &&
    mentionQuery === null &&
    (slashSkillOptions.length > 0 || slashActionOptions.length > 0);

  function navigateHistory(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (
      showSlashPicker ||
      sending ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const older = event.key === "ArrowUp";
    if (!older && (event.key !== "ArrowDown" || historyIndex < 0)) return;
    const nextIndex = older
      ? (historyIndex < 0 ? history.length : historyIndex) - 1
      : historyIndex + 1;
    if (nextIndex < 0 && !onLoadOlderHistory) return;
    const input = event.currentTarget;
    if (!atHistoryBoundary(input, older ? "older" : "newer")) return;

    event.preventDefault();
    const caret = input.selectionStart;
    const originalCaret = recalledMessage && recall ? recall.draftCaret : caret;
    function showEntry(entry: (typeof history)[number]) {
      historyCaret.current = older ? 0 : entry.text.length;
      setRecall({ id: entry.id, draftText: draftState.text, draftCaret: originalCaret });
      setMentionQuery(null);
      setSlashQuery(null);
    }

    const next = history[nextIndex];
    if (next) {
      showEntry(next);
    } else if (!older) {
      historyCaret.current = recall?.draftCaret ?? draftState.text.length;
      setRecall(null);
    } else if (onLoadOlderHistory && !historyLoad.current) {
      const request = onLoadOlderHistory();
      historyLoad.current = request;
      void request.then((messages) => {
        if (historyLoad.current !== request) return;
        historyLoad.current = null;
        if (
          !messages ||
          input.ownerDocument.activeElement !== input ||
          input.value !== draft ||
          input.selectionStart !== caret ||
          input.selectionEnd !== caret ||
          readComposerDraft(draftKey).text !== draftState.text
        )
          return;
        const loaded = composerHistory(messages);
        const anchor = recalledMessage
          ? loaded.findIndex(({ id }) => id === recalledMessage.id)
          : loaded.length;
        const nextOlder = loaded[anchor - 1];
        if (nextOlder) showEntry(nextOlder);
      });
    }
  }

  function send() {
    if (!canSend || sending || disabled) return;
    const text = promptText();
    // Keep the original draft while browsing. Sending a recalled message uses
    // the normal draft submission and recovery path from this point on.
    if (recalledMessage) setDraft(draft);
    const version = recalledMessage ? readComposerDraft(draftKey).version : draftState.version;
    void onSend(text, selectedMentions, version).then((succeeded) => {
      if (!succeeded || readComposerDraft(draftKey).version !== 0) return;
      setMentionQuery(null);
      setMentionHighlightKey(null);
      setSlashQuery(null);
    });
  }

  function handleDragEnter(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    dragDepth.current += 1;
    setDraggingFiles(true);
  }

  function handleDragOver(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    dataTransfer.dropEffect = disabled ? "none" : "copy";
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    setDraggingFiles(true);
  }

  function handleDragLeave(event: DragEvent<HTMLFieldSetElement>) {
    if (!isFileDrag(event.dataTransfer)) return;
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDraggingFiles(false);
  }

  function handleDrop(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDraggingFiles(false);
    if (!disabled) void onAttachmentPick(dataTransfer.files);
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboardData = event.clipboardData;
    // Only intercept real FileList pastes; leave text-only / empty-files native.
    if (disabled || !clipboardData || !isFilePaste(clipboardData)) return;
    event.preventDefault();
    void onAttachmentPick(clipboardData.files);
    const text = clipboardData.getData("text/plain");
    if (!text) return;
    const textarea = event.currentTarget;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    updateDraft(`${draft.slice(0, start)}${text}${draft.slice(end)}`);
    const caret = start + text.length;
    window.requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  }

  const showComposerPlaceholder =
    draft.length === 0 && selectedSkill === null && selectedMentions.length === 0;
  const attachmentDescriptions = attachmentLabels(
    pendingAttachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.file.name,
      size: attachment.file.size,
    })),
  );
  const hasAttachmentContent = pendingAttachments.length > 0 || attachmentNotice !== null;
  const expandedLayout = composerExpanded || mentionsOverflow || hasAttachmentContent;
  const replyName = replyTarget ? (replyTargetName ?? previewMessageText(replyTarget)) : "";
  const replyNameRef = useRef(replyName);
  replyNameRef.current = replyName;
  const announceTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(announceTimer.current), []);

  // Arming or retargeting a reply unmounts the control that started it, so
  // focus would drop to <body>; announce on start and when the target changes.
  // The timer lives in a ref: a same-id rerender (e.g. the display name
  // resolving after arming) must not cancel the pending announcement.
  useEffect(() => {
    const prev = prevReplyTarget.current;
    prevReplyTarget.current = replyTarget ?? null;
    if (!replyTarget) {
      // Cancel (or send) within the delay must not let a stale "Replying to"
      // overwrite the cancel announcement — kill the pending timer.
      window.clearTimeout(announceTimer.current);
      // A send disarms the reply without touching the region — drop the stale
      // "Replying to" so it cannot linger or re-announce. An explicit cancel
      // sets "Reply cancelled" in the same event, so only clear "reply" text.
      if (replyAnnouncementKind.current === "reply") {
        replyAnnouncementKind.current = null;
        setReplyAnnouncement("");
      }
      return;
    }
    if (!prev || prev.id !== replyTarget.id) {
      textareaRef.current?.focus();
      // Clear-then-set so a switch between same-author targets re-announces —
      // identical live-region text would otherwise be a no-op.
      setReplyAnnouncement("");
      replyAnnouncementKind.current = null;
      window.clearTimeout(announceTimer.current);
      announceTimer.current = window.setTimeout(() => {
        replyAnnouncementKind.current = "reply";
        setReplyAnnouncement(t`Replying to ${replyNameRef.current}`);
      }, 50);
    }
  }, [replyTarget, replyName, t]);

  const content = (
    <fieldset
      aria-label={t`Message composer`}
      data-conversation-body=""
      data-dragging={draggingFiles ? "files" : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`conversation-gutter conversation-dock relative z-30 w-full min-w-0 border-0 pt-2 pb-5 ${
        draggingFiles ? "rounded-[14px] ring-2 ring-inset ring-ring" : ""
      }`}
    >
      <div role="status" data-testid="composer-announcement" className="sr-only">
        {replyAnnouncement}
      </div>
      {sendPending ? (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {t`Sending…`}
        </p>
      ) : null}
      {sendError || draftState.deliveryNotice || runError ? (
        <div
          ref={runErrorRef}
          role="alert"
          data-testid="composer-error"
          className="mb-3 flex items-center gap-2 rounded-[14px] border border-destructive/40 bg-destructive/10 px-4 py-2 text-[13px] text-destructive"
        >
          {sendError ? (
            sendError === "platform_model_forbidden" ? (
              <RunErrorDetails key={sendError} error={sendError} onAddKey={onAddKey} />
            ) : (
              <span className="min-w-0 flex-1">{sendError}</span>
            )
          ) : draftState.deliveryNotice ? (
            <>
              <span className="min-w-0 flex-1">
                {draftState.deliveryNotice.imageHandling === "confirm"
                  ? t`Already sent as an image. Your draft is kept.`
                  : t`Already sent as a file. Your draft is kept.`}
              </span>
              {draftState.deliveryNotice.chatPath ? (
                <Link to={draftState.deliveryNotice.chatPath} className="shrink-0 underline">
                  {t`View chat`}
                </Link>
              ) : null}
            </>
          ) : runError ? (
            <RunErrorDetails key={runError} error={runError} onAddKey={onAddKey} />
          ) : null}
          <button
            type="button"
            aria-label={t`Dismiss error`}
            data-testid="composer-error-dismiss"
            onClick={() => {
              if (!sendError && draftState.deliveryNotice)
                onDraftChange({ deliveryNotice: undefined });
              else onDismissError();
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            className="shrink-0 text-destructive hover:text-foreground"
          >
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      ) : null}
      <PageCitations
        session={pageSession}
        items={citations}
        onChange={(citations) => onDraftChange({ citations })}
        onSaved={(saved) =>
          onDraftChange((current) => ({
            citations: current.citations?.filter((citation) => citation !== saved),
          }))
        }
      />
      {replyTarget ? (
        <ComposerReplyPreview
          active={active}
          author={replyName}
          text={previewMessageText(replyTarget)}
          quote={replyQuote}
          attachment={replyAttachment(replyTarget.blocks)}
          target={artifactTarget}
          onDismiss={() => {
            replyAnnouncementKind.current = "cancelled";
            window.clearTimeout(announceTimer.current);
            onClearReply?.();
            setReplyAnnouncement(t`Reply cancelled`);
            textareaRef.current?.focus();
          }}
        />
      ) : null}
      <div className="relative">
        {mentionPickerOpen ? (
          <div
            id={mentionListboxId}
            role="listbox"
            aria-label={t`Mentions`}
            data-testid="mention-picker"
            className="rk-scroll absolute bottom-full left-0 z-50 mb-2 max-h-[320px] w-[360px] max-w-full overflow-y-auto rounded-[14px] border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
          >
            {mentionOptions.map((mention, index) => {
              const optionId = `${mentionListboxId}-option-${index}`;
              const highlighted = index === activeMentionIndex;
              const routineOwner =
                mention.kind === "routine"
                  ? mentionTargets?.find(
                      (target) => target.kind === "bot" && target.id === mention.botId,
                    )?.name
                  : undefined;
              return (
                <button
                  id={optionId}
                  key={mentionChipKey(mention)}
                  type="button"
                  role="option"
                  aria-selected={highlighted}
                  aria-label={t`@${mention.name}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insertMention(mention)}
                  // Opening the list under a stationary pointer must not steal the keyboard highlight.
                  onMouseMove={() => setMentionHighlightKey(mentionChipKey(mention))}
                  className={`flex h-9 w-full items-center gap-2 rounded-[8px] px-2 text-start text-[13px] leading-5 hover:bg-accent ${
                    highlighted ? "bg-accent" : ""
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <MentionIdentity mention={mention} showAt={false} truncateName />
                  </span>
                  {(mention.kind === "connector" || mention.kind === "routine") &&
                  mention.subtitle ? (
                    <span
                      title={mention.subtitle}
                      className="max-w-[40%] min-w-0 truncate text-[12px] text-muted-foreground"
                    >
                      {mention.kind === "routine"
                        ? (routineOwner ?? mention.subtitle)
                        : mention.authStatus === "connected"
                          ? t`Connected`
                          : t`Needs auth`}
                    </span>
                  ) : null}
                  <span
                    data-testid="mention-kind-label"
                    className="ms-auto shrink-0 text-[12px] text-muted-foreground"
                  >
                    {mentionTypeLabel(mention)}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
        {showSlashPicker ? (
          <div
            data-testid="slash-picker"
            className="mb-2 overflow-hidden rounded-[14px] border border-border bg-muted"
          >
            {slashSkillOptions.map((skill) => (
              <button
                key={skill.id}
                type="button"
                aria-label={t`Skill ${skill.name}`}
                onClick={() => insertSkill(skill)}
                className="flex w-full items-start gap-3 px-4 py-2.5 text-start hover:bg-accent"
              >
                <Box
                  size={16}
                  strokeWidth={1.7}
                  className="mt-0.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0">
                  <span dir="auto" className="block text-[14px] text-foreground">
                    {skill.name}
                  </span>
                  <span dir="auto" className="block truncate text-[12.5px] text-muted-foreground">
                    {truncateSlashDescription(skill.description)}
                  </span>
                </span>
              </button>
            ))}
            {slashActionOptions.map((action) => {
              const { label } = action;
              const Icon = action.id === "check-usage" ? Activity : Settings;
              return (
                <button
                  key={action.id}
                  type="button"
                  aria-label={label}
                  onClick={() => runSlashAction(action.id)}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-start hover:bg-accent"
                >
                  <Icon size={16} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />
                  <span className="text-[14px] text-foreground">{label}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        {selectedSkill ? (
          <div data-testid="composer-context" className="mb-2 flex min-w-0 flex-wrap gap-1.5">
            {selectedSkill ? (
              <span
                data-testid="skill-chip"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-[13px] text-foreground"
              >
                <Box size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground/70" />
                <span dir="auto" className="truncate">
                  {selectedSkill.name}
                </span>
                <button
                  type="button"
                  aria-label={t`Remove skill ${selectedSkill.name}`}
                  onClick={() => setSelectedSkill(null)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            ) : null}
          </div>
        ) : null}
        <div
          ref={composerBarRef}
          data-testid="composer-bar"
          data-expanded={expandedLayout ? "true" : "false"}
          className={cn(
            "grid min-h-[54px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-[24px] border border-border bg-card py-2 ps-4 pe-2 transition-colors focus-within:border-ring",
            expandedLayout && "gap-y-2 pt-3",
            disconnected && "opacity-55",
          )}
        >
          {hasAttachmentContent ? (
            <div
              data-testid="composer-attachments"
              className="col-span-3 col-start-1 row-start-1 min-w-0"
            >
              {attachmentNotice ? (
                <div
                  role="status"
                  data-testid="composer-attachment-notice"
                  className="mb-2 text-[12px] leading-4 text-muted-foreground"
                >
                  {attachmentNotice}
                </div>
              ) : null}
              {pendingAttachments.length ? (
                <div className="flex flex-wrap gap-2">
                  {pendingAttachments.map((attachment) => (
                    <AttachmentPreview
                      key={attachment.id}
                      name={attachment.file.name}
                      description={attachmentDescriptions.get(attachment.id)}
                      mimeType={
                        inferAttachmentMimeType(attachment.file.name, attachment.file.type) ?? ""
                      }
                      previewUrl={attachment.previewUrl}
                      removeLabel={`${t`Remove ${attachment.file.name}`}${attachmentDescriptions.has(attachment.id) ? ` · ${attachmentDescriptions.get(attachment.id)}` : ""}`}
                      onRemove={() => onRemoveAttachment(attachment)}
                    />
                  ))}
                </div>
              ) : null}
              {pendingAttachments.some((item) =>
                inferAttachmentMimeType(item.file.name, item.file.type)?.startsWith("image/"),
              ) ? (
                <ImageInputChoice
                  value={draftState.imageHandling ?? "confirm"}
                  revision={JSON.stringify([
                    draftKey,
                    imageAdmissionRevision,
                    imageSendRefusal?.revision,
                  ])}
                  refusal={imageSendRefusal}
                  onChange={(imageHandling) => onDraftChange({ imageHandling })}
                  onChooseModel={onChooseImageModel}
                  target={(() => {
                    const plan = resolveComposerSendPlan({
                      text: promptText(),
                      mentions: selectedMentions,
                      hasAttachments: true,
                    });
                    const page = !plan.rerouteGroupId
                      ? pageSession?.send(
                          plan.trimmed,
                          imageAdmissionMessages ?? [],
                          replyTarget?.id,
                        )
                      : undefined;
                    return {
                      ...(plan.rerouteGroupId
                        ? { groupId: plan.rerouteGroupId }
                        : (imageAdmissionTarget ?? artifactTarget)),
                      text: plan.trimmed,
                      pageContext: page?.pageContext,
                      replyToMessageId: plan.rerouteGroupId
                        ? undefined
                        : (page?.replyToMessageId ?? replyTarget?.id ?? chainTargetId),
                      mentions: plan.mentionPayload,
                    };
                  })()}
                />
              ) : null}
            </div>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            onChange={(event) => void onAttachmentPick(event.target.files)}
          />
          <div
            className={cn(
              "col-start-1 flex items-center gap-0.5",
              expandedLayout && (hasAttachmentContent ? "row-start-3" : "row-start-2"),
            )}
          >
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Attach file`}
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
              className="size-8 shrink-0 rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Plus size={16} strokeWidth={2} />
            </Button>
            {privateChatTarget && onScreenQuestionSent && (
              <PointAndAsk
                key={privateChatTarget.threadId}
                {...privateChatTarget}
                disabled={Boolean(disabled || sending || running || disconnected)}
                onSent={onScreenQuestionSent}
              />
            )}
          </div>
          <div
            className={cn(
              "flex min-w-0 items-center gap-x-2 gap-y-1.5",
              expandedLayout && "flex-wrap",
              expandedLayout ? "col-span-3 col-start-1" : "col-start-2",
              hasAttachmentContent ? "row-start-2" : "row-start-1",
            )}
          >
            {selectedMentions.length > 0 ? (
              <div
                ref={composerMentionsRef}
                data-testid="composer-mentions"
                className={cn(
                  "flex w-max shrink-0 items-center gap-x-1.5 gap-y-1.5",
                  expandedLayout
                    ? "max-w-full flex-wrap"
                    : "max-w-[65%] overflow-x-auto [scrollbar-width:none]",
                )}
              >
                {selectedMentions.map((mention) => (
                  <span
                    key={mentionChipKey(mention)}
                    data-testid="mention-chip"
                    data-mention-kind={mention.kind}
                    className="group/mention inline-flex max-w-full shrink-0 items-center gap-0.5 text-[13px] leading-5"
                  >
                    <MentionIdentity
                      mention={currentMentionAppearance(mention, mentionTargets)}
                      showAt={false}
                      truncateName
                    />
                    <button
                      type="button"
                      aria-label={t`Remove mention ${mention.name}`}
                      onClick={() => {
                        setSelectedMentions((current) =>
                          current.filter(
                            (selected) => mentionChipKey(selected) !== mentionChipKey(mention),
                          ),
                        );
                        focusComposer();
                      }}
                      className="grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/mention:opacity-100 focus:opacity-100"
                    >
                      <X size={10} strokeWidth={2} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <MessageInput
              ref={textareaRef}
              onExpandedChange={setComposerExpanded}
              getInlineWidth={getInlineWidth}
              inlineActionsRef={composerActionsRef}
              value={draft}
              onChange={(event) => updateDraft(event.target.value)}
              onBlur={() => {
                historyLoad.current = null;
              }}
              onPaste={handlePaste}
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp") historyLoad.current = null;
                if (
                  event.key === "Backspace" &&
                  draft.length === 0 &&
                  (selectedSkill !== null || selectedMentions.length > 0)
                ) {
                  event.preventDefault();
                  removeLastChip();
                  return;
                }
                const action = resolveMentionPickerKey({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  isComposing: event.nativeEvent.isComposing || event.keyCode === 229,
                  optionCount: mentionOptions.length,
                  highlightedIndex: activeMentionIndex,
                });
                if (action.type === "complete") {
                  const mention = mentionOptions[action.index];
                  if (!mention) return;
                  event.preventDefault();
                  insertMention(mention);
                  return;
                }
                if (action.type === "move") {
                  event.preventDefault();
                  const mention = mentionOptions[action.index];
                  if (mention) setMentionHighlightKey(mentionChipKey(mention));
                  return;
                }
                if (action.type === "dismiss") {
                  event.preventDefault();
                  setMentionQuery(null);
                  setMentionHighlightKey(null);
                  return;
                }
                if (action.type === "send") {
                  event.preventDefault();
                  send();
                  return;
                }
                navigateHistory(event);
              }}
              disabled={disabled}
              placeholder={
                showComposerPlaceholder
                  ? activeName
                    ? t`Message ${activeName}`
                    : t`Message…`
                  : undefined
              }
              aria-label={activeName ? t`Message ${activeName}` : t`Message`}
              role="combobox"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={mentionPickerOpen}
              aria-controls={mentionPickerOpen ? mentionListboxId : undefined}
              aria-activedescendant={activeMentionOptionId}
              name="chat-message"
              className={expandedLayout ? "basis-full" : undefined}
              autoComplete="off"
              dir="auto"
            />
          </div>
          <div
            ref={composerActionsRef}
            className={cn(
              "col-start-3 flex shrink-0 items-center gap-1.5 self-end justify-self-end",
              expandedLayout && (hasAttachmentContent ? "row-start-3" : "row-start-2"),
            )}
          >
            {onVoice && !citations.length && draft.trim().length === 0 ? (
              <Button
                variant="outline"
                size="icon"
                aria-label={t`Voice`}
                title={t`Voice`}
                disabled={disabled}
                onClick={onVoice}
                className="size-8 shrink-0 rounded-full text-foreground/75"
              >
                <Mic size={16} strokeWidth={1.8} />
              </Button>
            ) : null}
            {running ? (
              <>
                <Button
                  size="icon"
                  aria-label={
                    draftState.imageHandling === "file" && pendingAttachments.length
                      ? t`Send as file`
                      : t`Send`
                  }
                  disabled={sending || !canSend || disabled}
                  onClick={send}
                  className={cn(
                    "size-9 rounded-full bg-primary text-primary-foreground hover:bg-primary/90",
                    !hasSendContent && "md:hidden",
                  )}
                >
                  <ArrowUp size={16} strokeWidth={2.2} />
                </Button>
                <Button
                  size="icon"
                  aria-label={t`Stop`}
                  disabled={sending || disconnected}
                  onClick={() => void onStop()}
                  className="size-9 rounded-full bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  <Square size={11} strokeWidth={0} fill="currentColor" />
                </Button>
              </>
            ) : (
              <Button
                size="icon"
                aria-label={
                  draftState.imageHandling === "file" && pendingAttachments.length
                    ? t`Send as file`
                    : t`Send`
                }
                disabled={sending || !canSend || disabled}
                onClick={send}
                className="size-9 shrink-0 rounded-full bg-primary text-primary-foreground transition-transform hover:bg-primary/90 active:scale-95 disabled:bg-accent disabled:text-muted-foreground"
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </fieldset>
  );
  return dock.node ? createPortal(content, dock.node) : content;
});

function slashActionLabel(id: SlashActionId) {
  switch (id) {
    case "check-usage":
      return t`Usage and performance`;
    case "chat-settings":
      return t`Chat Settings`;
    case "settings-general":
      return t`Settings: General`;
    case "settings-usage":
      return t`Settings: Usage`;
  }
}

function mentionTypeLabel(mention: ComposerMention) {
  switch (mention.kind) {
    case "bot":
    case "everyone":
      return t`Bot`;
    case "group":
      return t`Group`;
    case "routine":
      return t`Routine`;
    case "connector":
      return t`App`;
  }
}

const EMPTY_PAGE_DOCK = { node: null, page: null };

const noPageDock = () => EMPTY_PAGE_DOCK;

const noPageDockSubscribe = () => () => {};
